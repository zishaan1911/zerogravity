#!/usr/bin/env node
/**
 * Zerogravity Reproducible Token & Latency Benchmark
 *
 * Runs real `@zerogravity/lean-mcp` operations directly against this repository
 * and compares token usage against naive (full-file / unfiltered) AI IDE workflows.
 *
 * Usage:
 *   npm run benchmark
 *   node scripts/benchmark.mjs --json
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  DedupContextCache,
  condenseLogOutput,
  generateRepoMap,
  initTreeSitterOutline,
  isTreeSitterReady,
  leanRead,
  leanSearch,
} from '../packages/lean-mcp/dist/index.js';
import { ESTIMATOR_DESCRIPTION, estimateTokens } from '../packages/shared/dist/index.js';

// Same outline engine the daemon and MCP server use at runtime.
await initTreeSitterOutline();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function collectSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git' ||
      entry.name === 'vscodium'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function pctSaved(naive, lean) {
  if (naive <= 0) return 0;
  return Number((((naive - lean) / naive) * 100).toFixed(1));
}

function formatNum(n) {
  return n.toLocaleString('en-US');
}

async function runBenchmarks() {
  const results = [];

  // 1. Repo Discovery: Repo Map vs. Naive full-source dump
  const tsFiles = collectSourceFiles(path.join(ROOT, 'packages'));
  const naiveSourceBlob = tsFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const naiveRepoTokens = estimateTokens(naiveSourceBlob);

  const t1 = performance.now();
  const repoMap = generateRepoMap({ rootDir: ROOT, maxTokens: 800 });
  const repoMapMs = performance.now() - t1;
  const leanRepoTokens = estimateTokens(repoMap.mapText);

  results.push({
    id: 'repo-map',
    scenario: `Workspace Discovery (${tsFiles.length} source files)`,
    naiveTokens: naiveRepoTokens,
    leanTokens: leanRepoTokens,
    savingsPct: pctSaved(naiveRepoTokens, leanRepoTokens),
    latencyMs: Number(repoMapMs.toFixed(1)),
    notes: 'Compact symbol-indexed repo map vs. loading all workspace sources',
  });

  // 2. Large File Inspection: Outline-First + Targeted Slice vs. Full File
  const largeFile = path.join(ROOT, 'packages', 'daemon', 'src', 'server.ts');
  const largeContent = fs.readFileSync(largeFile, 'utf8');
  const naiveLargeTokens = estimateTokens(largeContent);

  const dedupCache = new DedupContextCache();
  const t2 = performance.now();
  const outlineRes = leanRead({ filePath: largeFile, dedupCache });
  const sliceRes = leanRead({
    filePath: largeFile,
    startLine: 115,
    endLine: 165,
    dedupCache,
  });
  const outlineMs = performance.now() - t2;
  const leanLargeTokens =
    estimateTokens(outlineRes.text) + estimateTokens(sliceRes.text);

  results.push({
    id: 'outline-read',
    scenario: 'Large File Inspection (Outline + 50-Line Slice)',
    naiveTokens: naiveLargeTokens,
    leanTokens: leanLargeTokens,
    savingsPct: pctSaved(naiveLargeTokens, leanLargeTokens),
    latencyMs: Number(outlineMs.toFixed(1)),
    notes: 'packages/daemon/src/server.ts outline + targeted slice vs. full read',
  });

  // 3. Repeated File Read: Dedup Context Cache vs. Naive Re-Read
  const t3 = performance.now();
  const secondRead = leanRead({
    filePath: largeFile,
    startLine: 115,
    endLine: 165,
    dedupCache,
  });
  const dedupMs = performance.now() - t3;
  const naiveRereadTokens = estimateTokens(sliceRes.text);
  const leanRereadTokens = estimateTokens(secondRead.text);

  results.push({
    id: 'dedup-reread',
    scenario: 'Unchanged File Re-Read (SHA-256 Dedup Pointer)',
    naiveTokens: naiveRereadTokens,
    leanTokens: leanRereadTokens,
    savingsPct: pctSaved(naiveRereadTokens, leanRereadTokens),
    latencyMs: Number(dedupMs.toFixed(2)),
    notes: 'Returns compact hash pointer instead of re-sending unchanged lines',
  });

  // 4. Codebase Search: Count-First vs. Full Line Dump
  const t4a = performance.now();
  const countRes = await leanSearch({
    pattern: 'export',
    cwd: path.join(ROOT, 'packages'),
    mode: 'count',
  });
  const countMs = performance.now() - t4a;

  const linesRes = await leanSearch({
    pattern: 'export',
    cwd: path.join(ROOT, 'packages'),
    mode: 'lines',
    maxResults: 500,
  });

  const naiveSearchTokens = estimateTokens(linesRes.text);
  const leanSearchTokens = estimateTokens(countRes.text);

  results.push({
    id: 'count-search',
    scenario: 'Codebase Search (Count-First vs. Full Line Dump)',
    naiveTokens: naiveSearchTokens,
    leanTokens: leanSearchTokens,
    savingsPct: pctSaved(naiveSearchTokens, leanSearchTokens),
    latencyMs: Number(countMs.toFixed(1)),
    notes: 'ripgrep count mode vs. dumping every matching line across packages/',
  });

  // 5. Noisy Build/Test Log Condensing (ANSI + 400 lines -> Tail-30 + Error Focus)
  const noisyLines = [];
  for (let i = 1; i <= 380; i++) {
    noisyLines.push(
      `\x1b[32m✓\x1b[0m \x1b[90m[${String(i).padStart(3, '0')}/400]\x1b[0m packages/daemon/test/suite-${i % 12}.test.ts > case #${i} passed in ${(i % 17) + 2}ms`
    );
  }
  noisyLines.push(
    `\x1b[31mFAIL\x1b[0m packages/daemon/test/orchestrator.test.ts > enforces daily token budget`
  );
  noisyLines.push(
    `\x1b[31mAssertionError: expected 10420 to be less than or equal to 10000\x1b[0m`
  );
  for (let i = 1; i <= 18; i++) {
    noisyLines.push(`    at step_${i} (packages/daemon/src/orchestrator.ts:${40 + i}:12)`);
  }
  const rawLog = noisyLines.join('\n');
  const naiveLogTokens = estimateTokens(rawLog);

  const t5 = performance.now();
  const condensed = condenseLogOutput(rawLog, { tailLines: 30 });
  const logMs = performance.now() - t5;
  const leanLogTokens = estimateTokens(condensed.condensedText);

  results.push({
    id: 'log-condenser',
    scenario: 'Noisy Test Output Condensing (400 ANSI Lines)',
    naiveTokens: naiveLogTokens,
    leanTokens: leanLogTokens,
    savingsPct: pctSaved(naiveLogTokens, leanLogTokens),
    latencyMs: Number(logMs.toFixed(2)),
    notes: 'ANSI-stripped tail-30 + error summary with spill-to-file',
  });

  // 6. End-to-End Multi-Turn Bugfix Session (Composite)
  // Naive: full search lines + 3 full file reads + 2 unchanged re-reads + full test log
  const orchFile = path.join(ROOT, 'packages', 'daemon', 'src', 'orchestrator.ts');
  const ledgerFile = path.join(ROOT, 'packages', 'daemon', 'src', 'ledger.ts');
  const orchContent = fs.readFileSync(orchFile, 'utf8');
  const ledgerContent = fs.readFileSync(ledgerFile, 'utf8');

  const sessionNaive =
    naiveSearchTokens +
    naiveLargeTokens +
    estimateTokens(orchContent) +
    estimateTokens(ledgerContent) +
    naiveLargeTokens + // naive re-read of server.ts
    estimateTokens(orchContent) + // naive re-read of orchestrator.ts
    naiveLogTokens;

  const sessionCache = new DedupContextCache();
  const s1 = leanRead({ filePath: largeFile, dedupCache: sessionCache });
  const s2 = leanRead({ filePath: largeFile, startLine: 115, endLine: 165, dedupCache: sessionCache });
  const s3 = leanRead({ filePath: orchFile, dedupCache: sessionCache });
  const s4 = leanRead({ filePath: orchFile, startLine: 60, endLine: 110, dedupCache: sessionCache });
  const s5 = leanRead({ filePath: ledgerFile, startLine: 1, endLine: 55, dedupCache: sessionCache });
  const s6 = leanRead({ filePath: largeFile, startLine: 115, endLine: 165, dedupCache: sessionCache });
  const s7 = leanRead({ filePath: orchFile, startLine: 60, endLine: 110, dedupCache: sessionCache });

  const sessionLean =
    leanRepoTokens +
    leanSearchTokens +
    [s1, s2, s3, s4, s5, s6, s7].reduce((sum, r) => sum + estimateTokens(r.text), 0) +
    leanLogTokens;

  results.push({
    id: 'e2e-session',
    scenario: 'Composite Multi-Turn Bugfix Session (5 Turns)',
    naiveTokens: sessionNaive,
    leanTokens: sessionLean,
    savingsPct: pctSaved(sessionNaive, sessionLean),
    latencyMs: Number((repoMapMs + countMs + outlineMs + dedupMs + logMs).toFixed(1)),
    notes: 'Repo map + count search + outlines/slices + dedup re-reads + condensed log',
  });

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
    return;
  }

  console.log('\nZerogravity Token & Latency Benchmark (zerogravity repo)\n');
  console.log(
    `Token counts are ${ESTIMATOR_DESCRIPTION}; outlines: ${isTreeSitterReady('x.ts') ? 'tree-sitter' : 'regex fallback'}.\n`
  );
  console.log(
    '| Scenario | Naive Tokens | Zerogravity Tokens | Token Savings | Local Latency |'
  );
  console.log('|---|---:|---:|---:|---:|');
  for (const r of results) {
    console.log(
      `| ${r.scenario} | ${formatNum(r.naiveTokens)} | ${formatNum(r.leanTokens)} | **-${r.savingsPct}%** | ${r.latencyMs} ms |`
    );
  }
  console.log('');
}

runBenchmarks().catch((err) => {
  console.error(err);
  process.exit(1);
});
