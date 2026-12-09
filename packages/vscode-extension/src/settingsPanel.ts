import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { DaemonBridge } from './daemonBridge';
import { renderWebviewPage, webviewOptions } from './webviewHtml';

const SECTION = 'zerogravity';

type Scope = 'user' | 'workspace';

interface SchemaProperty {
  key: string;
  type: string;
  description?: string;
  enum?: string[];
  enumDescriptions?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  order?: number;
}

interface SchemaCategory {
  id: string;
  title: string;
  properties: SchemaProperty[];
}

interface ValueInfo {
  default: unknown;
  user: unknown;
  workspace: unknown;
  effective: unknown;
}

/** Checks a value from the webview against the setting's schema before it is written. */
function validateValue(prop: SchemaProperty, value: unknown): unknown {
  const label = prop.key;
  switch (prop.type) {
    case 'boolean':
      if (typeof value !== 'boolean') throw new Error(`${label} must be on or off.`);
      return value;
    case 'number': {
      const n = typeof value === 'string' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${label} must be a number.`);
      if (prop.minimum !== undefined && n < prop.minimum) throw new Error(`${label} must be at least ${prop.minimum}.`);
      if (prop.maximum !== undefined && n > prop.maximum) throw new Error(`${label} must be at most ${prop.maximum}.`);
      return n;
    }
    case 'string':
      if (typeof value !== 'string') throw new Error(`${label} must be text.`);
      if (prop.enum && !prop.enum.includes(value)) throw new Error(`${label} must be one of ${prop.enum.join(', ')}.`);
      if (value.length > 200 || /[\r\n"%]/.test(value)) throw new Error(`${label} contains characters that are not allowed.`);
      return value.trim();
    case 'array': {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new Error(`${label} must be a list of text entries.`);
      const items = (value as string[]).map((v) => v.trim()).filter(Boolean);
      const bad = items.find((v) => /[()"%,\r\n]/.test(v));
      if (bad !== undefined) throw new Error(`"${bad}" contains a character that is not allowed: ( ) " % ,`);
      return [...new Set(items)];
    }
    default:
      throw new Error(`${label} cannot be edited here.`);
  }
}

/** Name must be a simple file/folder name: letters, digits, dash, underscore, dot. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Zerogravity Settings: an editor tab (like Cursor / Claude settings) over the
 * extension's own VS Code configuration, plus rules, skills, data and diagnostics.
 * Values live in normal user / workspace settings.json, so the native Settings UI
 * and this page always agree.
 */
function mcpScope(value: unknown): 'global' | 'workspace' {
  return value === 'workspace' ? 'workspace' : 'global';
}

