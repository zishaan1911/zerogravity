import type {
  ModelTier,
  ProviderKind,
  ProviderRouteConfig,
  TokenBudgetConfig,
} from '@zerogravity/shared';
import {
  DEFAULT_BUDGET_CONFIG,
  DEFAULT_PERMISSION_POLICY,
  DEFAULT_ROUTE_CONFIG,
  type PermissionPolicyConfig,
} from '@zerogravity/shared';
import {
  invokeTieredCli,
  probeAgyUsage,
  type CliEffort,
  type CliRunResult,
  type CliStreamEvent,
  type QuotaProbeResult,
} from '@zerogravity/cli-adapters';
import { DedupContextCache } from '@zerogravity/lean-mcp';
import { TokenLedger, type BudgetStatus, type SessionSummary } from './ledger.js';
import type { CustomizationsLoader } from './customizations.js';
import type { McpRegistry, McpRunConfig } from './mcp-registry.js';
import {
  buildPreFlightBrief,
  type AttachedFileSlice,
  type PreFlightBrief,
} from './preflight.js';

export class BudgetExceededError extends Error {
  readonly status: BudgetStatus;

  constructor(status: BudgetStatus) {
    super(
      `Token budget exceeded (session: ${status.sessionUsed}/${status.sessionLimit}, day: ${status.dayUsed}/${status.dayLimit}). Increase budget or start a new session.`
    );
    this.name = 'BudgetExceededError';
    this.status = status;
  }
}

export interface OrchestratorConfig {
  dbPath: string;
  routeConfig?: ProviderRouteConfig;
  budgetConfig?: TokenBudgetConfig;
  mcpConfigPath?: string;
  strictLeanTools?: boolean;
}

export interface ExecuteTaskRequest {
  sessionId: string;
  userTask: string;
  cwd: string;
  tier: ModelTier;
  includeRepoMap?: boolean;
  repoMapMaxTokens?: number;
  attachedFiles?: AttachedFileSlice[];
  searchHints?: string[];
  cliSessionId?: string;
  providerOverride?: ProviderKind;
  modelOverride?: string;
  effortOverride?: CliEffort;
  binaryOverride?: string;
  mode?: 'accept-edits' | 'auto' | 'plan';
  timeoutMs?: number;
}

export interface ExecuteTaskResult {
  brief: PreFlightBrief;
  cliResult: CliRunResult;
  sessionSummary: SessionSummary;
  budgetStatus: BudgetStatus;
}

export class ZerogravityOrchestrator {
  readonly ledger: TokenLedger;
  readonly dedupCache: DedupContextCache;
  private routeConfig: ProviderRouteConfig;
  private budgetConfig: TokenBudgetConfig;
  private readonly mcpConfigPath?: string;
  private strictLeanTools: boolean;
  private leanTools = true;
  private customizations?: CustomizationsLoader;
  private mcpRegistry?: McpRegistry;
  private permissionPolicyProvider: () => PermissionPolicyConfig = () => DEFAULT_PERMISSION_POLICY;

  constructor(config: OrchestratorConfig) {
    this.ledger = new TokenLedger(config.dbPath);
    this.dedupCache = new DedupContextCache();
    this.routeConfig = config.routeConfig ?? DEFAULT_ROUTE_CONFIG;
    this.budgetConfig = config.budgetConfig ?? DEFAULT_BUDGET_CONFIG;
    this.mcpConfigPath = config.mcpConfigPath;
    this.strictLeanTools = config.strictLeanTools ?? true;
  }

  setRouteConfig(config: ProviderRouteConfig): void {
    this.routeConfig = config;
  }

  getRouteConfig(): ProviderRouteConfig {
    return this.routeConfig;
  }

  setBudgetConfig(config: TokenBudgetConfig): void {
    this.budgetConfig = config;
  }

  setStrictLeanTools(enabled: boolean): void {
    this.strictLeanTools = enabled;
  }

  getStrictLeanTools(): boolean {
    return this.strictLeanTools;
  }

  /** Whether runs get the bundled lean-tools MCP server. */
  setLeanTools(enabled: boolean): void {
    this.leanTools = enabled;
  }

  getLeanTools(): boolean {
    return this.leanTools;
  }

  /** Per-run MCP config (lean tools + the user's active servers); undefined when there is none. */
  private resolveMcpRun(policy: PermissionPolicyConfig): McpRunConfig | undefined {
    if (!this.mcpRegistry) return undefined;
    try {
      return this.mcpRegistry.writeRunConfig({
        includeLean: this.leanTools,
        allowOutsideWorkspace: policy.nonWorkspaceFileAccess === 'allow',
      });
    } catch (err) {
      console.error('[zerogravity-daemon] MCP config skipped:', err instanceof Error ? err.message : err);
      return undefined;
    }
  }

  getBudgetConfig(): TokenBudgetConfig {
    return this.budgetConfig;
  }

  /** Workspace/global rules & skills and the MCP catalog added to every pre-flight brief. */
  setCustomizations(customizations: CustomizationsLoader, mcpRegistry?: McpRegistry): void {
    this.customizations = customizations;
    this.mcpRegistry = mcpRegistry;
  }

