import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { estimateTokens } from '@zerogravity/shared';
import { resolveAgyMode } from './permission-args.js';
import { detectRateLimitInStderr, parseStreamJsonLine } from './stream-parser.js';
import type { CliRunOptions, CliRunResult, CliStreamEvent, QuotaLimit, QuotaProbeResult } from './types.js';

const execFileAsync = promisify(execFile);

export function buildAgyArgs(options: CliRunOptions): string[] {
  const isSlashCmd = options.prompt.trimStart().startsWith('/');
  const modelHasEffortSuffix = /-(low|medium|high|xhigh|max)$/i.test(options.model);
  const args: string[] = [
    '--output-format',
    'stream-json',
    '--model',
    options.model,
  ];

  // Avoid `agy` conflict error when the model ID already encodes its effort tier
  if (!modelHasEffortSuffix && options.effort) {
    args.push('--effort', options.effort);
  }

  if (!isSlashCmd) {
    args.push('--disable-slash-commands');
  }

  const { mode } = resolveAgyMode(options.permissionPolicy, options.mode);
  if (mode === 'auto') {
    // Only reachable when the policy is "always-proceed": headless `--print` cannot prompt.
    args.push('--dangerously-skip-permissions');
  } else if (mode) {
    args.push('--mode', mode);
  }

  if (options.sessionId) {
    args.push('--resume', options.sessionId);
  }

  // `agy` requires the prompt attached to --print=<prompt>
  args.push(`--print=${options.prompt}`);

  return args;
}

