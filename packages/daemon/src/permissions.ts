import path from 'node:path';
import {
  DEFAULT_PERMISSION_POLICY,
  type AccessPolicy,
  type PermissionPolicyConfig,
  type ToolExecutionPolicy,
} from '@zerogravity/shared';

export { DEFAULT_PERMISSION_POLICY };
export type { AccessPolicy, PermissionPolicyConfig, ToolExecutionPolicy };

export interface PermissionDecision {
  action: 'allow' | 'ask' | 'deny';
  reason: string;
}

const TOOL_POLICIES: ToolExecutionPolicy[] = ['always-proceed', 'request-review', 'strict', 'proceed-in-sandbox'];
const ACCESS_POLICIES: AccessPolicy[] = ['allow', 'ask', 'deny'];
/** Characters that cannot appear in a CLI permission rule (they would break the rule or cmd.exe quoting). */
const UNSAFE_RULE_CHARS = /[()"%\r\n\0,]/;

/**
 * Validates an untrusted policy patch (e.g. from POST /api/config).
 * Throws with a readable message on the first invalid field.
 */
export function validatePolicyPatch(patch: unknown): Partial<PermissionPolicyConfig> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('permissions must be an object.');
  }
  const p = patch as Record<string, unknown>;
  const out: Partial<PermissionPolicyConfig> = {};
  const known = new Set([
    'toolExecutionPolicy', 'nonWorkspaceFileAccess', 'internetAccess',
    'commandAllowlist', 'commandDenylist', 'browserDomainAllowlist',
  ]);
  for (const key of Object.keys(p)) {
    if (!known.has(key)) throw new Error(`Unknown permission field "${key}".`);
  }
  if (p.toolExecutionPolicy !== undefined) {
    if (!TOOL_POLICIES.includes(p.toolExecutionPolicy as ToolExecutionPolicy)) {
      throw new Error(`toolExecutionPolicy must be one of ${TOOL_POLICIES.join(', ')}.`);
    }
    out.toolExecutionPolicy = p.toolExecutionPolicy as ToolExecutionPolicy;
  }
  for (const key of ['nonWorkspaceFileAccess', 'internetAccess'] as const) {
    if (p[key] !== undefined) {
      if (!ACCESS_POLICIES.includes(p[key] as AccessPolicy)) {
        throw new Error(`${key} must be one of ${ACCESS_POLICIES.join(', ')}.`);
      }
      out[key] = p[key] as AccessPolicy;
    }
  }
  for (const key of ['commandAllowlist', 'commandDenylist', 'browserDomainAllowlist'] as const) {
    if (p[key] === undefined) continue;
    const list = p[key];
    if (!Array.isArray(list) || list.some((v) => typeof v !== 'string')) {
      throw new Error(`${key} must be an array of strings.`);
    }
    const bad = (list as string[]).find((v) => UNSAFE_RULE_CHARS.test(v));
    if (bad !== undefined) {
      throw new Error(`${key} entry ${JSON.stringify(bad)} contains a forbidden character ( ( ) " % , or newline ).`);
    }
    if (key === 'browserDomainAllowlist' && (list as string[]).some((d) => !/^[A-Za-z0-9.-]+$/.test(d))) {
      throw new Error('browserDomainAllowlist entries must be bare host names.');
    }
    out[key] = (list as string[]).map((v) => v.trim()).filter(Boolean);
  }
  return out;
}

export class PermissionEngine {
  private globalPolicy: PermissionPolicyConfig;
  private projectOverrides: Partial<PermissionPolicyConfig>;

  constructor(
    globalPolicy: PermissionPolicyConfig = DEFAULT_PERMISSION_POLICY,
    projectOverrides: Partial<PermissionPolicyConfig> = {}
  ) {
    this.globalPolicy = { ...globalPolicy };
    this.projectOverrides = { ...projectOverrides };
  }

  getEffectivePolicy(): PermissionPolicyConfig {
    return {
      ...this.globalPolicy,
      ...this.projectOverrides,
    };
  }

  updateGlobal(patch: Partial<PermissionPolicyConfig>): void {
    this.globalPolicy = { ...this.globalPolicy, ...patch };
  }

  updateProjectOverride(patch: Partial<PermissionPolicyConfig>): void {
    this.projectOverrides = { ...this.projectOverrides, ...patch };
  }

  evaluateCommand(command: string): PermissionDecision {
    const policy = this.getEffectivePolicy();
    const trimmed = command.trim();

    for (const denied of policy.commandDenylist) {
      if (denied && trimmed.toLowerCase().includes(denied.toLowerCase())) {
        return {
          action: 'deny',
          reason: `Command matched denylist entry "${denied}".`,
        };
      }
    }

    for (const allowed of policy.commandAllowlist) {
      if (allowed && trimmed.toLowerCase().startsWith(allowed.toLowerCase())) {
        return {
          action: 'allow',
          reason: `Command matched allowlist prefix "${allowed}".`,
        };
      }
    }

    if (policy.toolExecutionPolicy === 'always-proceed') {
      return { action: 'allow', reason: 'Policy is always-proceed.' };
    }
    if (policy.toolExecutionPolicy === 'strict') {
      return { action: 'deny', reason: 'Policy is strict (only allowlisted commands permitted).' };
    }
    return {
      action: 'ask',
      reason: `Policy "${policy.toolExecutionPolicy}" requires review for non-allowlisted commands.`,
    };
  }

  evaluateFileAccess(targetPath: string, workspaceRoot: string): PermissionDecision {
    const policy = this.getEffectivePolicy();
    const resolvedTarget = path.resolve(targetPath);
    const resolvedRoot = path.resolve(workspaceRoot);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    const insideWorkspace = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));

    if (insideWorkspace) {
      return { action: 'allow', reason: 'Path is inside active workspace.' };
    }

    return {
      action: policy.nonWorkspaceFileAccess,
      reason: `Path "${targetPath}" is outside workspace root (${policy.nonWorkspaceFileAccess}).`,
    };
  }

  evaluateDomain(urlString: string): PermissionDecision {
    const policy = this.getEffectivePolicy();
    let host: string;
    try {
      host = new URL(urlString).hostname.toLowerCase();
    } catch {
      return { action: 'deny', reason: `Invalid URL "${urlString}".` };
    }

    if (policy.browserDomainAllowlist.some((d) => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`))) {
      return { action: 'allow', reason: `Domain "${host}" is on browser allowlist.` };
    }

    return {
      action: policy.internetAccess,
      reason: `Domain "${host}" is not on browser allowlist (${policy.internetAccess}).`,
    };
  }
}
