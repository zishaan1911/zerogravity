<div align="center">
  <a href="https://github.com/zishaan1911/zerogravity">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="logos/logo.svg" />
      <source media="(prefers-color-scheme: light)" srcset="logos/logo-light.svg" />
      <img alt="ZeroGravity" src="logos/logo.svg" width="420" />
    </picture>
  </a>

  <p><strong>Token-minimal AI IDE built on VSCodium with Claude Code CLI &amp; Antigravity CLI</strong></p>
  <p>Zero-token local pre-processing · Outline-first reading · SHA-256 context deduplication · Hard token/quota guardrails</p>

  <p>
    <a href="https://github.com/zishaan1911/zerogravity/releases"><img src="https://img.shields.io/github/v/release/zishaan1911/zerogravity?color=2ee59d&label=release&style=flat-square" alt="Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/TypeScript-5.8-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.8" />
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node 22+" />
    <a href="BENCHMARKS.md"><img src="https://img.shields.io/badge/session%20tokens--85.9%25-2ee59d?style=flat-square" alt="85.9% Token Reduction" /></a>
  </p>
</div>

<p align="center">
  <img src="assets/social-preview.png" alt="ZeroGravity Preview & Benchmarks" width="100%" />
</p>

---

## Why ZeroGravity?

Most AI IDEs burn through rate limits and context windows by dumping full files, raw `grep` outputs, repeated unchanged reads, and 500-line ANSI build logs straight into frontier models.

**ZeroGravity** moves context preparation onto your local machine — **0 LLM tokens** — before invoking **Claude Code CLI** (`claude`) or **Antigravity CLI** (`agy`).

---

## Measured Benchmarks

Measured directly on this repository via `npm run benchmark` ([full methodology & charts →](BENCHMARKS.md)):

| Scenario | Naive Tokens | ZeroGravity Tokens | Token Savings | Local Latency |
|---|---:|---:|---:|---:|
| **Workspace Discovery** (43 source files) | 62,483 | 800 | **-98.7%** | 61.7 ms |
| **Large File Inspection** (`server.ts` outline + 50-line slice) | 4,425 | 820 | **-81.5%** | 2.6 ms |
| **Unchanged File Re-Read** (SHA-256 dedup pointer) | 573 | 37 | **-93.5%** | 0.32 ms |
| **Codebase Search** (count-first vs. full line dump) | 3,779 | 384 | **-89.8%** | 69.1 ms |
| **Noisy Test Output Condensing** (400 ANSI lines → tail-30) | 9,920 | 573 | **-94.2%** | 3.15 ms |
| **Composite 5-Turn Bugfix Session** | 27,740 | 3,902 | **-85.9%** | 136.8 ms |

---

## Architecture

```mermaid
flowchart LR
    UI["VSCodium UI & Sidebar<br/>(zerogravity-vscode)"] --> Daemon["Daemon & Orchestrator<br/>(@zerogravity/daemon)"]
    Daemon --> Lean["Zero-Token Local MCP<br/>(@zerogravity/lean-mcp)"]
    Daemon --> Ledger["SQLite Token Ledger<br/>& Budget Guardrails"]
    Daemon --> Router["Tiered CLI Router<br/>(@zerogravity/cli-adapters)"]
    Router --> Agy["Antigravity CLI (agy)<br/>Tier-1 Context / Workers"]
    Router --> Claude["Claude Code CLI (claude)<br/>Tier-2 Frontier Reasoning"]
```

---

## Key Features

- **Zero-Token Pre-Processing (`@zerogravity/lean-mcp`):** Local AST symbol outlining, compact repo maps, count-first `@vscode/ripgrep` search, SHA-256 slice deduplication, indentation-tolerant fuzzy patching, and ANSI-stripped tail-30 log condensing with automatic spill-to-file.
- **CLI-Only Tiered Routing (`@zerogravity/cli-adapters`):** Switch seamlessly between **Antigravity (`agy`)** and **Claude Code (`claude`)** with live `agy models` discovery, native `/` slash commands, and a dedicated Tier-1 **Context AI** model.
- **Daemon & Guardrails (`@zerogravity/daemon`):** Built-in `node:sqlite` token/cache/savings ledger, persistent session history (`--resume`), hard per-task/session/daily budgets, non-polluting git checkpoints, permission policies, conditional `.agents/` rules/skills loader, lazy MCP registry, and isolated git worktree subagents.
- **Native VSCodium Integration (`packages/vscode-extension` + `vscodium/`):** Native Activity Bar sidebar with docked History & Context AI panels, Antigravity-style model selector with effort submenus, Status Bar token ticker, `Ctrl+I` lean inline commands, CodeLenses, and Diagnostic Quick Fixes.
- **Baked-In Skills:** Ships with `antigravity-2.0`, `ponytail`, and `parallel-antigravity` under `.agents/skills/`.

---

## Monorepo Structure

| Package | Description |
|---|---|
| [`packages/lean-mcp`](packages/lean-mcp) | Zero-token MCP server: repo maps, AST outlines, dedup cache, count-first search, fuzzy patcher, log condenser |
| [`packages/cli-adapters`](packages/cli-adapters) | Streaming adapters and tiered router for `agy` and `claude` CLIs |
| [`packages/daemon`](packages/daemon) | Local HTTP/SSE orchestrator, SQLite token ledger, git checkpoints, permissions, worktree subagents |
| [`packages/vscode-extension`](packages/vscode-extension) | Native VSCodium/VS Code sidebar, model picker, status bar ticker, `Ctrl+I` inline commands, CodeLenses |
| [`packages/shared`](packages/shared) | Shared protocol types, ignore filters, and local token estimator |
| [`vscodium/`](vscodium) | Standalone `Zerogravity.exe` branding, icons, and packaging scripts |

---

## Quick Start

```powershell
# 1. Install dependencies & build all workspaces
npm install
npm run typecheck

# 2. Run the full test suite (Vitest)
npm test

# 3. Reproduce the token & latency benchmarks on this repo
npm run benchmark

# 4. Package & install standalone Zerogravity.exe from VSCodium (Windows)
.\vscodium\scripts\package-zerogravity.ps1

# 5. Install into an existing VSCodium / VS Code build (Linux)
./vscodium/scripts/install-linux.sh
```

---

## License

[MIT](LICENSE) © 2026 Zishaan
