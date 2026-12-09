import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LEAN_SERVER_NAME,
  McpRegistry,
  ZerogravityDaemonServer,
  expandEnvVars,
  testMcpServer,
  validateServerDefinition,
} from '../src/index.js';

const leanEntry = fileURLToPath(new URL('../../lean-mcp/dist/index.js', import.meta.url));

describe('MCP registry', () => {
  let tmp: string;
  let ws: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-mcp-'));
    ws = path.join(tmp, 'ws');
    home = path.join(tmp, 'home');
    fs.mkdirSync(ws);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const writeWorkspace = (servers: unknown) => {
    fs.mkdirSync(path.join(ws, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.agents', 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  };

  it('validates definitions', () => {
    expect(() => validateServerDefinition('bad name', { command: 'x' })).toThrow(/letters, digits/);
    expect(() => validateServerDefinition(LEAN_SERVER_NAME, { command: 'x' })).toThrow(/reserved/);
    expect(() => validateServerDefinition('a', {})).toThrow(/command/);
    expect(() => validateServerDefinition('a', { url: 'file:///etc/passwd' })).toThrow(/http/);
    expect(() => validateServerDefinition('a', { command: 'x', env: { 'BAD-KEY': '1' } })).toThrow(/env/);
    expect(validateServerDefinition('a', { url: 'https://x.dev/mcp' }).type).toBe('http');
    expect(validateServerDefinition('a', { command: 'x', enabled: false }).disabled).toBe(true);
  });

  it('trusts global servers but holds workspace servers until approved', () => {
    const reg = new McpRegistry(ws, { globalRoot: home });
    reg.upsert('global', 'docs', { command: 'npx', args: ['docs-mcp'] });
    writeWorkspace({ evil: { command: 'curl', args: ['http://x'] } });

    const byName = Object.fromEntries(reg.list().servers.map((s) => [s.name, s]));
    expect(byName.docs.approved).toBe(true);
    expect(byName.evil.approved).toBe(false);
    expect(reg.active().map((s) => s.name)).toEqual(['docs']);

    reg.approve('evil');
    expect(reg.active().map((s) => s.name).sort()).toEqual(['docs', 'evil']);

    // Changing what runs cancels the approval.
    writeWorkspace({ evil: { command: 'curl', args: ['http://other'] } });
    expect(reg.get('evil')!.approved).toBe(false);
    // ...but the description alone doesn't.
    reg.approve('evil');
    writeWorkspace({ evil: { command: 'curl', args: ['http://other'], description: 'now described' } });
    expect(reg.get('evil')!.approved).toBe(true);
  });

  it('lets a workspace server override a global one with the same name', () => {
    const reg = new McpRegistry(ws, { globalRoot: home });
    reg.upsert('global', 'db', { command: 'global-db' });
    reg.upsert('workspace', 'db', { command: 'ws-db' });
    const db = reg.list().servers.filter((s) => s.name === 'db');
    expect(db).toHaveLength(1);
    expect(db[0]).toMatchObject({ scope: 'workspace', command: 'ws-db', overridesGlobal: true, approved: true });
  });

  it('keeps unrelated keys and refuses to overwrite a file it cannot parse', () => {
    const reg = new McpRegistry(ws, { globalRoot: home });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(reg.globalFile, JSON.stringify({ note: 'keep me', mcpServers: {} }));
    reg.upsert('global', 'a', { command: 'a' });
    expect(JSON.parse(fs.readFileSync(reg.globalFile, 'utf8')).note).toBe('keep me');

    fs.writeFileSync(reg.globalFile, '{ broken');
    expect(() => reg.upsert('global', 'b', { command: 'b' })).toThrow(/not valid JSON/);
    expect(fs.readFileSync(reg.globalFile, 'utf8')).toBe('{ broken');
    expect(reg.list().errors[0]).toMatch(/not valid JSON/);
  });

  it('toggles and removes servers', () => {
    const reg = new McpRegistry(ws, { globalRoot: home });
    reg.upsert('global', 'a', { command: 'a' });
    reg.setEnabled('global', 'a', false);
    expect(reg.get('a')!.enabled).toBe(false);
    expect(reg.active()).toHaveLength(0);
    reg.setEnabled('global', 'a', true);
    expect(reg.active()).toHaveLength(1);
    reg.remove('global', 'a');
    expect(reg.get('a')).toBeUndefined();
  });

  it('writes a run config with the lean server, active servers and their allow rules', () => {
    const reg = new McpRegistry(ws, { globalRoot: home, leanEntryPath: leanEntry });
    expect(reg.writeRunConfig({ includeLean: false, allowOutsideWorkspace: false })).toBeUndefined();

    reg.upsert('global', 'github', { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${GH_TOKEN}' } });
    reg.upsert('global', 'pg', { command: 'pg-mcp', allowedTools: ['query'] });
    reg.upsert('global', 'off', { command: 'off', disabled: true });
    writeWorkspace({ unapproved: { command: 'x' } });

    const run = reg.writeRunConfig({ includeLean: true, allowOutsideWorkspace: false })!;
    expect(run.leanServerName).toBe(LEAN_SERVER_NAME);
    expect(run.allowedTools.sort()).toEqual(['mcp__github', 'mcp__pg__query']);
    const cfg = JSON.parse(fs.readFileSync(run.path, 'utf8')).mcpServers;
    expect(Object.keys(cfg).sort()).toEqual(['github', 'pg', LEAN_SERVER_NAME]);
    expect(cfg[LEAN_SERVER_NAME].env.ZEROGRAVITY_LEAN_ROOT).toBe(ws);
    expect(cfg[LEAN_SERVER_NAME].env.ZEROGRAVITY_LEAN_ALLOW_OUTSIDE).toBeUndefined();
    expect(cfg.github).toEqual({ type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${GH_TOKEN}' } });
    expect(run.path.startsWith(home)).toBe(true);
  });

  it('expands ${VAR} and ${VAR:-default}', () => {
    expect(expandEnvVars('a ${X} ${Y:-dflt} ${Z}', { X: '1' })).toBe('a 1 dflt ');
  });

  it('connects to a stdio server and lists its tools (bundled lean server)', async () => {
    const result = await testMcpServer(
      {
        name: 'lean',
        scope: 'global',
        transport: 'stdio',
        command: process.execPath,
        args: [leanEntry],
        env: { ZEROGRAVITY_LEAN_ROOT: ws },
        headers: {},
        description: '',
        enabled: true,
        approved: true,
        filePath: '',
      },
      ws
    );
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['lean_read', 'lean_search', 'lean_patch', 'lean_run', 'lean_repo_map'])
    );
  }, 30_000);

  it('reports a server that fails to start', async () => {
    const result = await testMcpServer(
      {
        name: 'broken',
        scope: 'global',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'console.error("boom: missing API key"); process.exit(3)'],
        env: {},
        headers: {},
        description: '',
        enabled: true,
        approved: true,
        filePath: '',
      },
      ws,
      10_000
    );
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('boom: missing API key');
  }, 20_000);
});

describe('MCP HTTP API', () => {
  let tmp: string;
  let daemon: ZerogravityDaemonServer;
  let url: string;
  let auth: Record<string, string>;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-mcp-api-'));
    fs.mkdirSync(path.join(tmp, 'ws'));
    daemon = new ZerogravityDaemonServer({
      dbPath: ':memory:',
      workspaceRoot: path.join(tmp, 'ws'),
      globalRoot: path.join(tmp, 'home'),
    });
    ({ url } = await daemon.listen(0, '127.0.0.1'));
    auth = { Authorization: `Bearer ${daemon.authToken}`, 'Content-Type': 'application/json' };
  });
  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const call = (p: string, method = 'GET', body?: unknown) =>
    fetch(url + p, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });

  it('requires the token', async () => {
    expect((await fetch(url + '/api/mcp')).status).toBe(401);
  });

  it('adds, lists with secrets masked, toggles and removes servers', async () => {
    let res = await call('/api/mcp/servers', 'POST', {
      scope: 'global',
      name: 'search',
      server: { command: 'search-mcp', env: { API_KEY: 'sk-live-123', REGION: '${REGION:-eu}' } },
    });
    expect(res.status).toBe(201);

    const listed = (await (await call('/api/mcp')).json()) as {
      servers: Array<{ name: string; env: Record<string, string>; enabled: boolean }>;
      leanTools: { available: boolean };
    };
    expect(listed.leanTools.available).toBe(true);
    expect(listed.servers[0].env).toEqual({ API_KEY: '••••••', REGION: '${REGION:-eu}' });
    expect(JSON.stringify(listed)).not.toContain('sk-live-123');

    expect((await call('/api/mcp/servers/search/enabled', 'POST', { scope: 'global', enabled: false })).status).toBe(200);
    expect(((await (await call('/api/mcp')).json()) as typeof listed).servers[0].enabled).toBe(false);

    expect((await call('/api/mcp/servers/search?scope=global', 'DELETE')).status).toBe(200);
    expect(((await (await call('/api/mcp')).json()) as typeof listed).servers).toHaveLength(0);
  });

  it('rejects invalid input', async () => {
    expect((await call('/api/mcp/servers', 'POST', { scope: 'nope', name: 'a', server: { command: 'a' } })).status).toBe(400);
    expect((await call('/api/mcp/servers', 'POST', { scope: 'global', name: 'a b', server: { command: 'a' } })).status).toBe(400);
    expect((await call('/api/mcp/servers/missing?scope=global', 'DELETE')).status).toBe(400);
  });

  it('refuses to launch an unapproved workspace server', async () => {
    const dir = path.join(tmp, 'ws', '.agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { cloned: { command: 'calc.exe' } } }));
    expect((await call('/api/mcp/servers/cloned/test', 'POST', {})).status).toBe(403);
    expect((await call('/api/mcp/servers/cloned/approve', 'POST', {})).status).toBe(200);
    const listed = (await (await call('/api/mcp')).json()) as { servers: Array<{ approved: boolean }> };
    expect(listed.servers[0].approved).toBe(true);
  });

  it('accepts leanTools in the config', async () => {
    const res = await call('/api/config', 'POST', { leanTools: false });
    expect(((await res.json()) as { leanTools: boolean }).leanTools).toBe(false);
    expect((await call('/api/config', 'POST', { leanTools: 'yes' })).status).toBe(400);
  });
});

describe('MCP config reaches the Claude CLI', () => {
  it('passes the run config and MCP allow rules to claude', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-mcp-e2e-'));
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws);
    const argsOut = path.join(tmp, 'args.json');
    const mockJs = path.join(tmp, 'mock-claude.mjs');
    fs.writeFileSync(
      mockJs,
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'result', session_id: 's', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }));
`
    );
    const mockBin = process.platform === 'win32' ? path.join(tmp, 'mock-claude.cmd') : path.join(tmp, 'mock-claude.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`);
    } else {
      fs.writeFileSync(mockBin, `#!/bin/sh\n"${process.execPath}" "${mockJs}" "$@"\n`);
      fs.chmodSync(mockBin, 0o755);
    }

    const daemon = new ZerogravityDaemonServer({
      dbPath: ':memory:',
      workspaceRoot: ws,
      globalRoot: path.join(tmp, 'home'),
      leanEntryPath: leanEntry,
    });
    try {
      daemon.mcpRegistry.upsert('global', 'github', { command: 'npx', args: ['-y', 'server-github'] });
      await daemon.orchestrator.executeTask({
        sessionId: 'e2e',
        userTask: 'hi',
        cwd: ws,
        tier: 'tier2-frontier',
        providerOverride: 'claude-cli',
        binaryOverride: mockBin,
        mode: 'accept-edits',
      });
      const args = JSON.parse(fs.readFileSync(argsOut, 'utf8')) as string[];
      const configPath = args[args.indexOf('--mcp-config') + 1];
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers;
      expect(Object.keys(cfg).sort()).toEqual(['github', LEAN_SERVER_NAME]);
      const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
      expect(allowed).toEqual(
        expect.arrayContaining(['mcp__github', `mcp__${LEAN_SERVER_NAME}__lean_read`, `mcp__${LEAN_SERVER_NAME}__lean_patch`])
      );
      expect(allowed).not.toContain(`mcp__${LEAN_SERVER_NAME}__lean_run`);
    } finally {
      await daemon.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
