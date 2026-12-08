import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  type PermissionPolicyConfig,
} from './permissions.js';
import { CheckpointManager } from './checkpoints.js';
import { CustomizationsLoader } from './customizations.js';
import { LazyMcpRegistry } from './mcp-registry.js';
import { SubagentManager, type SpawnSubagentOptions } from './subagents.js';
import { SessionStore } from './sessions.js';
import { getProviderCatalog } from './catalog.js';

export interface DaemonServerOptions extends OrchestratorConfig {
  workspaceRoot: string;
  port?: number;
  host?: string;
  uiDir?: string;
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
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
  readonly mcpRegistry: LazyMcpRegistry;
  readonly subagents: SubagentManager;
  readonly sessions: SessionStore;
  readonly workspaceRoot: string;
  private readonly uiDir?: string;
  private readonly server: http.Server;

  constructor(options: DaemonServerOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.uiDir = options.uiDir ? path.resolve(options.uiDir) : undefined;
    this.orchestrator = new ZerogravityOrchestrator(options);
    this.permissions = new PermissionEngine();
    this.checkpoints = new CheckpointManager(this.workspaceRoot);
    this.customizations = new CustomizationsLoader(this.workspaceRoot);
    this.mcpRegistry = new LazyMcpRegistry();
    this.subagents = new SubagentManager(this.workspaceRoot);
    this.sessions = new SessionStore(options.dbPath);

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      res.end();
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
          permissions: this.permissions.getEffectivePolicy(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody<{
          routeConfig?: ProviderRouteConfig;
          budgetConfig?: TokenBudgetConfig;
          permissions?: Partial<PermissionPolicyConfig>;
        }>(req);

        if (body.routeConfig) this.orchestrator.setRouteConfig(body.routeConfig);
        if (body.budgetConfig) this.orchestrator.setBudgetConfig(body.budgetConfig);
        if (body.permissions) this.permissions.updateGlobal(body.permissions);

        sendJson(res, 200, {
          ok: true,
          routeConfig: this.orchestrator.getRouteConfig(),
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
        const body = await readJsonBody<ExecuteTaskRequest>(req);
        const preview = await this.orchestrator.previewTask({
          ...body,
          cwd: body.cwd || this.workspaceRoot,
        });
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

      if (method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
        const id = decodeURIComponent(pathname.slice('/api/sessions/'.length));
        this.sessions.deleteSession(id);
        sendJson(res, 200, { ok: true, id });
        return;
      }

      if (method === 'POST' && pathname === '/api/execute') {
        const body = await readJsonBody<ExecuteTaskRequest>(req);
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
          'Access-Control-Allow-Origin': '*',
        });

        const sendEvent = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        try {
          const result = await this.orchestrator.executeTask(
            {
              ...body,
              cliSessionId: body.cliSessionId ?? existingSession.cliSessionId,
              cwd: body.cwd || this.workspaceRoot,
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
          mcpServers: this.mcpRegistry.list(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/subagents') {
        sendJson(res, 200, { subagents: this.subagents.list() });
        return;
      }

      if (method === 'POST' && pathname === '/api/subagents') {
        const body = await readJsonBody<SpawnSubagentOptions>(req);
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
        if (filePath.startsWith(this.uiDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  listen(port = 0, host = '127.0.0.1'): Promise<{ port: number; host: string; url: string }> {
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
// realpath: installs symlink this entrypoint, but import.meta.url is already resolved.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])
) {
  const port = Number.parseInt(process.argv[2] ?? '47821', 10);
  const workspaceRoot = process.argv[3] ?? process.cwd();
  const uiDir = process.argv[4] ?? path.resolve(workspaceRoot, 'packages', 'workbench-ui');
  const dbPath = path.join(workspaceRoot, '.zerogravity', 'ledger.db');

  const daemon = new ZerogravityDaemonServer({
    dbPath,
    workspaceRoot,
    uiDir,
  });

  daemon
    .listen(port, '127.0.0.1')
    .then(({ url }) => {
      console.log(`[zerogravity-daemon] Listening on ${url} (workspace: ${workspaceRoot})`);
    })
    .catch((err) => {
      console.error('[zerogravity-daemon] Failed to start:', err);
      process.exit(1);
    });
}
