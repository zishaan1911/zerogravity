import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * MCP servers the user adds, in the same `{ "mcpServers": { ... } }` shape Claude Code,
 * Cursor and others use, so configs can be pasted between tools.
 *
 *   ~/.zerogravity/mcp.json        global: trusted (it's the user's own home folder)
 *   <workspace>/.agents/mcp.json   workspace: needs approval first, because a cloned repo
 *                                  could otherwise make the agent launch any command.
 *
 * Approvals live in ~/.zerogravity/mcp-approvals.json, keyed by workspace and a hash of
 * the server's definition, so editing a workspace server cancels its approval.
 */

export type McpScope = 'global' | 'workspace';
export type McpTransport = 'stdio' | 'http' | 'sse';

export interface McpServerDefinition {
  type?: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  disabled?: boolean;
  /** Only these tools may be called without asking; omitted = every tool of the server. */
  allowedTools?: string[];
}

export interface McpServerEntry {
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers: Record<string, string>;
  description: string;
  enabled: boolean;
  allowedTools?: string[];
  /** Workspace servers only run once approved; global servers always count as approved. */
  approved: boolean;
  /** Set when a global server with the same name is hidden by this workspace server. */
  overridesGlobal?: boolean;
  filePath: string;
  error?: string;
}

/** Name reserved for the bundled lean-tools server. */
export const LEAN_SERVER_NAME = 'zerogravity-lean';
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_KEY_RE = /^[A-Za-z0-9-]{1,128}$/;
const TOOL_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class McpConfigError extends Error {}

function isStringRecord(v: unknown): v is Record<string, string> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

