# Zerogravity Benchmarks

All numbers below come from running the real `@zerogravity/lean-mcp` engine on this repository. **Token counts are estimates**, not billed tokens: Zerogravity's local estimator (`packages/shared/src/tokenizer.ts`) counts ASCII text at ~3.7 chars/token and each non-ASCII character as 1 token. No offline tokenizer matches current Claude/Gemini models exactly, so treat the savings percentages as the meaningful figure. Zero LLM calls are used during pre-processing.

Outlines use tree-sitter (WASM). The first repo map in a process parses every file (~330 ms here); later maps reuse a content-hash cache (~50 ms).

## Reproduce Locally

```bash
npm install
npm run benchmark
# Or JSON output:
node scripts/benchmark.mjs --json
```

## Results

| Scenario | Naive Tokens | Zerogravity Tokens | Token Savings | Local Latency |
|---|---:|---:|---:|---:|
| **Workspace Discovery** (47 source files) | 76,351 | 799 | **-99.0%** | 330 ms cold · ~50 ms cached |
| **Large File Inspection** (`server.ts` outline + 50-line slice) | 5,981 | 970 | **-83.8%** | 3.8 ms |
| **Unchanged File Re-Read** (SHA-256 dedup pointer) | 526 | 37 | **-93.0%** | 0.9 ms |
| **Codebase Search** (count-first vs. full line dump) | 4,530 | 413 | **-90.9%** | 79.5 ms |
| **Noisy Test Output Condensing** (400 ANSI lines → tail-30) | 10,198 | 580 | **-94.3%** | 4.3 ms |
| **Composite Multi-Turn Bugfix Session** (5 turns) | 32,298 | 4,168 | **-87.1%** | 419 ms (incl. cold repo map) |

## Token Consumption Comparison

```mermaid
xychart-beta
    title "Token Usage: Naive IDE Workflow vs. Zerogravity (Lower is Better)"
    x-axis ["Repo Map", "Large File", "Re-Read", "Search", "Test Log", "5-Turn Session"]
    y-axis "Estimated Tokens" 0 --> 80000
    bar [76351, 5981, 526, 4530, 10198, 32298]
    bar [799, 970, 37, 413, 580, 4168]
```

## Methodology

1. **Workspace Discovery (`generateRepoMap`)**: Compares loading all 47 TypeScript/JavaScript source files under `packages/` against Zerogravity's compact symbol-indexed repo map capped at an 800-token budget.
2. **Large File Inspection (`leanRead`)**: Compares reading the entire `packages/daemon/src/server.ts` file against Zerogravity's outline-first tree-sitter summary plus a targeted 50-line slice (`L115-L165`).
3. **Unchanged File Re-Read (`DedupContextCache`)**: Compares re-sending an unchanged 50-line slice on a subsequent turn against Zerogravity's SHA-256 content-hash pointer (`[UNCHANGED ...]`).
4. **Codebase Search (`leanSearch`)**: Compares dumping every matching line for `export` across `packages/` against Zerogravity's default count-first `@vscode/ripgrep` summary.
5. **Noisy Test Output Condensing (`condenseLogOutput`)**: Compares a 400-line ANSI-colored test log with a failure stack trace against Zerogravity's ANSI-stripped, error-highlighted tail-30 output (with full raw log spilled to disk on demand).
6. **Composite Multi-Turn Bugfix Session**: Models a realistic 5-turn bugfix workflow across `server.ts`, `orchestrator.ts`, and `ledger.ts` (discovery + search + reading 3 files + 2 unchanged re-reads + running tests), achieving **87.1% fewer estimated tokens** (`32,298 → 4,168`) with **419 ms** total local overhead, most of it the one-time cold repo-map parse.
