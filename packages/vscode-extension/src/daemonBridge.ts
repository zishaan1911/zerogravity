import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

export interface PreviewResponse {
  brief: {
    prompt: string;
    estimatedTokens: number;
    tokensSavedByPreFlight: number;
    sections: Array<{ label: string; tokens: number; tokensSaved: number }>;
  };
  budgetStatus: {
    sessionUsed: number;
    sessionLimit: number;
    dayUsed: number;
    dayLimit: number;
    state: 'ok' | 'warning' | 'blocked';
  };
}

export interface LedgerResponse {
  summary: {
    sessionId: string;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    tokensSavedEstimate: number;
    wasteEventsCount: number;
    cacheHitPercent: number;
  };
  budget: {
    sessionUsed: number;
    sessionLimit: number;
    dayUsed: number;
    dayLimit: number;
    state: 'ok' | 'warning' | 'blocked';
  };
}

/** Must match DAEMON_TOKEN_ENV / DAEMON_READY_PREFIX in @zerogravity/daemon (ESM, so not imported here). */
const DAEMON_TOKEN_ENV = 'ZEROGRAVITY_DAEMON_TOKEN';
const DAEMON_READY_PREFIX = 'ZEROGRAVITY_DAEMON_READY ';
const STARTUP_TIMEOUT_MS = 10_000;

export class DaemonBridge {
  private proc: ChildProcess | undefined;
  private port = 0;
  /** Fresh 256-bit secret per extension activation; only this window's daemon knows it. */
  private readonly token = crypto.randomBytes(32).toString('hex');

  constructor(private readonly log: (line: string) => void = () => undefined) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  async ensureStarted(extensionPath: string, workspaceRoot: string): Promise<void> {
    if (this.port && (await this.isHealthy())) return;

    // Locate daemon entrypoint (baked-in extension, monorepo sibling, or Documents\zerogravity)
    const candidates = [
      path.resolve(extensionPath, 'daemon-runtime', 'packages', 'daemon', 'dist', 'server.js'),
      path.resolve(extensionPath, '..', 'daemon', 'dist', 'server.js'),
      path.resolve(extensionPath, 'daemon', 'dist', 'server.js'),
      path.resolve(process.env.USERPROFILE ?? '', 'Documents', 'zerogravity', 'packages', 'daemon', 'dist', 'server.js'),
    ];
    const entry = candidates.find((p) => fs.existsSync(p));
    if (!entry) {
      vscode.window.showWarningMessage(
        'Zerogravity daemon build not found. Run `npm run typecheck` in the Zerogravity repo.'
      );
      return;
    }

    // Port 0: the daemon picks a free port and reports it, so several windows never collide.
    // The token goes through the environment (not argv, which other processes can list).
    const proc = spawn(process.execPath, [entry, '0', workspaceRoot], {
      cwd: workspaceRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [DAEMON_TOKEN_ENV]: this.token },
    });
    this.proc = proc;

    const port = await new Promise<number | undefined>((resolve) => {
      let buf = '';
      const timer = setTimeout(() => resolve(undefined), STARTUP_TIMEOUT_MS);
      proc.stdout?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.startsWith(DAEMON_READY_PREFIX)) {
            clearTimeout(timer);
            try {
              resolve((JSON.parse(line.slice(DAEMON_READY_PREFIX.length)) as { port: number }).port);
            } catch {
              resolve(undefined);
            }
          } else if (line) {
            this.log(line);
          }
        }
      });
      proc.stderr?.setEncoding('utf8');
      proc.stderr?.on('data', (chunk: string) => this.log(chunk.trimEnd()));
      proc.once('exit', (code) => {
        clearTimeout(timer);
        this.log(`[zerogravity-daemon] exited with code ${code}`);
        resolve(undefined);
      });
    });

    if (!port) {
      vscode.window.showWarningMessage('Zerogravity daemon failed to start. See the "Zerogravity" output channel.');
      return;
    }
    this.port = port;
  }

  async isHealthy(): Promise<boolean> {
    if (!this.port) return false;
    try {
      const res = await fetch(`${this.baseUrl}/health`, { headers: this.authHeaders() });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Turns a failed response into a readable error; 401 means this window's daemon was replaced or restarted. */
  private async failure(res: Response, what: string): Promise<Error> {
    if (res.status === 401) {
      this.port = 0; // forces ensureStarted() to launch a fresh daemon that knows our token
      return new Error('The Zerogravity daemon rejected this window\'s token. Run "Developer: Reload Window" to restart it.');
    }
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* no JSON body */
    }
    return new Error(`${what} failed (${res.status})${detail ? ': ' + detail : ''}`);
  }

  async getJson<T>(apiPath: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${apiPath}`, { headers: this.authHeaders() });
    if (!res.ok) throw await this.failure(res, `Daemon ${apiPath}`);
    return (await res.json()) as T;
  }

  async postJson<T>(apiPath: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${apiPath}`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await this.failure(res, `Daemon ${apiPath}`);
    return (await res.json()) as T;
  }

  async deleteJson<T>(apiPath: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${apiPath}`, { method: 'DELETE', headers: this.authHeaders() });
    if (!res.ok) throw await this.failure(res, `Daemon DELETE ${apiPath}`);
    return (await res.json()) as T;
  }

  async streamExecute(
    payload: Record<string, unknown>,
    onEvent: (event: string, data: Record<string, unknown>) => void
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/execute`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.body) {
      throw await this.failure(res, "Request");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split('\n\n');
      buf = frames.pop() ?? '';

      for (const frame of frames) {
        const evLine = frame.split('\n').find((l) => l.startsWith('event: '));
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!evLine || !dataLine) continue;
        onEvent(evLine.slice(7).trim(), JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
      }
    }
  }

  dispose(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
  }
}