/** Validates one server definition (from a file or the API). Throws McpConfigError. */
export function validateServerDefinition(name: string, raw: unknown): McpServerDefinition {
  if (!NAME_RE.test(name)) {
    throw new McpConfigError('Server names may only use letters, digits, "-" and "_" (max 64).');
  }
  if (name === LEAN_SERVER_NAME) throw new McpConfigError(`"${LEAN_SERVER_NAME}" is reserved for the bundled lean tools.`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new McpConfigError('A server must be a JSON object.');
  const d = raw as Record<string, unknown>;
  const out: McpServerDefinition = {};

  const type = d.type ?? (d.url ? 'http' : 'stdio');
  if (type !== 'stdio' && type !== 'http' && type !== 'sse') throw new McpConfigError('type must be "stdio", "http" or "sse".');
  out.type = type;

  if (type === 'stdio') {
    if (typeof d.command !== 'string' || !d.command.trim() || /[\r\n\0]/.test(d.command)) {
      throw new McpConfigError('A stdio server needs a "command".');
    }
    out.command = d.command.trim();
    if (d.args !== undefined) {
      if (!Array.isArray(d.args) || !d.args.every((a) => typeof a === 'string' && !/[\r\n\0]/.test(a))) {
        throw new McpConfigError('"args" must be a list of strings.');
      }
      out.args = d.args as string[];
    }
    if (d.env !== undefined) {
      if (!isStringRecord(d.env) || !Object.keys(d.env).every((k) => ENV_KEY_RE.test(k))) {
        throw new McpConfigError('"env" must map variable names to strings.');
      }
      out.env = d.env;
    }
  } else {
    if (typeof d.url !== 'string') throw new McpConfigError(`An ${type} server needs a "url".`);
    let u: URL;
    try {
      u = new URL(d.url);
    } catch {
      throw new McpConfigError('"url" is not a valid URL.');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new McpConfigError('"url" must be http(s).');
    out.url = d.url;
    if (d.headers !== undefined) {
      if (!isStringRecord(d.headers) || !Object.keys(d.headers).every((k) => HEADER_KEY_RE.test(k))) {
        throw new McpConfigError('"headers" must map header names to strings.');
      }
      out.headers = d.headers;
    }
  }

  if (d.description !== undefined) {
    if (typeof d.description !== 'string') throw new McpConfigError('"description" must be a string.');
    out.description = d.description.slice(0, 300);
  }
  if (d.disabled !== undefined) {
    if (typeof d.disabled !== 'boolean') throw new McpConfigError('"disabled" must be true or false.');
    out.disabled = d.disabled;
  } else if (d.enabled === false) {
    out.disabled = true; // accept the { "enabled": false } spelling too
  }
  if (d.allowedTools !== undefined) {
    if (!Array.isArray(d.allowedTools) || !d.allowedTools.every((t) => typeof t === 'string' && TOOL_RE.test(t))) {
      throw new McpConfigError('"allowedTools" must be a list of tool names.');
    }
    out.allowedTools = d.allowedTools as string[];
  }
  return out;
}

/** Hash of everything that decides what runs: approval is tied to this. */
function fingerprint(def: McpServerDefinition): string {
  const material = JSON.stringify([
    def.type ?? 'stdio',
    def.command ?? null,
    def.args ?? [],
    Object.entries(def.env ?? {}).sort(),
    def.url ?? null,
    Object.entries(def.headers ?? {}).sort(),
  ]);
  return crypto.createHash('sha256').update(material).digest('hex');
}

interface ConfigFile {
  data: Record<string, unknown>;
  servers: Record<string, unknown>;
}

function readConfigFile(filePath: string): ConfigFile | null {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, 'utf8');
  let data: unknown;
  try {
    data = text.trim() ? JSON.parse(text) : {};
  } catch (err) {
    throw new McpConfigError(`${filePath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new McpConfigError(`${filePath} must contain a JSON object.`);
  }
  const obj = data as Record<string, unknown>;
  const servers = obj.mcpServers ?? {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new McpConfigError(`"mcpServers" in ${filePath} must be an object.`);
  }
  return { data: obj, servers: servers as Record<string, unknown> };
}

function writeJsonAtomic(filePath: string, value: unknown, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
}

export interface McpRunConfig {
  path: string;
  leanServerName?: string;
  allowedTools: string[];
}

export interface McpRegistryOptions {
  globalRoot?: string;
  /** Absolute path to the bundled lean-tools server script. */
  leanEntryPath?: string;
}

export interface McpListResult {
  servers: McpServerEntry[];
  files: { global: string; workspace: string };
  errors: string[];
}

export class McpRegistry {
  readonly globalRoot: string;
  readonly globalFile: string;
  readonly workspaceFile: string;
  private readonly approvalsFile: string;
  private readonly leanEntryPath?: string;

  constructor(
    readonly workspaceRoot: string,
    options: McpRegistryOptions = {}
  ) {
    this.globalRoot = options.globalRoot ?? path.join(os.homedir(), '.zerogravity');
    this.globalFile = path.join(this.globalRoot, 'mcp.json');
    this.workspaceFile = path.join(workspaceRoot, '.agents', 'mcp.json');
    this.approvalsFile = path.join(this.globalRoot, 'mcp-approvals.json');
    this.leanEntryPath = options.leanEntryPath && fs.existsSync(options.leanEntryPath) ? options.leanEntryPath : undefined;
  }

  get hasLeanServer(): boolean {
    return !!this.leanEntryPath;
  }

  fileFor(scope: McpScope): string {
    return scope === 'global' ? this.globalFile : this.workspaceFile;
  }

  // ---------------------------------------------------------------- reading

  /** Reads both files fresh, so edits made by hand apply to the next run. */
  list(): McpListResult {
    const errors: string[] = [];
    const approvals = this.readApprovals();
    const load = (scope: McpScope): McpServerEntry[] => {
      const filePath = this.fileFor(scope);
      let file: ConfigFile | null;
      try {
        file = readConfigFile(filePath);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        return [];
      }
      if (!file) return [];
      return Object.entries(file.servers).map(([name, raw]) => {
        try {
          const def = validateServerDefinition(name, raw);
          return this.toEntry(name, scope, def, filePath, approvals);
        } catch (err) {
          return {
            name,
            scope,
            transport: 'stdio' as const,
            args: [],
            env: {},
            headers: {},
            description: '',
            enabled: false,
            approved: false,
            filePath,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    };
    const global = load('global');
    const workspace = load('workspace');
    const workspaceNames = new Set(workspace.map((s) => s.name));
    for (const w of workspace) w.overridesGlobal = global.some((g) => g.name === w.name);
    const servers = [...global.filter((g) => !workspaceNames.has(g.name)), ...workspace];
    return { servers, files: { global: this.globalFile, workspace: this.workspaceFile }, errors };
  }

  private toEntry(
    name: string,
    scope: McpScope,
    def: McpServerDefinition,
    filePath: string,
    approvals: Record<string, Record<string, string>>
  ): McpServerEntry {
    const approved =
      scope === 'global' || approvals[this.workspaceRoot]?.[name] === fingerprint(def);
    return {
      name,
      scope,
      transport: def.type ?? 'stdio',
      command: def.command,
      args: def.args ?? [],
      env: def.env ?? {},
      url: def.url,
      headers: def.headers ?? {},
      description: def.description ?? '',
      enabled: !def.disabled,
      allowedTools: def.allowedTools,
      approved,
      filePath,
    };
  }

  /** Servers that may actually launch. */
  active(): McpServerEntry[] {
    return this.list().servers.filter((s) => !s.error && s.enabled && s.approved);
  }

  get(name: string): McpServerEntry | undefined {
    return this.list().servers.find((s) => s.name === name);
  }

  formatLazyCatalog(): string {
    const servers = this.active();
    if (servers.length === 0) return '';
    const lines = servers.map((s) => `- ${s.name} (${s.transport})${s.description ? `: ${s.description}` : ''}`);
    return `[MCP SERVERS — tools available as mcp__<server>__<tool>]\n${lines.join('\n')}`;
  }

  // ---------------------------------------------------------------- writing

  private updateFile(scope: McpScope, change: (servers: Record<string, unknown>) => void): void {
    const filePath = this.fileFor(scope);
    // Refuses to touch a file it can't parse, rather than overwrite the user's edits.
    const file = readConfigFile(filePath) ?? { data: {}, servers: {} };
    const servers = { ...file.servers };
    change(servers);
    writeJsonAtomic(filePath, { ...file.data, mcpServers: servers });
  }

  /** Adds or replaces a server. Servers the user adds through the UI count as approved. */
  upsert(scope: McpScope, name: string, raw: unknown): McpServerEntry {
    const def = validateServerDefinition(name, raw);
    this.updateFile(scope, (servers) => {
      servers[name] = def;
    });
    if (scope === 'workspace') this.setApproval(name, fingerprint(def));
    return this.get(name)!;
  }

  setEnabled(scope: McpScope, name: string, enabled: boolean): void {
    this.updateFile(scope, (servers) => {
      const cur = servers[name];
      if (!cur || typeof cur !== 'object') throw new McpConfigError(`No ${scope} server named "${name}".`);
      const next = { ...(cur as Record<string, unknown>) };
      delete next.enabled;
      if (enabled) delete next.disabled;
      else next.disabled = true;
      servers[name] = next;
    });
  }

  remove(scope: McpScope, name: string): void {
    this.updateFile(scope, (servers) => {
      if (!(name in servers)) throw new McpConfigError(`No ${scope} server named "${name}".`);
      delete servers[name];
    });
    if (scope === 'workspace') this.setApproval(name, undefined);
  }

  /** Approves the workspace server exactly as it is defined right now. */
  approve(name: string): void {
    const file = readConfigFile(this.workspaceFile);
    const raw = file?.servers[name];
    if (raw === undefined) throw new McpConfigError(`No workspace server named "${name}".`);
    this.setApproval(name, fingerprint(validateServerDefinition(name, raw)));
  }

  revoke(name: string): void {
    this.setApproval(name, undefined);
  }

  private readApprovals(): Record<string, Record<string, string>> {
    try {
      const data = JSON.parse(fs.readFileSync(this.approvalsFile, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  private setApproval(name: string, hash: string | undefined): void {
    const all = this.readApprovals();
    const mine = { ...(all[this.workspaceRoot] ?? {}) };
    if (hash) mine[name] = hash;
    else delete mine[name];
    all[this.workspaceRoot] = mine;
    writeJsonAtomic(this.approvalsFile, all, 0o600);
  }

  // ---------------------------------------------------------------- per-run config

  /**
   * Writes the config handed to `claude --mcp-config`: the lean tools (when wanted) plus
   * every active server. The file can hold secrets from "env"/"headers", so it is
   * written owner-only inside ~/.zerogravity. Returns undefined when there's nothing to load.
   */
  writeRunConfig(options: { includeLean: boolean; allowOutsideWorkspace: boolean }): McpRunConfig | undefined {
    const mcpServers: Record<string, unknown> = {};
    const allowedTools: string[] = [];
    let leanServerName: string | undefined;

    if (options.includeLean && this.leanEntryPath) {
      leanServerName = LEAN_SERVER_NAME;
      mcpServers[LEAN_SERVER_NAME] = {
        type: 'stdio',
        command: process.execPath,
        args: [this.leanEntryPath],
        env: {
          // The daemon may run on Electron's binary inside the editor.
          ELECTRON_RUN_AS_NODE: '1',
          ZEROGRAVITY_LEAN_ROOT: this.workspaceRoot,
          ...(options.allowOutsideWorkspace ? { ZEROGRAVITY_LEAN_ALLOW_OUTSIDE: '1' } : {}),
        },
      };
    }

    for (const s of this.active()) {
      mcpServers[s.name] =
        s.transport === 'stdio'
          ? { type: 'stdio', command: s.command, args: s.args, env: s.env }
          : { type: s.transport, url: s.url, headers: s.headers };
      if (s.allowedTools) allowedTools.push(...s.allowedTools.map((t) => `mcp__${s.name}__${t}`));
      else allowedTools.push(`mcp__${s.name}`);
    }

    if (Object.keys(mcpServers).length === 0) return undefined;
    const id = crypto.createHash('sha256').update(this.workspaceRoot).digest('hex').slice(0, 12);
    const outPath = path.join(this.globalRoot, 'mcp', `run-${id}.json`);
    writeJsonAtomic(outPath, { mcpServers }, 0o600);
    return { path: outPath, leanServerName, allowedTools };
  }
}

/** Expands ${VAR} and ${VAR:-default} the way Claude Code does in MCP configs. */
export function expandEnvVars(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, key: string, fallback?: string) => {
    const v = env[key];
    return v !== undefined && v !== '' ? v : fallback ?? '';
  });
}
