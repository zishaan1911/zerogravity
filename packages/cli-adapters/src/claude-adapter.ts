import { spawn } from 'node:child_process';
import { estimateTokens } from '@zerogravity/shared';
import { buildClaudePermissionArgs, leanToolRules } from './permission-args.js';
import { detectRateLimitInStderr, parseStreamJsonLine } from './stream-parser.js';
import type { CliRunOptions, CliRunResult, CliStreamEvent } from './types.js';

/**
 * Built-in verbose tools disabled when `strictLeanTools` is active so Claude Code
 * uses Zerogravity's outline-first/dedup/condensed MCP tools instead.
 */
export const CLAUDE_VERBOSE_BUILTIN_TOOLS = ['Read', 'Grep', 'Bash'];

/**
 * Quotes args for `cmd.exe` (needed to launch `claude.cmd` with `shell: true`).
 * Inside double quotes `& | < > ^` are literal; `"`, `%` and newlines cannot be made
 * safe, so any arg containing them is refused rather than risk command injection.
 */
export function quoteArgsForCmd(args: string[]): string[] {
  return args.map((arg) => {
    if (/["%\r\n\0]/.test(arg)) {
      throw new Error(`Refusing unsafe CLI argument for cmd.exe: ${JSON.stringify(arg)}`);
    }
    return `"${arg}"`;
  });
}

export function buildClaudeArgs(options: CliRunOptions): string[] {
  const isSlashCmd = options.prompt.trimStart().startsWith('/');
  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    options.model,
    '--effort',
    options.effort,
  ];
  if (!isSlashCmd) {
    args.push('--disable-slash-commands');
  }

  if (options.sessionId) {
    args.push('--resume', options.sessionId);
  }

  if (options.mcpConfigPath) {
    // Added on top of the user's own Claude MCP config (no --strict-mcp-config).
    args.push('--mcp-config', options.mcpConfigPath);
  }

  const lean = options.mcpConfigPath && options.leanServerName
    ? leanToolRules(options.leanServerName, options.permissionPolicy, options.mode)
    : undefined;
  const perms = buildClaudePermissionArgs(
    options.permissionPolicy,
    options.mode,
    options.strictLeanTools && lean ? lean.replacesBuiltins : [],
    [...(lean?.allowed ?? []), ...(options.mcpConfigPath ? options.mcpAllowedTools ?? [] : [])]
  );
  args.push('--permission-mode', perms.permissionMode);
  // Variadic flags go last; each list ends at the next flag (the prompt is sent on stdin).
  if (perms.allowedTools.length > 0) {
    args.push('--allowedTools', ...perms.allowedTools);
  }
  if (perms.disallowedTools.length > 0) {
    args.push('--disallowedTools', ...perms.disallowedTools);
  }

  return args;
}

export function runClaudeCli(
  options: CliRunOptions,
  onEvent?: (event: CliStreamEvent) => void
): Promise<CliRunResult> {
  const startedAt = Date.now();
  const binary = options.binaryOverride ?? (process.platform === 'win32' ? 'claude.cmd' : 'claude');
  const args = buildClaudeArgs(options);

  return new Promise((resolve) => {
    const needsShell =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
    let spawnArgs: string[];
    try {
      spawnArgs = needsShell ? quoteArgsForCmd(args) : args;
    } catch (err) {
      resolve({
        provider: 'claude-cli',
        model: options.model,
        tier: options.tier,
        exitCode: 1,
        sessionId: options.sessionId,
        text: '',
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        measurementKind: 'estimated',
        rateLimitNotices: [],
        durationMs: Date.now() - startedAt,
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const child = spawn(needsShell ? `"${binary}"` : binary, spawnArgs, {
      cwd: options.cwd,
      shell: needsShell,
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
        provider: 'claude-cli',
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
        stderr: `Failed to spawn claude CLI: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (timeout) clearTimeout(timeout);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);

      for (const notice of detectRateLimitInStderr(stderrBuf)) {
        rateLimitNotices.push(notice);
        onEvent?.({ type: 'rate_limit', rawMessage: notice });
      }

      const fullText = textChunks.join('\n').trim();
      const inputTokens = sawExactUsage ? exactInput : estimateTokens(options.prompt);
      const outputTokens = sawExactUsage ? exactOutput : estimateTokens(fullText);

      resolve({
        provider: 'claude-cli',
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

    // Pipe prompt over stdin to avoid OS command-line length limits
    child.stdin.write(options.prompt);
    child.stdin.end();
  });
}
