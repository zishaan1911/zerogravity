import * as vscode from 'vscode';

/** Reads Zerogravity settings (user + workspace, already merged by VS Code). */
function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('zerogravity');
}

/** Payload for the daemon's POST /api/config, built from the current settings. */
export function buildDaemonConfig(): Record<string, unknown> {
  const c = cfg();
  return {
    routeConfig: {
      tier1: {
        provider: c.get('tier1Provider', 'agy-cli'),
        model: c.get('tier1Model', 'hydrogen'),
        effort: c.get('tier1Effort', 'low'),
      },
      tier2: {
        provider: c.get('tier2Provider', 'claude-cli'),
        model: c.get('tier2Model', 'sonnet'),
        effort: c.get('tier2Effort', 'medium'),
      },
    },
    permissions: {
      toolExecutionPolicy: c.get('toolExecutionPolicy', 'request-review'),
      commandAllowlist: c.get<string[]>('commandAllowlist', []),
      commandDenylist: c.get<string[]>('commandDenylist', []),
      internetAccess: c.get('internetAccess', 'ask'),
      browserDomainAllowlist: c.get<string[]>('browserDomainAllowlist', []),
      nonWorkspaceFileAccess: c.get('nonWorkspaceFileAccess', 'ask'),
    },
    budgetConfig: {
      maxTokensPerTask: Math.round(c.get('budget.maxTokensPerTask', 50_000)),
      maxTokensPerSession: Math.round(c.get('budget.maxTokensPerSession', 200_000)),
      maxTokensPerDay: Math.round(c.get('budget.maxTokensPerDay', 1_000_000)),
      warnAtPercent: Math.round(c.get('budget.warnAtPercent', 80)),
    },
    strictLeanTools: c.get('context.strictLeanTools', true),
    leanTools: c.get('context.leanTools', true),
  };
}

export interface ChatDefaults {
  mode: string;
  provider: string;
  model: string;
  effort: string;
  contextProvider: string;
  contextModel: string;
  contextEffort: string;
  includeRepoMap: boolean;
  repoMapMaxTokens: number;
  sendShortcut: 'enter' | 'ctrlEnter';
  fontSize: number;
}

/** Defaults the chat panel applies to new conversations. */
export function readChatDefaults(): ChatDefaults {
  const c = cfg();
  return {
    mode: c.get('chat.defaultMode', 'auto'),
    provider: c.get('tier2Provider', 'claude-cli'),
    model: c.get('tier2Model', 'sonnet'),
    effort: c.get('tier2Effort', 'medium'),
    contextProvider: c.get('tier1Provider', 'agy-cli'),
    contextModel: c.get('tier1Model', 'hydrogen'),
    contextEffort: c.get('tier1Effort', 'low'),
    includeRepoMap: c.get('context.includeRepoMap', true),
    repoMapMaxTokens: c.get('context.repoMapMaxTokens', 800),
    sendShortcut: c.get('chat.sendShortcut', 'enter'),
    fontSize: c.get('chat.fontSize', 13.5),
  };
}

/**
 * Writes settings changed from the chat panel. Each key goes to the scope that
 * currently defines it (workspace if set there), otherwise to user settings.
 */
export async function updateSettings(values: Record<string, unknown>): Promise<void> {
  const allowed = new Set([
    'chat.defaultMode',
    'tier1Provider',
    'tier1Model',
    'tier1Effort',
    'context.includeRepoMap',
  ]);
  const c = cfg();
  for (const [key, value] of Object.entries(values)) {
    if (!allowed.has(key)) continue;
    const inspected = c.inspect(key);
    const target =
      inspected?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await c.update(key, value, target);
  }
}
