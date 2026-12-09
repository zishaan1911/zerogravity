import type { ModelTier, PermissionPolicyConfig, ProviderKind } from '@zerogravity/shared';

export type CliEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface CliRunOptions {
  prompt: string;
  cwd: string;
  model: string;
  effort: CliEffort;
  tier: ModelTier;
  sessionId?: string;
  mcpConfigPath?: string;
  /** Name of the bundled lean-tools server inside mcpConfigPath, when it is included. */
  leanServerName?: string;
  /** Extra allow rules for MCP tools (e.g. `mcp__github`) from servers the user enabled. */
  mcpAllowedTools?: string[];
  strictLeanTools?: boolean;
  mode?: 'accept-edits' | 'auto' | 'plan';
  /** Enforced on the CLI (tool rules for claude, auto-mode gate for agy). Defaults to DEFAULT_PERMISSION_POLICY. */
  permissionPolicy?: PermissionPolicyConfig;
  timeoutMs?: number;
  binaryOverride?: string;
}

export type CliStreamEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; name: string; inputSummary?: string }
  | { type: 'question'; question: string; options: string[] }
  | { type: 'tool_result'; name?: string; isError?: boolean }
  | {
      type: 'usage';
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      measurementKind: 'exact' | 'estimated';
    }
  | { type: 'rate_limit'; rawMessage: string }
  | { type: 'notice'; message: string }
  | { type: 'error'; message: string };

export interface CliRunResult {
  provider: ProviderKind;
  model: string;
  tier: ModelTier;
  exitCode: number;
  sessionId?: string;
  text: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  measurementKind: 'exact' | 'estimated';
  rateLimitNotices: string[];
  durationMs: number;
  stderr: string;
}

export interface QuotaLimit {
  /** e.g. "Gemini Models", "Claude and GPT models". */
  group: string;
  /** e.g. "Weekly Limit Remaining", "Five Hour Limit Remaining". */
  window: string;
  remainingPercent: number;
  /** ISO time the limit resets; omitted when the CLI reports none. */
  resetsAt?: string;
}

export interface QuotaProbeResult {
  provider: ProviderKind;
  ok: boolean;
  rawOutput: string;
  checkedAt: string;
  /** Parsed rows of `agy usage`; empty when the output wasn't recognised. */
  limits: QuotaLimit[];
}
