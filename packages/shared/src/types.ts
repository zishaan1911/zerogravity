export type ProviderKind = 'claude-cli' | 'agy-cli';
export type ModelTier = 'tier1-cheap' | 'tier2-frontier';

export interface ProviderRouteConfig {
  tier1: {
    provider: ProviderKind;
    model: string;
    effort: 'low' | 'medium';
  };
  tier2: {
    provider: ProviderKind;
    model: string;
    effort: 'medium' | 'high';
  };
}

export interface TokenUsageRecord {
  id?: number;
  timestamp: string;
  sessionId: string;
  provider: ProviderKind;
  tier: ModelTier;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  tokensSavedEstimate: number;
  measurementKind: 'exact' | 'estimated';
  note?: string;
}

export interface WasteEventRecord {
  id?: number;
  timestamp: string;
  sessionId: string;
  kind:
    | 'dedup_read_hit'
    | 'outline_enforced'
    | 'fuzzy_patch_recovered'
    | 'log_condensed'
    | 'budget_warning'
    | 'budget_blocked';
  tokensSaved: number;
  detail: string;
}

export interface SymbolOutlineItem {
  kind: 'class' | 'interface' | 'type' | 'function' | 'method' | 'const' | 'enum' | 'export';
  name: string;
  startLine: number;
  endLine: number;
  signature: string;
}

export interface TokenBudgetConfig {
  maxTokensPerTask: number;
  maxTokensPerSession: number;
  maxTokensPerDay: number;
  warnAtPercent: number;
}

export const DEFAULT_ROUTE_CONFIG: ProviderRouteConfig = {
  tier1: {
    provider: 'agy-cli',
    model: 'gemini-4-hydrogen-low',
    effort: 'low',
  },
  tier2: {
    provider: 'claude-cli',
    model: 'sonnet',
    effort: 'medium',
  },
};

export const DEFAULT_BUDGET_CONFIG: TokenBudgetConfig = {
  maxTokensPerTask: 50_000,
  maxTokensPerSession: 200_000,
  maxTokensPerDay: 1_000_000,
  warnAtPercent: 80,
};

/** How tool/command execution requests from the agent CLIs are handled. */
export type ToolExecutionPolicy =
  | 'always-proceed'
  | 'request-review'
  | 'strict'
  | 'proceed-in-sandbox';

export type AccessPolicy = 'allow' | 'ask' | 'deny';

/**
 * Permission policy enforced on the agent CLIs. The CLIs run headless (`-p` / `--print`),
 * so nobody can answer a prompt: "ask" / "request-review" behave as deny for anything
 * not explicitly allowlisted.
 */
export interface PermissionPolicyConfig {
  toolExecutionPolicy: ToolExecutionPolicy;
  nonWorkspaceFileAccess: AccessPolicy;
  internetAccess: AccessPolicy;
  commandAllowlist: string[];
  commandDenylist: string[];
  browserDomainAllowlist: string[];
}

export const DEFAULT_PERMISSION_POLICY: PermissionPolicyConfig = {
  toolExecutionPolicy: 'request-review',
  nonWorkspaceFileAccess: 'ask',
  internetAccess: 'ask',
  commandAllowlist: ['npm test', 'npm run typecheck', 'git status', 'git diff'],
  commandDenylist: ['rm -rf /', 'format ', 'del /s /q C:\\'],
  browserDomainAllowlist: ['localhost', '127.0.0.1'],
};
