import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZerogravityDaemonServer } from '../src/index.js';

function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('@zerogravity/daemon HTTP security', () => {
  let tmpDir: string;
  let daemon: ZerogravityDaemonServer;
  let url: string;
  let auth: Record<string, string>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-sec-test-'));
    fs.writeFileSync(path.join(tmpDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    daemon = new ZerogravityDaemonServer({ dbPath: ':memory:', workspaceRoot: tmpDir });
    ({ url } = await daemon.listen(0, '127.0.0.1'));
    auth = { Authorization: `Bearer ${daemon.authToken}` };
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('generates a strong token when none is given and honours an explicit one', async () => {
    expect(daemon.authToken).toMatch(/^[0-9a-f]{64}$/);
    const other = new ZerogravityDaemonServer({ dbPath: ':memory:', workspaceRoot: tmpDir, authToken: 'fixed' });
    expect(other.authToken).toBe('fixed');
    await other.close();
  });

  it('rejects API calls without or with a wrong token', async () => {
    expect((await fetch(`${url}/health`)).status).toBe(401);
    expect((await fetch(`${url}/api/config`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await fetch(`${url}/api/execute`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${url}/health`, { headers: auth })).status).toBe(200);
  });

  it('blocks cross-origin browser requests and sends no CORS headers', async () => {
    const res = await fetch(`${url}/api/config`, { headers: { ...auth, Origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();

    const preflight = await rawRequest(`${url}/api/execute`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();

    const ok = await fetch(`${url}/api/config`, { headers: auth });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects non-loopback Host headers (DNS rebinding)', async () => {
    const res = await rawRequest(`${url}/health`, { headers: { ...auth, Host: 'attacker.example:80' } });
    expect(res.status).toBe(403);
  });

  it('confines cwd and attached files to the workspace', async () => {
    const post = (body: unknown) =>
      fetch(`${url}/api/preview`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 's', userTask: 't', tier: 'tier1-cheap', ...body as object }),
      });

    expect((await post({ cwd: os.tmpdir() })).status).toBe(400);
    expect((await post({ attachedFiles: [{ filePath: '../../etc/passwd' }] })).status).toBe(400);
    expect((await post({ attachedFiles: [{ filePath: path.join(os.homedir(), '.ssh', 'id_rsa') }] })).status).toBe(400);
    expect((await post({ attachedFiles: [{ filePath: 'a.ts' }] })).status).toBe(200);
  });

  it('never lets an HTTP caller choose the binary to spawn', async () => {
    const spy = vi.spyOn(daemon.orchestrator, 'executeTask').mockResolvedValue({
      brief: { tokensSavedByPreFlight: 0 },
      cliResult: { provider: 'claude-cli', model: 'sonnet', text: 'ok', inputTokens: 0, outputTokens: 0 },
    } as never);

    const res = await fetch(`${url}/api/execute`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'exec-1',
        userTask: 'hi',
        tier: 'tier2-frontier',
        binaryOverride: 'C:\\Windows\\System32\\calc.exe',
      }),
    });
    await res.text();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).not.toHaveProperty('binaryOverride');
    expect(spy.mock.calls[0][0].cwd).toBe(path.resolve(tmpDir));
  });

  it('rejects oversized and malformed bodies', async () => {
    const big = await fetch(`${url}/api/preview`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: 'x'.repeat(6 * 1024 * 1024),
    }).catch(() => undefined);
    // Either a clean 413 or the connection being cut is acceptable.
    if (big) expect(big.status).toBe(413);

    const bad = await fetch(`${url}/api/preview`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(bad.status).toBe(400);
  });
});

describe('@zerogravity/daemon permission policy', () => {
  let tmpDir: string;
  let daemon: ZerogravityDaemonServer;
  let url: string;
  let auth: Record<string, string>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-pol-test-'));
    daemon = new ZerogravityDaemonServer({ dbPath: ':memory:', workspaceRoot: tmpDir });
    ({ url } = await daemon.listen(0, '127.0.0.1'));
    auth = { Authorization: `Bearer ${daemon.authToken}`, 'Content-Type': 'application/json' };
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const setPerms = (permissions: unknown) =>
    fetch(`${url}/api/config`, { method: 'POST', headers: auth, body: JSON.stringify({ permissions }) });

  it('validates policy updates', async () => {
    expect((await setPerms({ toolExecutionPolicy: 'yolo' })).status).toBe(400);
    expect((await setPerms({ commandAllowlist: ['ok', 'x) Bash('] })).status).toBe(400);
    expect((await setPerms({ commandAllowlist: 'npm test' })).status).toBe(400);
    expect((await setPerms({ browserDomainAllowlist: ['evil.com/path'] })).status).toBe(400);
    expect((await setPerms({ sneaky: true })).status).toBe(400);

    const ok = await setPerms({ toolExecutionPolicy: 'strict', commandAllowlist: ['git log'] });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.permissions.toolExecutionPolicy).toBe('strict');
    expect(body.permissions.commandAllowlist).toEqual(['git log']);
  });

  it('passes the live policy to every CLI run', async () => {
    await setPerms({ toolExecutionPolicy: 'always-proceed' });
    const provided = (daemon.orchestrator as unknown as { permissionPolicyProvider: () => { toolExecutionPolicy: string } })
      .permissionPolicyProvider();
    expect(provided.toolExecutionPolicy).toBe('always-proceed');
  });
});