export class ZerogravitySettingsPanel {
  static readonly viewType = 'zerogravity.settings';
  private static current: ZerogravitySettingsPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];

  static show(
    context: vscode.ExtensionContext,
    daemon: DaemonBridge,
    workspaceRoot: string,
    section?: string
  ): void {
    if (ZerogravitySettingsPanel.current) {
      ZerogravitySettingsPanel.current.panel.reveal(vscode.ViewColumn.Active);
      if (section) ZerogravitySettingsPanel.current.post({ type: 'navigate', section });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      ZerogravitySettingsPanel.viewType,
      'Zerogravity Settings',
      vscode.ViewColumn.Active,
      { ...webviewOptions(context.extensionUri), retainContextWhenHidden: true }
    );
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'zerogravity.svg');
    ZerogravitySettingsPanel.current = new ZerogravitySettingsPanel(panel, context, daemon, workspaceRoot, section);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly daemon: DaemonBridge,
    private readonly workspaceRoot: string,
    private initialSection?: string
  ) {
    panel.webview.html = renderWebviewPage(panel.webview, context.extensionUri, 'settings');

    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((msg: Record<string, unknown>) => {
        void this.handle(msg).catch((err) =>
          this.post({ type: 'toast', kind: 'error', message: err instanceof Error ? err.message : String(err) })
        );
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(SECTION)) this.post({ type: 'values', values: this.readValues() });
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.pushState())
    );
  }

  private dispose(): void {
    ZerogravitySettingsPanel.current = undefined;
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private get hasWorkspace(): boolean {
    return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  }

  // ---------------------------------------------------------------- schema / values

  private readSchema(): SchemaCategory[] {
    const contributes = (this.context.extension.packageJSON as {
      contributes?: { configuration?: Array<{ id: string; title: string; properties: Record<string, Omit<SchemaProperty, 'key'>> }> };
    }).contributes;
    return (contributes?.configuration ?? []).map((cat) => ({
      id: cat.id,
      title: cat.title,
      properties: Object.entries(cat.properties)
        .map(([key, p]) => ({ key: key.slice(SECTION.length + 1), ...p }))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
    }));
  }

  private readValues(): Record<string, ValueInfo> {
    const cfg = vscode.workspace.getConfiguration(SECTION);
    const out: Record<string, ValueInfo> = {};
    for (const cat of this.readSchema()) {
      for (const p of cat.properties) {
        const i = cfg.inspect(p.key);
        out[p.key] = {
          default: i?.defaultValue,
          user: i?.globalValue,
          workspace: i?.workspaceValue ?? i?.workspaceFolderValue,
          effective: cfg.get(p.key),
        };
      }
    }
    return out;
  }

  private async pushState(): Promise<void> {
    let catalog: unknown;
    try {
      catalog = await this.daemon.getJson('/api/catalog');
    } catch {
      catalog = undefined;
    }
    this.post({
      type: 'state',
      schema: this.readSchema(),
      values: this.readValues(),
      hasWorkspace: this.hasWorkspace,
      workspaceTrusted: vscode.workspace.isTrusted,
      catalog,
      section: this.initialSection,
      version: (this.context.extension.packageJSON as { version?: string }).version ?? '0.0.0',
    });
    this.initialSection = undefined;
  }

  // ---------------------------------------------------------------- messages

  private async handle(msg: Record<string, unknown>): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.pushState();
        await this.pushCustomizations();
        return;

      case 'set': {
        const prop = this.property(msg.key);
        const target = this.target(msg.scope);
        await vscode.workspace.getConfiguration(SECTION).update(prop.key, validateValue(prop, msg.value), target);
        return; // onDidChangeConfiguration pushes fresh values
      }

      case 'reset': {
        const key = this.knownKey(msg.key);
        await vscode.workspace.getConfiguration(SECTION).update(key, undefined, this.target(msg.scope));
        return;
      }

      case 'openNativeSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${this.context.extension.id}`);
        return;

      case 'openSettingsJson':
        await vscode.commands.executeCommand(
          msg.scope === 'workspace' ? 'workbench.action.openWorkspaceSettingsFile' : 'workbench.action.openSettingsJson'
        );
        return;

      case 'refreshCustomizations':
        await this.pushCustomizations();
        return;

      case 'createRule':
        await this.createRule(msg);
        return;

      case 'createSkill':
        await this.createSkill(msg);
        return;

      case 'openCustomization':
        await this.openCustomization(String(msg.path ?? ''));
        return;

      case 'openFolder':
        await this.openFolder(msg.scope === 'global' ? 'global' : 'workspace', msg.kind === 'skills' ? 'skills' : 'rules');
        return;

      case 'clearHistory':
        await this.clearHistory();
        return;

      case 'diagnostics':
        this.post({ type: 'diagnostics', diagnostics: await this.runDiagnostics() });
        return;

      case 'showLogs':
        await vscode.commands.executeCommand('zerogravity.showLogs');
        return;

      case 'mcpList':
        await this.pushMcp();
        return;

      case 'mcpAdd':
        await this.daemon.postJson('/api/mcp/servers', {
          scope: mcpScope(msg.scope),
          name: String(msg.name ?? '').trim(),
          server: msg.server,
        });
        this.post({ type: 'toast', kind: 'info', message: `Added ${String(msg.name)}. It's available from the next Claude request.` });
        this.post({ type: 'mcpAdded' });
        await this.pushMcp();
        return;

      case 'mcpToggle':
        await this.daemon.postJson(`/api/mcp/servers/${encodeURIComponent(String(msg.name))}/enabled`, {
          scope: mcpScope(msg.scope),
          enabled: msg.enabled === true,
        });
        await this.pushMcp();
        return;

      case 'mcpRemove': {
        const name = String(msg.name ?? '');
        const ok = await vscode.window.showWarningMessage(
          `Remove the MCP server "${name}" from ${mcpScope(msg.scope) === 'global' ? '~/.zerogravity/mcp.json' : '.agents/mcp.json'}?`,
          { modal: true },
          'Remove'
        );
        if (ok !== 'Remove') return;
        await this.daemon.deleteJson(
          `/api/mcp/servers/${encodeURIComponent(name)}?scope=${mcpScope(msg.scope)}`
        );
        await this.pushMcp();
        return;
      }

      case 'mcpApprove':
        await this.approveMcp(String(msg.name ?? ''));
        return;

      case 'mcpRevoke':
        await this.daemon.postJson(`/api/mcp/servers/${encodeURIComponent(String(msg.name))}/revoke`, {});
        await this.pushMcp();
        return;

      case 'mcpTest': {
        const name = String(msg.name ?? '');
        try {
          const result = await this.daemon.postJson(`/api/mcp/servers/${encodeURIComponent(name)}/test`, {});
          this.post({ type: 'mcpTest', name, result });
        } catch (err) {
          this.post({ type: 'mcpTest', name, result: { ok: false, tools: [], error: err instanceof Error ? err.message : String(err) } });
        }
        return;
      }

      case 'mcpOpenFile':
        await this.openMcpFile(mcpScope(msg.scope));
        return;
    }
  }

  // ---------------------------------------------------------------- MCP servers

  private async pushMcp(): Promise<void> {
    try {
      const data = await this.daemon.getJson<Record<string, unknown>>('/api/mcp');
      this.post({ type: 'mcp', ...data, hasWorkspace: this.hasWorkspace });
    } catch (err) {
      this.post({ type: 'mcp', error: `The Zerogravity daemon isn't reachable: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  /** Workspace servers come from the repo, so show exactly what would run before approving. */
  private async approveMcp(name: string): Promise<void> {
    const data = await this.daemon.getJson<{
      servers: Array<{ name: string; scope: string; transport: string; command?: string; args: string[]; url?: string }>;
    }>('/api/mcp');
    const s = data.servers.find((x) => x.name === name && x.scope === 'workspace');
    if (!s) throw new Error(`No workspace server named "${name}".`);
    const what = s.transport === 'stdio' ? [s.command, ...s.args].join(' ') : s.url;
    const ok = await vscode.window.showWarningMessage(
      `Allow the workspace MCP server "${name}"?`,
      {
        modal: true,
        detail:
          `It is defined in this folder's .agents/mcp.json, so it came with the project. ` +
          `Approving lets Zerogravity ${s.transport === 'stdio' ? 'run this command' : 'connect to this URL'} for agent requests:\n\n${what}\n\n` +
          'Only approve it if you trust this project. Editing the definition cancels the approval.',
      },
      'Approve'
    );
    if (ok !== 'Approve') return;
    await this.daemon.postJson(`/api/mcp/servers/${encodeURIComponent(name)}/approve`, {});
    await this.pushMcp();
  }

  private async openMcpFile(scope: 'global' | 'workspace'): Promise<void> {
    const roots = this.roots();
    const dir = scope === 'global' ? roots.global : roots.workspace;
    if (!dir) throw new Error('Open a folder to use workspace MCP servers.');
    const file = path.join(dir, 'mcp.json');
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }, null, 2) + '\n', 'utf8');
    }
    await this.openInEditor(file);
  }

  private property(raw: unknown): SchemaProperty {
    const key = String(raw ?? '');
    for (const c of this.readSchema()) {
      const p = c.properties.find((x) => x.key === key);
      if (p) return p;
    }
    throw new Error(`Unknown setting: ${key}`);
  }

  private knownKey(raw: unknown): string {
    return this.property(raw).key;
  }

  private target(scope: unknown): vscode.ConfigurationTarget {
    if (scope === 'workspace') {
      if (!this.hasWorkspace) throw new Error('Open a folder to use workspace settings.');
      return vscode.ConfigurationTarget.Workspace;
    }
    return vscode.ConfigurationTarget.Global;
  }

  // ---------------------------------------------------------------- rules & skills

  private roots(): { workspace?: string; global: string } {
    return {
      workspace: this.hasWorkspace ? path.join(this.workspaceRoot, '.agents') : undefined,
      global: path.join(os.homedir(), '.zerogravity'),
    };
  }

  private async pushCustomizations(): Promise<void> {
    try {
      const data = await this.daemon.getJson<{
        rules: Array<Record<string, unknown>>;
        skills: Array<Record<string, unknown>>;
      }>('/api/customizations');
      this.post({ type: 'customizations', rules: data.rules, skills: data.skills, roots: this.roots() });
    } catch (err) {
      this.post({
        type: 'customizations',
        rules: [],
        skills: [],
        roots: this.roots(),
        error: `Daemon unavailable: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private scopeDir(scope: unknown, kind: 'rules' | 'skills'): string {
    const roots = this.roots();
    if (scope === 'global') return path.join(roots.global, kind);
    if (!roots.workspace) throw new Error('Open a folder to create workspace rules and skills.');
    return path.join(roots.workspace, kind);
  }

  private async createRule(msg: Record<string, unknown>): Promise<void> {
    const name = String(msg.name ?? '').trim();
    if (!SAFE_NAME.test(name)) throw new Error('Rule name may use letters, digits, ".", "-" and "_" only.');
    const globs = String(msg.globs ?? '').trim();
    if (/[\r\n]/.test(globs)) throw new Error('Globs must be on one line, comma-separated.');
    const description = String(msg.description ?? '').replace(/[\r\n]+/g, ' ').trim();
    const dir = this.scopeDir(msg.scope, 'rules');
    const file = path.join(dir, `${name}.md`);
    if (fs.existsSync(file)) throw new Error(`A rule named "${name}" already exists.`);

    const frontmatter = [
      '---',
      `name: ${name}`,
      description ? `description: ${description}` : undefined,
      globs ? `globs: ${globs}` : undefined,
      `alwaysApply: ${globs ? 'false' : 'true'}`,
      '---',
    ].filter(Boolean);
    const body = globs
      ? `Instructions applied when the conversation involves files matching: ${globs}\n\n- `
      : 'Instructions applied to every conversation.\n\n- ';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${frontmatter.join('\n')}\n\n${body}\n`, 'utf8');
    await this.openInEditor(file);
    await this.pushCustomizations();
    this.post({ type: 'toast', kind: 'info', message: `Created rule ${name}.` });
  }

  private async createSkill(msg: Record<string, unknown>): Promise<void> {
    const name = String(msg.name ?? '').trim();
    if (!SAFE_NAME.test(name)) throw new Error('Skill name may use letters, digits, ".", "-" and "_" only.');
    const description = String(msg.description ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!description) throw new Error('A skill needs a description: agents use it to decide when to load the skill.');
    const dir = path.join(this.scopeDir(msg.scope, 'skills'), name);
    const file = path.join(dir, 'SKILL.md');
    if (fs.existsSync(file)) throw new Error(`A skill named "${name}" already exists.`);

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n## When to use\n\n${description}\n\n## Steps\n\n1. \n`,
      'utf8'
    );
    await this.openInEditor(file);
    await this.pushCustomizations();
    this.post({ type: 'toast', kind: 'info', message: `Created skill ${name}.` });
  }

  /** Only opens files under the workspace `.agents/` or the global `~/.zerogravity/` folder. */
  private async openCustomization(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    const roots = this.roots();
    const allowed = [roots.workspace, roots.global].filter((r): r is string => !!r);
    const inside = allowed.some((root) => {
      const rel = path.relative(root, resolved);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (!inside) throw new Error('That file is not a Zerogravity rule or skill.');
    await this.openInEditor(resolved);
  }

  private async openFolder(scope: 'global' | 'workspace', kind: 'rules' | 'skills'): Promise<void> {
    const dir = this.scopeDir(scope, kind);
    fs.mkdirSync(dir, { recursive: true });
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
  }

  private async openInEditor(file: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  }

  // ---------------------------------------------------------------- data & diagnostics

  private async clearHistory(): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      'Delete all Zerogravity conversation history for this workspace? Token usage records are kept. This cannot be undone.',
      { modal: true },
      'Delete History'
    );
    if (choice !== 'Delete History') return;
    const res = await this.daemon.deleteJson<{ deleted: number }>('/api/sessions');
    await vscode.commands.executeCommand('zerogravity.refreshChat');
    this.post({ type: 'toast', kind: 'info', message: `Deleted ${res.deleted} conversation(s).` });
  }

  private async runDiagnostics(): Promise<Record<string, unknown>> {
    const version = (cmd: string): Promise<string> =>
      new Promise((resolve) => {
        // Fixed command and argument: shell is needed only so Windows finds .cmd shims.
        execFile(cmd, ['--version'], { timeout: 8000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout, stderr) => {
          if (err) resolve('not found');
          else resolve((stdout || stderr).trim().split(/\r?\n/)[0] || 'installed');
        });
      });

    const [healthy, claude, agy] = await Promise.all([this.daemon.isHealthy(), version('claude'), version('agy')]);
    return {
      daemon: healthy ? `running at ${this.daemon.baseUrl}` : 'not running',
      claude,
      agy,
      workspace: this.hasWorkspace ? this.workspaceRoot : '(no folder open)',
      workspaceTrusted: vscode.workspace.isTrusted,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      dataFolder: path.join(this.workspaceRoot, '.zerogravity'),
    };
  }
}
