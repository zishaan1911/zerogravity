import path from 'node:path';
import * as vscode from 'vscode';
import { DaemonBridge } from './daemonBridge';
import { ZerogravityStatusBar } from './statusBar';
import { ZerogravityChatViewProvider } from './chatView';
import { ZerogravityCodeLensProvider } from './codelens';
import { ZerogravityDiagnosticFixProvider } from './codeActions';
import { buildDaemonConfig, readChatDefaults } from './settings';
import { ZerogravitySettingsPanel } from './settingsPanel';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const workspaceRoot =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();

  const outputChannel = vscode.window.createOutputChannel('Zerogravity');
  const daemon = new DaemonBridge((line) => outputChannel.appendLine(line));
  await daemon.ensureStarted(context.extensionPath, workspaceRoot);

  const statusBar = new ZerogravityStatusBar();
  const chatProvider = new ZerogravityChatViewProvider(daemon, statusBar, workspaceRoot, context.extensionUri);

  // Settings (user + workspace) are the source of truth; push them to the daemon
  // at startup and whenever they change, and keep the chat's defaults in step.
  const syncSettingsToDaemon = async () => {
    try {
      await daemon.postJson('/api/config', buildDaemonConfig());
    } catch (err) {
      outputChannel.appendLine(`[settings] Could not sync settings to daemon: ${err instanceof Error ? err.message : String(err)}`);
      vscode.window.showWarningMessage(
        `Zerogravity: a setting was rejected by the daemon (${err instanceof Error ? err.message : String(err)}). See the Zerogravity output channel.`
      );
    }
  };
  await syncSettingsToDaemon();
  const applyStatusBarSetting = () => statusBar.setVisible(vscode.workspace.getConfiguration('zerogravity').get('statusBar.enabled', true));
  applyStatusBarSetting();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('zerogravity')) return;
      void syncSettingsToDaemon();
      applyStatusBarSetting();
      chatProvider.pushDefaults(readChatDefaults());
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.openSettings', (section?: string) =>
      ZerogravitySettingsPanel.show(context, daemon, workspaceRoot, typeof section === 'string' ? section : undefined)
    ),
    vscode.commands.registerCommand('zerogravity.refreshChat', () => chatProvider.refreshAll()),
    vscode.commands.registerCommand('zerogravity.showLogs', () => outputChannel.show(true))
  );

  context.subscriptions.push(
    daemon,
    statusBar,
    outputChannel,
    vscode.window.registerWebviewViewProvider(
      ZerogravityChatViewProvider.viewType,
      chatProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    vscode.languages.registerCodeLensProvider(
      { scheme: 'file' },
      new ZerogravityCodeLensProvider()
    ),
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      new ZerogravityDiagnosticFixProvider(),
      { providedCodeActionKinds: ZerogravityDiagnosticFixProvider.providedCodeActionKinds }
    )
  );

  // 1. Focus Sidebar
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.openChat', () =>
      vscode.commands.executeCommand('zerogravity.chatView.focus')
    )
  );

  // 2. Native Ctrl+I Inline Command (attaches ONLY selected line range!)
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.inlineCommand', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const sel = editor.selection;
      const startLine = sel.start.line + 1;
      const endLine = sel.isEmpty ? Math.min(editor.document.lineCount, startLine + 20) : sel.end.line + 1;
      const relPath = path.relative(workspaceRoot, editor.document.uri.fsPath).replace(/\\/g, '/');

      const instruction = await vscode.window.showInputBox({
        title: `Zerogravity Inline (${relPath}:${startLine}-${endLine})`,
        prompt: 'Enter a targeted edit or question — only this line range will be sent',
        placeHolder: 'e.g. Refactor to avoid extra allocations',
      });
      if (!instruction) return;

      await chatProvider.openWithScopedPrompt({
        userTask: instruction,
        filePath: relPath,
        startLine,
        endLine,
        tier: 'tier2-frontier',
      });
    })
  );

  // 3. Native CodeLens Symbol Action
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'zerogravity.codeLensAction',
      async (verb: string, filePath: string, startLine: number, endLine: number, name: string) => {
        const relPath = path.relative(workspaceRoot, filePath).replace(/\\/g, '/');
        await chatProvider.openWithScopedPrompt({
          userTask: `${verb} \`${name}\` in ${relPath} (L${startLine}-L${endLine}).`,
          filePath: relPath,
          startLine,
          endLine,
          tier: verb === 'Explain' ? 'tier1-cheap' : 'tier2-frontier',
        });
      }
    )
  );

  // 4. Native Diagnostic Quick Fix (Ctrl+.)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'zerogravity.fixDiagnostic',
      async (filePath: string, startLine: number, endLine: number, message: string) => {
        const relPath = path.relative(workspaceRoot, filePath).replace(/\\/g, '/');
        await chatProvider.openWithScopedPrompt({
          userTask: `Fix this diagnostic with a minimal patch:\n${message}`,
          filePath: relPath,
          startLine,
          endLine,
          tier: 'tier2-frontier',
        });
      }
    )
  );

  // 5. Native QuickPick Route Switcher
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.configureRoutes', async () => {
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: '$(zap) Tier-1: agy CLI (hydrogen · low) + Tier-2: Claude Code (sonnet)',
            t1: { provider: 'agy-cli', model: 'hydrogen', effort: 'low' },
            t2: { provider: 'claude-cli', model: 'sonnet', effort: 'medium' },
          },
          {
            label: '$(zap) Tier-1: Claude Code (haiku · low) + Tier-2: Claude Code (sonnet)',
            t1: { provider: 'claude-cli', model: 'haiku', effort: 'low' },
            t2: { provider: 'claude-cli', model: 'sonnet', effort: 'medium' },
          },
          {
            label: '$(zap) Tier-1: agy CLI (hydrogen · low) + Tier-2: agy CLI (pro · high)',
            t1: { provider: 'agy-cli', model: 'hydrogen', effort: 'low' },
            t2: { provider: 'agy-cli', model: 'pro', effort: 'high' },
          },
          {
            label: '$(pulse) Probe live `agy usage` quota',
            probe: true,
          },
        ],
        { title: 'Zerogravity CLI Routing & Quota' }
      );
      if (!choice) return;

      if ('probe' in choice && choice.probe) {
        await vscode.commands.executeCommand('zerogravity.probeAgyQuota');
        return;
      }

      if ('t1' in choice && choice.t1 && choice.t2) {
        await daemon.postJson('/api/config', {
          routeConfig: { tier1: choice.t1, tier2: choice.t2 },
        });
        vscode.window.showInformationMessage(`Zerogravity route updated: ${choice.label}`);
      }
    })
  );

  // 6. Probe agy usage -> Native Output Channel
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.probeAgyQuota', async () => {
      outputChannel.show(true);
      outputChannel.appendLine(`[${new Date().toISOString()}] Running agy usage...`);
      const res = await daemon.getJson<{ rawOutput: string }>('/api/quota/agy');
      outputChannel.appendLine(res.rawOutput || '(no output)');
    })
  );

  // 7. Native Git Checkpoints
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.createCheckpoint', async () => {
      const label = await vscode.window.showInputBox({
        title: 'Zerogravity Git Checkpoint',
        prompt: 'Checkpoint label',
        value: 'Before agent edit',
      });
      if (!label) return;
      const cp = await daemon.postJson<{ id: string }>('/api/checkpoints', { label });
      vscode.window.showInformationMessage(`Created Zerogravity checkpoint ${cp.id}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.restoreCheckpoint', async () => {
      const { checkpoints } = await daemon.getJson<{
        checkpoints: Array<{ id: string; label: string; createdAt: string }>;
      }>('/api/checkpoints');
      if (checkpoints.length === 0) {
        vscode.window.showInformationMessage('No Zerogravity checkpoints in this session.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        checkpoints.map((c) => ({ label: c.label, description: c.id, id: c.id })),
        { title: 'Restore Zerogravity Git Checkpoint' }
      );
      if (!picked) return;
      await daemon.postJson(`/api/checkpoints/${encodeURIComponent(picked.id)}/restore`, {});
      vscode.window.showInformationMessage(`Restored checkpoint: ${picked.label}`);
    })
  );

  // 8. Spawn Isolated Subagent (Optional Git Worktree)
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.spawnSubagent', async () => {
      const role = await vscode.window.showQuickPick(['research', 'coder', 'verifier'], {
        title: 'Zerogravity Subagent Role',
      });
      if (!role) return;

      const mode = await vscode.window.showQuickPick(
        [
          { label: 'worktree', description: 'Isolated git worktree branch (safe for parallel edits)' },
          { label: 'inherit', description: 'Read-only / shared workspace context' },
        ],
        { title: 'Subagent Workspace Isolation' }
      );
      if (!mode) return;

      const task = await vscode.window.showInputBox({
        title: `Zerogravity Subagent (${role} · ${mode.label})`,
        prompt: 'Describe the isolated task — only a distilled summary returns to your main session',
      });
      if (!task) return;

      outputChannel.show(true);
      outputChannel.appendLine(`[Subagent] Spawning ${role} (${mode.label}): ${task}`);
      const rec = await daemon.postJson<{
        id: string;
        status: string;
        distilledSummary?: string;
        changedFiles?: string[];
        tokensUsed?: number;
      }>('/api/subagents', {
        role,
        task,
        tier: role === 'research' ? 'tier1-cheap' : 'tier2-frontier',
        workspaceMode: mode.label,
      });

      outputChannel.appendLine(
        `[Subagent ${rec.id}] status=${rec.status} tokens=${rec.tokensUsed ?? 0} changed=${(rec.changedFiles ?? []).join(', ') || 'none'}`
      );
      if (rec.distilledSummary) outputChannel.appendLine(rec.distilledSummary);
    })
  );

  // 9. Inspect Loaded .agents/ Rules, Skills & Lazy MCPs
  context.subscriptions.push(
    vscode.commands.registerCommand('zerogravity.inspectCustomizations', async () => {
      const data = await daemon.getJson<{
        rules: Array<{ name: string; scope: string; globs: string[]; estimatedTokens: number }>;
        skills: Array<{ name: string; description: string; scope: string }>;
        mcpServers: Array<{ name: string; transport: string; enabled: boolean }>;
      }>('/api/customizations');

      outputChannel.show(true);
      outputChannel.appendLine('=== Zerogravity Customizations (Token-Minimal Loading) ===');
      outputChannel.appendLine(`Rules (${data.rules.length}):`);
      for (const r of data.rules) {
        outputChannel.appendLine(
          `  - [${r.scope}] ${r.name} (~${r.estimatedTokens}t) globs=${r.globs.length ? r.globs.join(',') : 'alwaysApply'}`
        );
      }
      outputChannel.appendLine(`Skills Catalog (${data.skills.length}):`);
      for (const s of data.skills) {
        outputChannel.appendLine(`  - [${s.scope}] ${s.name}: ${s.description}`);
      }
      outputChannel.appendLine(`Lazy MCP Servers (${data.mcpServers.length}):`);
      for (const m of data.mcpServers) {
        outputChannel.appendLine(`  - ${m.name} (${m.transport}) enabled=${m.enabled}`);
      }
    })
  );
}

export function deactivate(): void {
  // Handled by context.subscriptions disposables
}
