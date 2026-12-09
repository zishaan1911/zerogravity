import { DEFAULT_PERMISSION_POLICY, type PermissionPolicyConfig } from '@zerogravity/shared';
import type { CliRunOptions } from './types.js';

/** Characters that would break a CLI permission rule or the cmd.exe quoting of claude.cmd. */
const UNSAFE_RULE_CHARS = /[()"%\r\n\0,]/;

function bashRules(commands: string[]): string[] {
  const rules: string[] = [];
  for (const raw of commands) {
    const cmd = raw.trim();
    if (!cmd || UNSAFE_RULE_CHARS.test(cmd)) continue;
    // Exact command, and the command followed by any arguments.
    rules.push(`Bash(${cmd})`, `Bash(${cmd} *)`);
  }
  return rules;
}

export interface ClaudePermissionArgs {
  permissionMode: 'acceptEdits' | 'plan' | 'dontAsk';
  allowedTools: string[];
  disallowedTools: string[];
}

/**
 * Translates the daemon's permission policy into Claude Code CLI rules.
 *
 * Claude runs headless (`-p`), so a tool call that is not allowed by a rule or by the
 * permission mode is denied: "ask" / "request-review" therefore mean "allowlist only".
 * `bypassPermissions` is never used.
 */
export function buildClaudePermissionArgs(
  policy: PermissionPolicyConfig = DEFAULT_PERMISSION_POLICY,
  mode?: CliRunOptions['mode'],
  extraDisallowed: string[] = [],
  extraAllowed: string[] = []
): ClaudePermissionArgs {
  const permissionMode =
    mode === 'plan' ? 'plan' : mode === 'accept-edits' || mode === 'auto' ? 'acceptEdits' : 'dontAsk';

  const allowed: string[] = extraAllowed.filter((r) => /^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_-]+)?$/.test(r));
  const disallowed: string[] = [...extraDisallowed];

  // Commands
  if (policy.toolExecutionPolicy === 'always-proceed') {
    allowed.push('Bash');
  } else {
    allowed.push(...bashRules(policy.commandAllowlist));
  }
  // Deny rules always win over allow rules in Claude Code.
  disallowed.push(...bashRules(policy.commandDenylist));

  // Network
  for (const domain of policy.browserDomainAllowlist) {
    if (/^[A-Za-z0-9.-]+$/.test(domain)) allowed.push(`WebFetch(domain:${domain})`);
  }
  if (policy.internetAccess === 'allow') {
    allowed.push('WebFetch', 'WebSearch');
  } else if (policy.internetAccess === 'deny') {
    disallowed.push('WebSearch');
  }

  return {
    permissionMode,
    allowedTools: [...new Set(allowed)],
    disallowedTools: [...new Set(disallowed)],
  };
}

export interface LeanToolRules {
  /** Allow rules for the lean tools this policy/mode permits. */
  allowed: string[];
  /** Built-in tools the lean tools can stand in for (used by strictLeanTools). */
  replacesBuiltins: string[];
}

/**
 * MCP tools can't take argument patterns, so `lean_run` (any shell command) is only
 * allowed when commands are unrestricted, and `lean_patch` only when edits are.
 * Built-ins are only swapped out for a lean tool the agent is actually allowed to use.
 */
export function leanToolRules(
  serverName: string,
  policy: PermissionPolicyConfig = DEFAULT_PERMISSION_POLICY,
  mode?: CliRunOptions['mode']
): LeanToolRules {
  const tool = (name: string) => `mcp__${serverName}__${name}`;
  const allowed = [tool('lean_repo_map'), tool('lean_search'), tool('lean_read')];
  const replacesBuiltins = ['Read', 'Grep'];
  if (mode === 'accept-edits' || mode === 'auto') allowed.push(tool('lean_patch'));
  if (policy.toolExecutionPolicy === 'always-proceed' && mode !== 'plan') {
    allowed.push(tool('lean_run'));
    replacesBuiltins.push('Bash');
  }
  return { allowed, replacesBuiltins };
}

export interface AgyModeDecision {
  mode: CliRunOptions['mode'];
  /** Set when the requested mode was downgraded; explains why. */
  notice?: string;
}

/**
 * `agy` has no fine-grained rules we can pass, and its `auto` mode runs with
 * `--dangerously-skip-permissions`. Only allow that when the policy explicitly says
 * "always-proceed"; otherwise fall back to `accept-edits`.
 */
export function resolveAgyMode(
  policy: PermissionPolicyConfig = DEFAULT_PERMISSION_POLICY,
  mode?: CliRunOptions['mode']
): AgyModeDecision {
  if (mode === 'auto' && policy.toolExecutionPolicy !== 'always-proceed') {
    return {
      mode: 'accept-edits',
      notice:
        `Permission policy is "${policy.toolExecutionPolicy}", so agy ran in accept-edits mode instead of auto ` +
        '(auto skips all permission checks). Set Zerogravity › Tool Execution Policy to "always-proceed" to allow it.',
    };
  }
  return { mode };
}
