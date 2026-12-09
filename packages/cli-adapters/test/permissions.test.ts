import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_POLICY, type PermissionPolicyConfig } from '@zerogravity/shared';
import {
  CLAUDE_VERBOSE_BUILTIN_TOOLS,
  buildAgyArgs,
  buildClaudeArgs,
  buildClaudePermissionArgs,
  resolveAgyMode,
} from '../src/index.js';

const policy = (patch: Partial<PermissionPolicyConfig> = {}): PermissionPolicyConfig => ({
  ...DEFAULT_PERMISSION_POLICY,
  ...patch,
});

const base = {
  prompt: 'do it',
  cwd: process.cwd(),
  model: 'sonnet',
  effort: 'medium' as const,
  tier: 'tier2-frontier' as const,
};

describe('permission policy → Claude CLI rules', () => {
  it('allowlist-only by default, with denylist and lean-tool denials', () => {
    const p = buildClaudePermissionArgs(policy(), undefined, CLAUDE_VERBOSE_BUILTIN_TOOLS);
    expect(p.permissionMode).toBe('dontAsk');
    expect(p.allowedTools).toContain('Bash(npm test)');
    expect(p.allowedTools).toContain('Bash(npm test *)');
    expect(p.allowedTools).not.toContain('Bash');
    expect(p.allowedTools).toContain('WebFetch(domain:localhost)');
    expect(p.allowedTools).not.toContain('WebFetch');
    expect(p.disallowedTools).toEqual(expect.arrayContaining(['Read', 'Grep', 'Bash', 'Bash(rm -rf /)', 'Bash(rm -rf / *)']));
  });

  it('always-proceed allows all commands but keeps deny rules', () => {
    const p = buildClaudePermissionArgs(policy({ toolExecutionPolicy: 'always-proceed' }));
    expect(p.allowedTools).toContain('Bash');
    expect(p.disallowedTools).toContain('Bash(rm -rf /)');
  });

  it('maps internet access and never uses bypassPermissions', () => {
    expect(buildClaudePermissionArgs(policy({ internetAccess: 'allow' })).allowedTools).toEqual(
      expect.arrayContaining(['WebFetch', 'WebSearch'])
    );
    expect(buildClaudePermissionArgs(policy({ internetAccess: 'deny' })).disallowedTools).toContain('WebSearch');
    for (const mode of [undefined, 'auto', 'accept-edits', 'plan'] as const) {
      expect(buildClaudePermissionArgs(policy({ toolExecutionPolicy: 'always-proceed' }), mode).permissionMode).not.toBe(
        'bypassPermissions'
      );
    }
    expect(buildClaudePermissionArgs(policy(), 'plan').permissionMode).toBe('plan');
    expect(buildClaudePermissionArgs(policy(), 'auto').permissionMode).toBe('acceptEdits');
  });

  it('drops rules that could break out of the rule syntax or cmd.exe quoting', () => {
    const p = buildClaudePermissionArgs(
      policy({ commandAllowlist: ['git log', 'evil) Bash(', 'x"y', '%PATH%', 'a,b'], browserDomainAllowlist: ['ok.dev', 'bad host'] })
    );
    expect(p.allowedTools.filter((r) => r.startsWith('Bash('))).toEqual(['Bash(git log)', 'Bash(git log *)']);
    expect(p.allowedTools).toContain('WebFetch(domain:ok.dev)');
    expect(p.allowedTools.some((r) => r.includes('bad host'))).toBe(false);
  });

  it('puts the rules on the claude command line', () => {
    const args = buildClaudeArgs({ ...base, mode: 'accept-edits', permissionPolicy: policy() });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    const allowAt = args.indexOf('--allowedTools');
    expect(allowAt).toBeGreaterThan(-1);
    expect(args.slice(allowAt + 1, args.indexOf('--disallowedTools'))).toContain('Bash(npm test *)');
    expect(args).not.toContain('--dangerously-skip-permissions');
  });
});

