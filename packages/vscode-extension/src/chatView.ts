import path from 'node:path';
import * as vscode from 'vscode';
import type { DaemonBridge, LedgerResponse, PreviewResponse } from './daemonBridge';
import type { ZerogravityStatusBar } from './statusBar';
import { readChatDefaults, updateSettings, type ChatDefaults } from './settings';
import { renderWebviewPage, webviewOptions } from './webviewHtml';

export interface ScopedPromptRequest {
  userTask: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  tier?: 'tier1-cheap' | 'tier2-frontier';
  autoSend?: boolean;
}

export class ZerogravityChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'zerogravity.chatView';

  private view: vscode.WebviewView | undefined;
  sessionId = `zg-${Date.now()}`;

  constructor(
    private readonly daemon: DaemonBridge,
    private readonly statusBar: ZerogravityStatusBar,
    private readonly workspaceRoot: string,
    private readonly extensionUri: vscode.Uri
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = webviewOptions(this.extensionUri);
    webviewView.webview.html = renderWebviewPage(webviewView.webview, this.extensionUri, 'chat');

    webviewView.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      try {
        if (msg.type === 'init') {
          await this.pushInitialState();
        } else if (msg.type === 'newSession') {
          this.sessionId = `zg-${Date.now()}`;
          this.post({
            type: 'sessionSwitched',
            sessionId: this.sessionId,
            title: 'New Conversation',
            messages: [],
          });
          await this.refreshLedger();
          await this.pushSessions();
        } else if (msg.type === 'loadSession') {
          const targetId = String(msg.sessionId);
          const data = await this.daemon.getJson<{
            session: Record<string, unknown>;
            messages: Array<Record<string, unknown>>;
            ledger: LedgerResponse;
          }>(`/api/sessions/${encodeURIComponent(targetId)}`);
          this.sessionId = targetId;
          this.statusBar.update(data.ledger);
          this.post({
            type: 'sessionSwitched',
            sessionId: targetId,
            title: String(data.session?.title ?? 'Conversation'),
            session: data.session,
            messages: data.messages,
            ledger: data.ledger,
          });
        } else if (msg.type === 'deleteSession') {
          const targetId = String(msg.sessionId);
          await this.daemon.deleteJson(`/api/sessions/${encodeURIComponent(targetId)}`);
          if (this.sessionId === targetId) {
            this.sessionId = `zg-${Date.now()}`;
            this.post({
              type: 'sessionSwitched',
              sessionId: this.sessionId,
              title: 'New Conversation',
              messages: [],
            });
          }
          await this.pushSessions();
        } else if (msg.type === 'updateSettings') {
          // Persist to settings.json; the config listener then syncs the daemon.
          await updateSettings((msg.values ?? {}) as Record<string, unknown>);
          this.post({ type: 'configSaved' });
        } else if (msg.type === 'preview') {
          const preview = await this.daemon.postJson<PreviewResponse>('/api/preview', {
            sessionId: this.sessionId,
            cwd: this.workspaceRoot,
            ...(msg.payload as Record<string, unknown>),
          });
          this.post({ type: 'previewResult', preview });
        } else if (msg.type === 'execute') {
          await this.daemon.streamExecute(
            {
              sessionId: this.sessionId,
              cwd: this.workspaceRoot,
              ...(msg.payload as Record<string, unknown>),
            },
            (event, data) => {
              this.post({ type: 'streamEvent', event, data });
            }
          );
          await this.refreshLedger();
          await this.pushSessions();
          await this.pushFilesChanged();
        } else if (msg.type === 'reviewDiff') {
          await vscode.commands.executeCommand('workbench.view.scm');
        } else if (msg.type === 'probeAgy' || msg.type === 'checkUsage') {
          await this.showUsage();
        } else if (msg.type === 'copyText') {
          await vscode.env.clipboard.writeText(String(msg.text ?? ''));
          vscode.window.setStatusBarMessage('Copied to clipboard', 1500);
        } else if (msg.type === 'restoreCheckpoint') {
          await vscode.commands.executeCommand('zerogravity.restoreCheckpoint');
        } else if (msg.type === 'openLink') {
          const href = String(msg.href ?? '');
          if (/^(https?:|mailto:)/i.test(href)) {
            // VS Code shows its own trusted-domain prompt before opening external links.
            await vscode.env.openExternal(vscode.Uri.parse(href));
          }
        } else if (msg.type === 'openFile') {
          await this.openWorkspaceFile(String(msg.path ?? ''), typeof msg.line === 'number' ? msg.line : undefined);
        } else if (msg.type === 'openSettings') {
          await vscode.commands.executeCommand('zerogravity.openSettings', msg.section);
        }
      } catch (err) {
        this.post({
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  async openWithScopedPrompt(req: ScopedPromptRequest): Promise<void> {
    await vscode.commands.executeCommand('zerogravity.chatView.focus');
    this.post({ type: 'prefillScoped', req });
  }

  /** Opens the chat's Usage panel: Antigravity's account limits plus this workspace's token budgets. */
  async showUsage(): Promise<void> {
    if (!this.view) await vscode.commands.executeCommand('zerogravity.chatView.focus');
    this.post({ type: 'usage', loading: true });
    const [quota, ledger] = await Promise.allSettled([
      this.daemon.getJson<{ ok: boolean; rawOutput: string; checkedAt: string; limits?: unknown[] }>('/api/quota/agy'),
      this.daemon.getJson<LedgerResponse>(`/api/ledger/${encodeURIComponent(this.sessionId)}`),
    ]);
    this.post({
      type: 'usage',
      quota: quota.status === 'fulfilled' ? quota.value : { ok: false, rawOutput: String(quota.reason), limits: [] },
      budget: ledger.status === 'fulfilled' ? ledger.value.budget : undefined,
      checkedAt: new Date().toISOString(),
    });
  }

  async refreshLedger(): Promise<void> {
    try {
      const ledger = await this.daemon.getJson<LedgerResponse>(
        `/api/ledger/${encodeURIComponent(this.sessionId)}`
      );
      this.statusBar.update(ledger);
      this.post({ type: 'ledgerUpdate', ledger });
    } catch {
      // daemon starting
    }
  }

  private async pushSessions(): Promise<void> {
    try {
      const { sessions } = await this.daemon.getJson<{ sessions: Array<Record<string, unknown>> }>(
        '/api/sessions'
      );
      this.post({ type: 'sessionsList', sessions, activeSessionId: this.sessionId });
    } catch {
      // ignore
    }
  }

  private async pushFilesChanged(): Promise<void> {
    try {
      const diff = await this.daemon.getJson<{
        files: Array<{ path: string; status: string; additions: number; deletions: number }>;
      }>('/api/files-changed');
      this.post({ type: 'filesChanged', files: diff.files });
    } catch {
      // ignore
    }
  }

  private async pushInitialState(): Promise<void> {
    try {
      const [config, wsFiles, sessRes, catalog] = await Promise.all([
        this.daemon.getJson<Record<string, unknown>>('/api/config'),
        this.daemon.getJson<{ files: Array<{ path: string; lines: number; willOutline: boolean }> }>(
          '/api/workspace-files'
        ),
        this.daemon.getJson<{ sessions: Array<Record<string, unknown>> }>('/api/sessions'),
        this.daemon.getJson<Record<string, unknown>>('/api/catalog'),
      ]);
      this.post({
        type: 'initData',
        config,
        files: wsFiles.files,
        sessions: sessRes.sessions,
        catalog,
        activeSessionId: this.sessionId,
        defaults: readChatDefaults(),
      });
      await this.refreshLedger();
      await this.pushFilesChanged();
    } catch (err) {
      // Still apply local defaults (font, shortcut, mode) so the panel is usable.
      this.post({ type: 'applyDefaults', defaults: readChatDefaults() });
      this.post({
        type: 'error',
        message: `Daemon unavailable: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  /** Opens a file referenced in a response, only if it is inside the workspace. */
  private async openWorkspaceFile(relOrAbs: string, line?: number): Promise<void> {
    if (!relOrAbs) return;
    const target = path.resolve(this.workspaceRoot, relOrAbs);
    const rel = path.relative(this.workspaceRoot, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      vscode.window.showWarningMessage(`Zerogravity: not opening ${relOrAbs} (outside the workspace).`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (line && line > 0) {
        const pos = new vscode.Position(Math.min(line, doc.lineCount) - 1, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    } catch {
      vscode.window.showWarningMessage(`Zerogravity: could not open ${relOrAbs}.`);
    }
  }

  /** Reloads everything the panel shows (e.g. after history was cleared from Settings). */
  async refreshAll(): Promise<void> {
    await this.pushSessions();
    await this.refreshLedger();
  }

  /** Sends updated chat defaults (from Settings) to the open chat view. */
  pushDefaults(defaults: ChatDefaults): void {
    this.post({ type: 'applyDefaults', defaults });
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }
}