export function runAgyCli(
  options: CliRunOptions,
  onEvent?: (event: CliStreamEvent) => void
): Promise<CliRunResult> {
  const startedAt = Date.now();
  const binary = options.binaryOverride ?? 'agy';
  const args = buildAgyArgs(options);
  const modeNotice = resolveAgyMode(options.permissionPolicy, options.mode).notice;
  if (modeNotice) onEvent?.({ type: 'notice', message: modeNotice });

  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let sessionId = options.sessionId;
    const textChunks: string[] = [];
    const rateLimitNotices: string[] = [];

    let exactInput = 0;
    let exactCached = 0;
    let exactOutput = 0;
    let sawExactUsage = false;

    const handleLine = (line: string) => {
      const events = parseStreamJsonLine(line);
      for (const ev of events) {
        onEvent?.(ev);
        if (ev.type === 'session') {
          sessionId = ev.sessionId;
        } else if (ev.type === 'text') {
          textChunks.push(ev.text);
        } else if (ev.type === 'rate_limit') {
          rateLimitNotices.push(ev.rawMessage);
        } else if (ev.type === 'usage') {
          sawExactUsage = true;
          exactInput = Math.max(exactInput, ev.inputTokens);
          exactCached = Math.max(exactCached, ev.cachedInputTokens);
          exactOutput = Math.max(exactOutput, ev.outputTokens);
        }
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    const timeout =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            child.kill('SIGTERM');
          }, options.timeoutMs)
        : undefined;

    child.on('error', (err) => {
      if (timeout) clearTimeout(timeout);
      resolve({
        provider: 'agy-cli',
        model: options.model,
        tier: options.tier,
        exitCode: 1,
        sessionId,
        text: '',
        inputTokens: estimateTokens(options.prompt),
        cachedInputTokens: 0,
        outputTokens: 0,
        measurementKind: 'estimated',
        rateLimitNotices,
        durationMs: Date.now() - startedAt,
        stderr: `Failed to spawn agy CLI: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (timeout) clearTimeout(timeout);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);

      for (const notice of detectRateLimitInStderr(stderrBuf)) {
        rateLimitNotices.push(notice);
        onEvent?.({ type: 'rate_limit', rawMessage: notice });
      }

      const fullText = textChunks.join('').trim();
      const inputTokens = sawExactUsage ? exactInput : estimateTokens(options.prompt);
      const outputTokens = sawExactUsage ? exactOutput : estimateTokens(fullText);

      resolve({
        provider: 'agy-cli',
        model: options.model,
        tier: options.tier,
        exitCode: code ?? 1,
        sessionId,
        text: fullText,
        inputTokens,
        cachedInputTokens: sawExactUsage ? exactCached : 0,
        outputTokens,
        measurementKind: sawExactUsage ? 'exact' : 'estimated',
        rateLimitNotices,
        durationMs: Date.now() - startedAt,
        stderr: stderrBuf.trim(),
      });
    });

    child.stdin.end();
  });
}

export interface ModelCatalogItem {
  id: string;
  label: string;
}

export const FALLBACK_AGY_MODELS: ModelCatalogItem[] = [
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
];

/**
 * Dynamically fetches available models via `agy models`, falling back to the
 * verified exhaustive list if offline.
 */
export async function probeAgyModels(binaryOverride?: string): Promise<ModelCatalogItem[]> {
  const binary = binaryOverride ?? 'agy';
  try {
    const { stdout } = await execFileAsync(binary, ['models'], {
      timeout: 12_000,
      windowsHide: true,
    });
    const parsed: ModelCatalogItem[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes('\t')) continue;
      const [id, label] = trimmed.split('\t');
      if (id && label) {
        parsed.push({ id: id.trim(), label: label.trim() });
      }
    }
    return parsed.length > 0 ? parsed : FALLBACK_AGY_MODELS;
  } catch {
    return FALLBACK_AGY_MODELS;
  }
}

/**
 * Parses `agy usage`, which prints one tab-separated row per limit:
 *   <model group> \t <window> \t <NN%> \t <reset time, or 1970-01-01... when none>
 */
export function parseAgyUsage(text: string): QuotaLimit[] {
  const limits: QuotaLimit[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    if (!cols[0] || !cols[1] || !pct) continue;
    const reset = cols[3] ? Date.parse(cols[3]) : NaN;
    limits.push({
      group: cols[0],
      window: cols[1],
      remainingPercent: Math.max(0, Math.min(100, Number(pct[1]))),
      // The epoch means "nothing used, no reset pending".
      resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset).toISOString() : undefined,
    });
  }
  return limits;
}

/**
 * Probes live account quota via `agy usage` for the usage panel.
 */
export async function probeAgyUsage(binaryOverride?: string): Promise<QuotaProbeResult> {
  const binary = binaryOverride ?? 'agy';
  const checkedAt = new Date().toISOString();
  let lastError: unknown;
  // `agy usage` sometimes crashes outright (Windows access violation); one retry often gets through.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stdout, stderr } = await execFileAsync(binary, ['usage'], {
        timeout: 15_000,
        windowsHide: true,
      });
      return {
        provider: 'agy-cli',
        ok: true,
        rawOutput: [stdout, stderr].filter(Boolean).join('\n').trim(),
        checkedAt,
        limits: parseAgyUsage(stdout),
      };
    } catch (err: unknown) {
      lastError = err;
      if (!isNativeCrash(err)) break;
    }
  }
  return {
    provider: 'agy-cli',
    ok: false,
    rawOutput: describeAgyUsageError(lastError),
    checkedAt,
    limits: [],
  };
}

/** Exit codes of a process killed by a crash rather than one that reported an error. */
function isNativeCrash(err: unknown): boolean {
  const e = err as { code?: unknown; signal?: unknown } | undefined;
  return e?.code === 3221225477 || e?.code === -1073741819 || e?.signal === 'SIGSEGV';
}

export function describeAgyUsageError(err: unknown): string {
  const e = err as { code?: unknown; killed?: boolean; stderr?: string } | undefined;
  if (e?.code === 'ENOENT') return 'The agy CLI was not found on PATH.';
  if (isNativeCrash(err)) {
    return 'The agy CLI crashed while reading usage (exit code 0xC0000005). This is a fault in agy itself; run "agy usage" in a terminal to check, or try again later.';
  }
  if (e?.killed) return 'agy usage did not answer within 15 seconds.';
  const detail = (e?.stderr ?? '').trim() || (err instanceof Error ? err.message : String(err));
  return detail || 'agy usage failed.';
}