describe('permission policy → agy mode gate', () => {
  it('downgrades auto unless the policy is always-proceed', () => {
    expect(resolveAgyMode(policy(), 'auto')).toMatchObject({ mode: 'accept-edits', notice: expect.stringContaining('auto') });
    expect(resolveAgyMode(policy({ toolExecutionPolicy: 'always-proceed' }), 'auto')).toEqual({ mode: 'auto' });
    expect(resolveAgyMode(policy(), 'plan')).toEqual({ mode: 'plan' });

    const gated = buildAgyArgs({ ...base, model: 'hydrogen', mode: 'auto', permissionPolicy: policy() });
    expect(gated).not.toContain('--dangerously-skip-permissions');
    expect(gated[gated.indexOf('--mode') + 1]).toBe('accept-edits');

    const open = buildAgyArgs({ ...base, model: 'hydrogen', mode: 'auto', permissionPolicy: policy({ toolExecutionPolicy: 'always-proceed' }) });
    expect(open).toContain('--dangerously-skip-permissions');
  });

  it('defaults to the safe policy when none is passed', () => {
    expect(buildAgyArgs({ ...base, model: 'hydrogen', mode: 'auto' })).not.toContain('--dangerously-skip-permissions');
  });
});

describe('lean tools and MCP allow rules', () => {
  it('only allows lean_patch / lean_run where edits / commands already are', async () => {
    const { leanToolRules } = await import('../src/permission-args.js');
    const base = leanToolRules('zerogravity-lean', policy());
    expect(base.allowed).toEqual([
      'mcp__zerogravity-lean__lean_repo_map',
      'mcp__zerogravity-lean__lean_search',
      'mcp__zerogravity-lean__lean_read',
    ]);
    expect(base.replacesBuiltins).toEqual(['Read', 'Grep']);

    const edits = leanToolRules('zerogravity-lean', policy(), 'accept-edits');
    expect(edits.allowed).toContain('mcp__zerogravity-lean__lean_patch');
    expect(edits.allowed).not.toContain('mcp__zerogravity-lean__lean_run');

    const free = leanToolRules('zerogravity-lean', policy({ toolExecutionPolicy: 'always-proceed' }), 'auto');
    expect(free.allowed).toContain('mcp__zerogravity-lean__lean_run');
    expect(free.replacesBuiltins).toContain('Bash');

    const plan = leanToolRules('zerogravity-lean', policy({ toolExecutionPolicy: 'always-proceed' }), 'plan');
    expect(plan.allowed).not.toContain('mcp__zerogravity-lean__lean_run');
    expect(plan.allowed).not.toContain('mcp__zerogravity-lean__lean_patch');
  });

  it('passes MCP rules through and drops malformed ones', () => {
    const p = buildClaudePermissionArgs(policy(), undefined, [], ['mcp__github', 'mcp__pg__query', 'Bash', 'mcp__x(y)']);
    expect(p.allowedTools).toContain('mcp__github');
    expect(p.allowedTools).toContain('mcp__pg__query');
    expect(p.allowedTools).not.toContain('Bash');
    expect(p.allowedTools).not.toContain('mcp__x(y)');
  });

  it('adds the MCP config without --strict-mcp-config and keeps Bash under strict lean tools', () => {
    const args = buildClaudeArgs({
      ...base,
      mcpConfigPath: '/tmp/run.json',
      leanServerName: 'zerogravity-lean',
      mcpAllowedTools: ['mcp__github'],
      strictLeanTools: true,
      permissionPolicy: policy(),
    });
    expect(args).toContain('--mcp-config');
    expect(args).not.toContain('--strict-mcp-config');
    const disallowed = args.slice(args.indexOf('--disallowedTools') + 1);
    expect(disallowed).toEqual(expect.arrayContaining(['Read', 'Grep']));
    expect(disallowed).not.toContain('Bash');
    const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
    expect(allowed).toEqual(expect.arrayContaining(['mcp__github', 'mcp__zerogravity-lean__lean_read']));
  });
});
