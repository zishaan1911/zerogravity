import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { estimateTokens, shouldIgnorePath } from '@zerogravity/shared';
import type { ProviderRouteConfig, TokenBudgetConfig } from '@zerogravity/shared';
import {
  BudgetExceededError,
  ZerogravityOrchestrator,
  type ExecuteTaskRequest,
  type OrchestratorConfig,
} from './orchestrator.js';
import {
  PermissionEngine,
  validatePolicyPatch,
  type PermissionPolicyConfig,
} from './permissions.js';
import { CheckpointManager } from './checkpoints.js';
import { CustomizationsLoader } from './customizations.js';
import { McpConfigError, McpRegistry, type McpScope, type McpServerEntry } from './mcp-registry.js';
import { testMcpServer } from './mcp-test.js';
import { SubagentManager, type SpawnSubagentOptions } from './subagents.js';
import { SessionStore } from './sessions.js';
import { getProviderCatalog } from './catalog.js';
import { initTreeSitterOutline } from '@zerogravity/lean-mcp';

export interface DaemonServerOptions extends OrchestratorConfig {
  workspaceRoot: string;
  port?: number;
  host?: string;
  uiDir?: string;
  /**
   * Shared secret every API request must present as `Authorization: Bearer <token>`.
   * A random 256-bit token is generated when omitted (read it back from `authToken`).
   */
  authToken?: string;
  /** Overrides ~/.zerogravity (tests). */
  globalRoot?: string;
  /** Overrides where the bundled lean-tools server script is found. */
  leanEntryPath?: string;
}

/** The bundled lean-tools MCP server (its package entry is also its stdio server). */
function resolveLeanEntryPath(): string | undefined {
  try {
    return createRequire(import.meta.url).resolve('@zerogravity/lean-mcp');
  } catch {
    return undefined;
  }
}

/** Env / header values may be secrets: only ${VAR} references are shown back. */
function maskSecrets(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, /^\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}$/.test(v) ? v : '••••••'])
  );
}

function publicMcpEntry(s: McpServerEntry) {
  return { ...s, env: maskSecrets(s.env), headers: maskSecrets(s.headers) };
}

function parseMcpScope(value: unknown): McpScope {
  if (value === 'global' || value === 'workspace') return value;
  throw new HttpError(400, 'scope must be "global" or "workspace".');
}

/** Environment variable the launcher uses to hand the auth token to the daemon process. */
export const DAEMON_TOKEN_ENV = 'ZEROGRAVITY_DAEMON_TOKEN';
/** Line prefix the CLI entrypoint prints on stdout once it is listening. */
export const DAEMON_READY_PREFIX = 'ZEROGRAVITY_DAEMON_READY ';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function tokensMatch(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m?.[1];
}

/** Rejects DNS-rebinding: the Host header must name a loopback address. */
function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith('[')
    ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
    : hostHeader.split(':')[0];
  return ['127.0.0.1', 'localhost', '[::1]'].includes(host.toLowerCase());
}

function validateBudgetConfig(raw: unknown): TokenBudgetConfig {
  const b = (raw ?? {}) as Record<string, unknown>;
  const int = (key: string, min: number, max: number): number => {
    const v = b[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      throw new HttpError(400, `budgetConfig.${key} must be an integer between ${min} and ${max}.`);
    }
    return v;
  };
  return {
    maxTokensPerTask: int('maxTokensPerTask', 1000, 10_000_000),
    maxTokensPerSession: int('maxTokensPerSession', 1000, 100_000_000),
    maxTokensPerDay: int('maxTokensPerDay', 1000, 1_000_000_000),
    warnAtPercent: int('warnAtPercent', 1, 100),
  };
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface WorkspaceFileInfo {
  path: string;
  lines: number;
  estimatedFullTokens: number;
  willOutline: boolean;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      if (tooLarge) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Request body too large.'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function listWorkspaceFiles(rootDir: string, limit = 100): WorkspaceFileInfo[] {
  const out: WorkspaceFileInfo[] = [];

  const walk = (dir: string) => {
    if (out.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (out.length >= limit) return;
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      if (shouldIgnorePath(relPath)) continue;

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > 512 * 1024) continue;
          const content = fs.readFileSync(fullPath, 'utf8');
          const lines = content.split(/\r?\n/).length;
          out.push({
            path: relPath,
            lines,
            estimatedFullTokens: estimateTokens(content),
            willOutline: lines > 150,
          });
        } catch {
          // skip unreadable files
        }
      }
    }
  };

  walk(rootDir);
  return out;
}