  /** Source of the permission policy enforced on every CLI run (read fresh per task). */
  setPermissionPolicyProvider(provider: () => PermissionPolicyConfig): void {
    this.permissionPolicyProvider = provider;
  }

  async previewTask(request: ExecuteTaskRequest): Promise<{
    brief: PreFlightBrief;
    budgetStatus: BudgetStatus;
  }> {
    const brief = await buildPreFlightBrief({
      userTask: request.userTask,
      cwd: request.cwd,
      includeRepoMap: request.includeRepoMap,
      repoMapMaxTokens: request.repoMapMaxTokens,
      attachedFiles: request.attachedFiles,
      searchHints: request.searchHints,
      customizations: this.customizations,
      mcpRegistry: this.mcpRegistry,
    });
    const budgetStatus = this.ledger.checkBudget(request.sessionId, this.budgetConfig);
    return { brief, budgetStatus };
  }

  async executeTask(
    request: ExecuteTaskRequest,
    onEvent?: (event: CliStreamEvent) => void
  ): Promise<ExecuteTaskResult> {
    const now = new Date().toISOString();
    const preBudget = this.ledger.checkBudget(request.sessionId, this.budgetConfig);

    if (preBudget.state === 'blocked') {
      this.ledger.recordWasteEvent({
        timestamp: now,
        sessionId: request.sessionId,
        kind: 'budget_blocked',
        tokensSaved: 0,
        detail: `Blocked task before launch (session ${preBudget.sessionUsed}/${preBudget.sessionLimit})`,
      });
      throw new BudgetExceededError(preBudget);
    }

    const brief = await buildPreFlightBrief({
      userTask: request.userTask,
      cwd: request.cwd,
      // Do not re-send Repo Map on resumed CLI sessions (already in context!)
      includeRepoMap: request.cliSessionId ? false : request.includeRepoMap,
      repoMapMaxTokens: request.repoMapMaxTokens,
      attachedFiles: request.attachedFiles,
      searchHints: request.searchHints,
      dedupCache: this.dedupCache,
      customizations: this.customizations,
      mcpRegistry: this.mcpRegistry,
    });

    if (brief.estimatedTokens > this.budgetConfig.maxTokensPerTask) {
      const blockedStatus: BudgetStatus = { ...preBudget, state: 'blocked' };
      this.ledger.recordWasteEvent({
        timestamp: now,
        sessionId: request.sessionId,
        kind: 'budget_blocked',
        tokensSaved: brief.estimatedTokens,
        detail: `Pre-flight prompt (${brief.estimatedTokens} tokens) exceeded maxTokensPerTask (${this.budgetConfig.maxTokensPerTask})`,
      });
      throw new BudgetExceededError(blockedStatus);
    }

    if (brief.tokensSavedByPreFlight > 0) {
      this.ledger.recordWasteEvent({
        timestamp: now,
        sessionId: request.sessionId,
        kind: 'outline_enforced',
        tokensSaved: brief.tokensSavedByPreFlight,
        detail: `Pre-flight brief saved ~${brief.tokensSavedByPreFlight} tokens before invoking CLI`,
      });
    }

    const policy = this.permissionPolicyProvider();
    const mcpRun = this.resolveMcpRun(policy);
    const cliResult = await invokeTieredCli(
      {
        prompt: brief.prompt,
        cwd: request.cwd,
        tier: request.tier,
        sessionId: request.cliSessionId,
        mcpConfigPath: mcpRun?.path ?? this.mcpConfigPath,
        leanServerName: mcpRun?.leanServerName,
        mcpAllowedTools: mcpRun?.allowedTools,
        strictLeanTools: this.strictLeanTools,
        mode: request.mode,
        permissionPolicy: policy,
        timeoutMs: request.timeoutMs,
        routeConfig: this.routeConfig,
        providerOverride: request.providerOverride,
        modelOverride: request.modelOverride,
        effortOverride: request.effortOverride,
        binaryOverride: request.binaryOverride,
      },
      onEvent
    );

    this.ledger.recordUsage({
      timestamp: new Date().toISOString(),
      sessionId: request.sessionId,
      provider: cliResult.provider,
      tier: cliResult.tier,
      model: cliResult.model,
      inputTokens: cliResult.inputTokens,
      cachedInputTokens: cliResult.cachedInputTokens,
      outputTokens: cliResult.outputTokens,
      tokensSavedEstimate: brief.tokensSavedByPreFlight,
      measurementKind: cliResult.measurementKind,
      note:
        cliResult.rateLimitNotices.length > 0
          ? `Rate limit: ${cliResult.rateLimitNotices[0]}`
          : undefined,
    });

    return {
      brief,
      cliResult,
      sessionSummary: this.ledger.getSessionSummary(request.sessionId),
      budgetStatus: this.ledger.checkBudget(request.sessionId, this.budgetConfig),
    };
  }

  probeAgyQuota(binaryOverride?: string): Promise<QuotaProbeResult> {
    return probeAgyUsage(binaryOverride);
  }

  close(): void {
    this.ledger.close();
  }
}
