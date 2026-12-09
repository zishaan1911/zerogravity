import type { ModelTier, PermissionPolicyConfig, ProviderKind, ProviderRouteConfig } from '@zerogravity/shared';
import { DEFAULT_ROUTE_CONFIG } from '@zerogravity/shared';
import { runAgyCli } from './agy-adapter.js';
import { runClaudeCli } from './claude-adapter.js';
import type { CliEffort, CliRunResult, CliStreamEvent } from './types.js';

export interface TieredInvokeRequest {
  prompt: string;
  cwd: string;
  tier: ModelTier;
  sessionId?: string;
  mcpConfigPath?: string;
  leanServerName?: string;
  mcpAllowedTools?: string[];
  strictLeanTools?: boolean;
  mode?: 'accept-edits' | 'auto' | 'plan';
  permissionPolicy?: PermissionPolicyConfig;
  timeoutMs?: number;
  routeConfig?: ProviderRouteConfig;
  providerOverride?: ProviderKind;
  modelOverride?: string;
  effortOverride?: CliEffort;
  binaryOverride?: string;
}

export interface ResolvedRoute {
  provider: ProviderKind;
  model: string;
  effort: CliEffort;
}

export function resolveRoute(
  tier: ModelTier,
  config: ProviderRouteConfig = DEFAULT_ROUTE_CONFIG
): ResolvedRoute {
  return tier === 'tier1-cheap' ? config.tier1 : config.tier2;
}

export async function invokeTieredCli(
  request: TieredInvokeRequest,
  onEvent?: (event: CliStreamEvent) => void
): Promise<CliRunResult> {
  const base = resolveRoute(request.tier, request.routeConfig);
  const provider = request.providerOverride ?? base.provider;
  const model = request.modelOverride ?? base.model;
  const effort = request.effortOverride ?? base.effort;

  const runOpts = {
    prompt: request.prompt,
    cwd: request.cwd,
    model,
    effort,
    tier: request.tier,
    sessionId: request.sessionId,
    mcpConfigPath: request.mcpConfigPath,
    leanServerName: request.leanServerName,
    mcpAllowedTools: request.mcpAllowedTools,
    strictLeanTools: request.strictLeanTools,
    mode: request.mode,
    permissionPolicy: request.permissionPolicy,
    timeoutMs: request.timeoutMs,
    binaryOverride: request.binaryOverride,
  };

  if (provider === 'claude-cli') {
    return runClaudeCli(runOpts, onEvent);
  }
  return runAgyCli(runOpts, onEvent);
}