export class ZerogravityDaemonServer {
  readonly orchestrator: ZerogravityOrchestrator;
  readonly permissions: PermissionEngine;
  readonly checkpoints: CheckpointManager;
  readonly customizations: CustomizationsLoader;
  readonly mcpRegistry: McpRegistry;
  readonly subagents: SubagentManager;
  readonly sessions: SessionStore;
  readonly workspaceRoot: string;
  readonly authToken: string;
  private readonly uiDir?: string;
  private readonly server: http.Server;

  constructor(options: DaemonServerOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.authToken = options.authToken || crypto.randomBytes(32).toString('hex');
    this.uiDir = options.uiDir ? path.resolve(options.uiDir) : undefined;
    this.orchestrator = new ZerogravityOrchestrator(options);
    this.permissions = new PermissionEngine();
    this.checkpoints = new CheckpointManager(this.workspaceRoot);
    this.customizations = new CustomizationsLoader(this.workspaceRoot, options.globalRoot);
    this.mcpRegistry = new McpRegistry(this.workspaceRoot, {
      globalRoot: options.globalRoot,
      leanEntryPath: options.leanEntryPath ?? resolveLeanEntryPath(),
    });
    this.orchestrator.setCustomizations(this.customizations, this.mcpRegistry);
    const policy = () => this.permissions.getEffectivePolicy();
    this.orchestrator.setPermissionPolicyProvider(policy);
    this.subagents = new SubagentManager(this.workspaceRoot, policy);
    this.sessions = new SessionStore(options.dbPath);

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  /**
   * Untrusted HTTP input → safe task request: the binary to spawn is never
   * caller-controlled, and cwd / attached files must stay inside the workspace.
   */
  private sanitizeTaskRequest(body: ExecuteTaskRequest): ExecuteTaskRequest {
    const { binaryOverride: _ignored, ...rest } = body;
    const cwd = body.cwd ? path.resolve(this.workspaceRoot, body.cwd) : this.workspaceRoot;
    if (!isInside(this.workspaceRoot, cwd)) {
      throw new HttpError(400, 'cwd must be inside the workspace.');
    }
    for (const file of body.attachedFiles ?? []) {
      if (typeof file?.filePath !== 'string' || !isInside(this.workspaceRoot, path.resolve(cwd, file.filePath))) {
        throw new HttpError(400, `Attached file is outside the workspace: ${String(file?.filePath)}`);
      }
    }
    return { ...rest, cwd };
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    // 1. DNS-rebinding guard: only loopback Host headers are accepted.
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host.' });
      return;
    }

    // 2. No cross-origin browser access. Non-browser clients send no Origin;
    //    the daemon's own static UI is same-origin. No CORS headers are ever sent,
    //    so preflights (OPTIONS) fail closed.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${req.headers.host}`) {
      sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
      return;
    }
    if (method === 'OPTIONS') {
      res.writeHead(405);
      res.end();
      return;
    }

