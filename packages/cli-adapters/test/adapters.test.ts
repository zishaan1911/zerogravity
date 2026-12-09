import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildAgyArgs,
  buildClaudeArgs,
  parseStreamJsonLine,
  resolveRoute,
  writeLeanMcpConfig,
} from '../src/index.js';

describe('@zerogravity/cli-adapters', () => {
  it('builds strict token-minimal args for Claude Code CLI', () => {
    const args = buildClaudeArgs({
      prompt: 'fix bug',
      cwd: process.cwd(),
      model: 'sonnet',
      effort: 'medium',
      tier: 'tier2-frontier',
      sessionId: 'sess-abc',
      mcpConfigPath: '/tmp/lean.json',
      leanServerName: 'zerogravity-lean',
      strictLeanTools: true,
    });

    expect(args).toContain('-p');
    expect(args).toContain('stream-json');
    expect(args).toContain('--disable-slash-commands');
    // Zerogravity's servers are added on top of the user's own Claude MCP config.
    expect(args).not.toContain('--strict-mcp-config');
    expect(args).toContain('--disallowedTools');
    const denied = args.slice(args.indexOf('--disallowedTools') + 1);
    expect(denied).toEqual(expect.arrayContaining(['Read', 'Grep']));
    // lean_run isn't allowed under the default policy, so Bash stays available.
    expect(denied).not.toContain('Bash');
    expect(args).toContain('--resume');
    expect(args).toContain('sess-abc');
  });

  it('builds token-minimal args for agy CLI', () => {
    const args = buildAgyArgs({
      prompt: 'summarize',
      cwd: process.cwd(),
      model: 'hydrogen',
      effort: 'low',
      tier: 'tier1-cheap',
      mode: 'plan',
      sessionId: 'conv-42',
    });

    expect(args).toEqual([
      '--output-format',
      'stream-json',
      '--model',
      'hydrogen',
      '--effort',
      'low',
      '--disable-slash-commands',
      '--mode',
      'plan',
      '--resume',
      'conv-42',
      '--print=summarize',
    ]);
  });

  it('parses stream-json events including session, text, exact usage, and rate limits', () => {
    const line1 = JSON.stringify({
      type: 'result',
      session_id: 's-123',
      result: 'Patched cleanly.',
      usage: {
        input_tokens: 400,
        cache_read_input_tokens: 1600,
        output_tokens: 80,
      },
    });
    const evs1 = parseStreamJsonLine(line1);
    expect(evs1.find((e) => e.type === 'session')).toEqual({
      type: 'session',
      sessionId: 's-123',
    });
    expect(evs1.find((e) => e.type === 'text')).toEqual({
      type: 'text',
      text: 'Patched cleanly.',
    });
    expect(evs1.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      inputTokens: 400,
      cachedInputTokens: 1600,
      outputTokens: 80,
      measurementKind: 'exact',
    });

    const line2 = JSON.stringify({
      type: 'error',
      message: '429 Rate limit reached: retry after 60s',
    });
    const evs2 = parseStreamJsonLine(line2);
    expect(evs2.some((e) => e.type === 'rate_limit')).toBe(true);
  });

  it('resolves default and custom tiered routes (agy hydrogen low <-> claude haiku low)', () => {
    const defTier1 = resolveRoute('tier1-cheap');
    expect(defTier1).toEqual({
      provider: 'agy-cli',
      model: 'gemini-4-hydrogen-low',
      effort: 'low',
    });

    const defTier2 = resolveRoute('tier2-frontier');
    expect(defTier2).toEqual({ provider: 'claude-cli', model: 'sonnet', effort: 'medium' });

    const customTier1 = resolveRoute('tier1-cheap', {
      tier1: { provider: 'claude-cli', model: 'haiku', effort: 'low' },
      tier2: { provider: 'agy-cli', model: 'pro', effort: 'high' },
    });
    expect(customTier1).toEqual({ provider: 'claude-cli', model: 'haiku', effort: 'low' });
  });

  it('writes a valid Lean-Tools MCP config JSON', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-mcp-cfg-'));
    try {
      const cfgPath = writeLeanMcpConfig({
        leanMcpEntryPath: path.join(tmpDir, 'index.js'),
        outDir: tmpDir,
      });
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(parsed.mcpServers['zerogravity-lean'].command).toBe(process.execPath);
      expect(parsed.mcpServers['zerogravity-lean'].args[0]).toContain('index.js');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('claude.cmd argument quoting', () => {
  it('quotes plain args and refuses cmd.exe injection vectors', async () => {
    const { quoteArgsForCmd } = await import('../src/claude-adapter.js');
    expect(quoteArgsForCmd(['--model', 'sonnet & calc', 'C:\My Path\mcp.json'])).toEqual([
      '"--model"',
      '"sonnet & calc"',
      '"C:\My Path\mcp.json"',
    ]);
    expect(() => quoteArgsForCmd(['sonnet" & calc & "'])).toThrow(/unsafe/);
    expect(() => quoteArgsForCmd(['%COMSPEC%'])).toThrow(/unsafe/);
    expect(() => quoteArgsForCmd(['a\r\ncalc'])).toThrow(/unsafe/);
  });
});

describe('agy usage parsing', () => {
  it('reads limits, percentages and reset times', async () => {
    const { parseAgyUsage } = await import('../src/index.js');
    const out = [
      'Gemini Models\tWeekly Limit Remaining\t18%\t2026-12-13T06:39:31Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
      'some banner line',
      '',
    ].join('\r\n');
    expect(parseAgyUsage(out)).toEqual([
      { group: 'Gemini Models', window: 'Weekly Limit Remaining', remainingPercent: 18, resetsAt: '2026-12-13T06:39:31.000Z' },
      { group: 'Claude and GPT models', window: 'Five Hour Limit Remaining', remainingPercent: 100, resetsAt: undefined },
    ]);
  });
});

describe('agy usage errors', () => {
  it('explains crashes and a missing binary', async () => {
    const { describeAgyUsageError } = await import('../src/index.js');
    expect(describeAgyUsageError({ code: 3221225477 })).toMatch(/crashed/);
    expect(describeAgyUsageError({ code: 'ENOENT' })).toMatch(/not found/);
    expect(describeAgyUsageError({ code: 1, stderr: 'not signed in\n' })).toBe('not signed in');
  });
});