    // 3. Every API call (and /health, so callers can tell *their* daemon apart) needs the token.
    const isApi = pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/');
    if (isApi && !tokensMatch(this.authToken, bearerToken(req))) {
      sendJson(res, 401, { error: 'Missing or invalid daemon token.' });
      return;
    }

    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'zerogravity-daemon',
          workspaceRoot: this.workspaceRoot,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace-files') {
        const files = listWorkspaceFiles(this.workspaceRoot);
        sendJson(res, 200, { workspaceRoot: this.workspaceRoot, files });
        return;
      }

      if (method === 'GET' && pathname === '/api/catalog') {
        const catalog = await getProviderCatalog();
        sendJson(res, 200, catalog);
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, {
          routeConfig: this.orchestrator.getRouteConfig(),
          budgetConfig: this.orchestrator.getBudgetConfig(),
          strictLeanTools: this.orchestrator.getStrictLeanTools(),
          leanTools: this.orchestrator.getLeanTools(),
          permissions: this.permissions.getEffectivePolicy(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody<{
          routeConfig?: ProviderRouteConfig;
          budgetConfig?: TokenBudgetConfig;
          permissions?: Partial<PermissionPolicyConfig>;
          strictLeanTools?: boolean;
          leanTools?: boolean;
        }>(req);
        if (body.leanTools !== undefined) {
          if (typeof body.leanTools !== 'boolean') throw new HttpError(400, 'leanTools must be a boolean.');
          this.orchestrator.setLeanTools(body.leanTools);
        }

        if (body.routeConfig) this.orchestrator.setRouteConfig(body.routeConfig);
        if (body.budgetConfig !== undefined) {
          this.orchestrator.setBudgetConfig(validateBudgetConfig(body.budgetConfig));
        }
        if (body.strictLeanTools !== undefined) {
          if (typeof body.strictLeanTools !== 'boolean') throw new HttpError(400, 'strictLeanTools must be a boolean.');
          this.orchestrator.setStrictLeanTools(body.strictLeanTools);
        }
        if (body.permissions !== undefined) {
          let patch: Partial<PermissionPolicyConfig>;
          try {
            patch = validatePolicyPatch(body.permissions);
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : String(err));
          }
          this.permissions.updateGlobal(patch);
        }

        sendJson(res, 200, {
          ok: true,
          routeConfig: this.orchestrator.getRouteConfig(),
          budgetConfig: this.orchestrator.getBudgetConfig(),
          strictLeanTools: this.orchestrator.getStrictLeanTools(),
          leanTools: this.orchestrator.getLeanTools(),
          permissions: this.permissions.getEffectivePolicy(),
        });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/ledger/')) {
        const sessionId = decodeURIComponent(pathname.slice('/api/ledger/'.length));
        sendJson(res, 200, {
          summary: this.orchestrator.ledger.getSessionSummary(sessionId),
          budget: this.orchestrator.ledger.checkBudget(sessionId),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/preview') {
        const body = this.sanitizeTaskRequest(await readJsonBody<ExecuteTaskRequest>(req));
        const preview = await this.orchestrator.previewTask(body);
        sendJson(res, 200, preview);
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        sendJson(res, 200, { sessions: this.sessions.listSessions() });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/sessions/')) {
        const id = decodeURIComponent(pathname.slice('/api/sessions/'.length));
        const session = this.sessions.getSession(id);
        if (!session) {
          sendJson(res, 404, { error: `Session not found: ${id}` });
          return;
        }
        sendJson(res, 200, {
          session,
          messages: this.sessions.getMessages(id),
          ledger: {
            summary: this.orchestrator.ledger.getSessionSummary(id),
            budget: this.orchestrator.ledger.checkBudget(id),
          },
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/sessions') {
        const all = this.sessions.listSessions();
        for (const sess of all) this.sessions.deleteSession(sess.id);
        sendJson(res, 200, { ok: true, deleted: all.length });
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
        const id = decodeURIComponent(pathname.slice('/api/sessions/'.length));
        this.sessions.deleteSession(id);
        sendJson(res, 200, { ok: true, id });
        return;
      }

      if (method === 'POST' && pathname === '/api/execute') {
        const body = this.sanitizeTaskRequest(await readJsonBody<ExecuteTaskRequest>(req));
        const activeRoute = this.orchestrator.getRouteConfig();
        const provider =
          body.providerOverride ??
          (body.tier === 'tier1-cheap' ? activeRoute.tier1.provider : activeRoute.tier2.provider);
        const model =
          body.modelOverride ??
          (body.tier === 'tier1-cheap' ? activeRoute.tier1.model : activeRoute.tier2.model);

        const existingSession = this.sessions.ensureSession(
          body.sessionId,
          body.userTask.trim().slice(0, 64) || 'New Session',
          provider,
          model
        );
        this.sessions.appendMessage({
          sessionId: body.sessionId,
          role: 'user',
          content: body.userTask,
          timestamp: new Date().toISOString(),
          inputTokens: 0,
          outputTokens: 0,
          tokensSaved: 0,
        });

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });

        const sendEvent = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        try {
          const result = await this.orchestrator.executeTask(
            {
              ...body,
              cliSessionId: body.cliSessionId ?? existingSession.cliSessionId,
            },
            (ev) => sendEvent('cli', ev)
          );

          this.sessions.updateSessionMeta(body.sessionId, {
            provider: result.cliResult.provider,
            model: result.cliResult.model,
            cliSessionId: result.cliResult.sessionId,
          });
          this.sessions.appendMessage({
            sessionId: body.sessionId,
            role: 'assistant',
            content: result.cliResult.text || '(no text output)',
            timestamp: new Date().toISOString(),
            inputTokens: result.cliResult.inputTokens,
            outputTokens: result.cliResult.outputTokens,
            tokensSaved: result.brief.tokensSavedByPreFlight,
          });

          sendEvent('done', result);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.sessions.appendMessage({
            sessionId: body.sessionId,
            role: 'error',
            content: errMsg,
            timestamp: new Date().toISOString(),
            inputTokens: 0,
            outputTokens: 0,
            tokensSaved: 0,
          });
          if (err instanceof BudgetExceededError) {
            sendEvent('budget_blocked', { message: err.message, status: err.status });
          } else {
            sendEvent('error', { message: errMsg });
          }
        } finally {
          res.end();
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/quota/agy') {
        const probe = await this.orchestrator.probeAgyQuota();
        sendJson(res, 200, probe);
        return;
      }

      if (method === 'GET' && pathname === '/api/files-changed') {
        const diff = await this.checkpoints.getFilesChanged();
        sendJson(res, 200, diff);
        return;
      }

      if (method === 'GET' && pathname === '/api/customizations') {
        sendJson(res, 200, {
          rules: this.customizations.listAllRules().map((r) => ({
            name: r.name,
            scope: r.scope,
            alwaysApply: r.alwaysApply,
            globs: r.globs,
            estimatedTokens: r.estimatedTokens,
          })),
          skills: this.customizations.listSkillCatalog(),
          mcpServers: this.mcpRegistry.list().servers.map(publicMcpEntry),
        });
        return;
      }

      if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) {
        await this.handleMcp(req, res, method, pathname);
        return;
      }

      if (method === 'GET' && pathname === '/api/subagents') {
        sendJson(res, 200, { subagents: this.subagents.list() });
        return;
      }

      if (method === 'POST' && pathname === '/api/subagents') {
        const { binaryOverride: _ignored, ...body } = await readJsonBody<SpawnSubagentOptions>(req);
        const rec = await this.subagents.spawn({
          ...body,
          routeConfig: this.orchestrator.getRouteConfig(),
        });
        sendJson(res, 201, rec);
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/subagents/') && pathname.endsWith('/cleanup')) {
        const id = decodeURIComponent(
          pathname.slice('/api/subagents/'.length, -'/cleanup'.length)
        );
        await this.subagents.cleanupWorktree(id);
        sendJson(res, 200, { ok: true, id });
        return;
      }

      if (method === 'GET' && pathname === '/api/checkpoints') {
        sendJson(res, 200, { checkpoints: this.checkpoints.listCheckpoints() });
        return;
      }

      if (method === 'POST' && pathname === '/api/checkpoints') {
        const body = await readJsonBody<{ label?: string }>(req);
        const cp = await this.checkpoints.createCheckpoint(body.label || 'Manual checkpoint');
        sendJson(res, 201, cp);
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/checkpoints/') && pathname.endsWith('/restore')) {
        const id = decodeURIComponent(
          pathname.slice('/api/checkpoints/'.length, -'/restore'.length)
        );
        const restored = await this.checkpoints.restoreCheckpoint(id);
        sendJson(res, 200, { ok: true, restored });
        return;
      }

      // Static Workbench UI serving (for standalone preview & VSCodium Webview dev)
      if (method === 'GET' && this.uiDir) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const filePath = path.resolve(this.uiDir, rel);
        if (isInside(this.uiDir, filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, err instanceof HttpError ? err.status : 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** MCP server management. Files are re-read on every call, so hand edits show up. */
  private async handleMcp(req: http.IncomingMessage, res: http.ServerResponse, method: string, pathname: string): Promise<void> {
    const registry = this.mcpRegistry;
    try {
      if (method === 'GET' && pathname === '/api/mcp') {
        const listed = registry.list();
        sendJson(res, 200, {
          servers: listed.servers.map(publicMcpEntry),
          files: listed.files,
          errors: listed.errors,
          leanTools: { available: registry.hasLeanServer, enabled: this.orchestrator.getLeanTools() },
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/mcp/servers') {
        const body = await readJsonBody<{ scope?: unknown; name?: unknown; server?: unknown }>(req);
        const scope = parseMcpScope(body.scope);
        if (typeof body.name !== 'string') throw new HttpError(400, 'name is required.');
        const entry = registry.upsert(scope, body.name, body.server);
        sendJson(res, 201, publicMcpEntry(entry));
        return;
      }

      const m = /^\/api\/mcp\/servers\/([^/]+)(?:\/(enabled|approve|revoke|test))?$/.exec(pathname);
      if (!m) throw new HttpError(404, 'Not found');
      const name = decodeURIComponent(m[1]);
      const action = m[2];

      if (method === 'DELETE' && !action) {
        const scope = parseMcpScope(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('scope'));
        registry.remove(scope, name);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method !== 'POST' || !action) throw new HttpError(405, 'Method not allowed');

      if (action === 'enabled') {
        const body = await readJsonBody<{ scope?: unknown; enabled?: unknown }>(req);
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
        registry.setEnabled(parseMcpScope(body.scope), name, body.enabled);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'approve') {
        registry.approve(name);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'revoke') {
        registry.revoke(name);
        sendJson(res, 200, { ok: true });
        return;
      }
      // test
      const entry = registry.get(name);
      if (!entry) throw new HttpError(404, `No MCP server named "${name}".`);
      if (entry.error) throw new HttpError(400, entry.error);
      if (!entry.approved) throw new HttpError(403, 'Approve this workspace server before testing it.');
      sendJson(res, 200, await testMcpServer(entry, this.workspaceRoot));
    } catch (err) {
      if (err instanceof McpConfigError) throw new HttpError(400, err.message);
      throw err;
    }
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<{ port: number; host: string; url: string }> {
    // Load tree-sitter grammars before serving so outlines are syntax-accurate from the first request.
    await initTreeSitterOutline();
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const addr = this.server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({
          port: actualPort,
          host,
          url: `http://${host}:${actualPort}`,
        });
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.orchestrator.close();
      this.sessions.close();
      this.server.close(() => resolve());
    });
  }
}

// Allow launching daemon directly from CLI: `node packages/daemon/dist/server.js [port]`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number.parseInt(process.argv[2] ?? '47821', 10);
  const workspaceRoot = process.argv[3] ?? process.cwd();
  const uiDir = process.argv[4] ?? path.resolve(workspaceRoot, 'packages', 'workbench-ui');
  const dbPath = path.join(workspaceRoot, '.zerogravity', 'ledger.db');

  // Take the token from the launcher, then drop it from the environment so the
  // agent CLIs (and anything they run) never inherit it.
  const envToken = process.env[DAEMON_TOKEN_ENV];
  delete process.env[DAEMON_TOKEN_ENV];

  const daemon = new ZerogravityDaemonServer({
    dbPath,
    workspaceRoot,
    uiDir,
    authToken: envToken,
  });

  daemon
    .listen(Number.isFinite(port) ? port : 0, '127.0.0.1')
    .then(({ url, port: actualPort }) => {
      console.log(`[zerogravity-daemon] Listening on ${url} (workspace: ${workspaceRoot})`);
      if (!envToken) {
        console.log(`[zerogravity-daemon] No ${DAEMON_TOKEN_ENV} set; generated token: ${daemon.authToken}`);
      }
      // Machine-readable handshake for launchers that pass port 0.
      console.log(`${DAEMON_READY_PREFIX}${JSON.stringify({ port: actualPort })}`);
    })
    .catch((err) => {
      console.error('[zerogravity-daemon] Failed to start:', err);
      process.exit(1);
    });
}
