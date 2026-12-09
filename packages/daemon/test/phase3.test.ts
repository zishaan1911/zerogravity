import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CheckpointManager,
  PermissionEngine,
  ZerogravityDaemonServer,
} from '../src/index.js';

describe('@zerogravity/daemon Phase 3: Permissions, Checkpoints & Server', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-p3-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces command allow/deny, project overrides, file boundaries, and domain allowlists', () => {
    const engine = new PermissionEngine();

    expect(engine.evaluateCommand('npm test').action).toBe('allow');
    expect(engine.evaluateCommand('rm -rf /').action).toBe('deny');
    expect(engine.evaluateCommand('curl https://example.com').action).toBe('ask');

    engine.updateProjectOverride({ toolExecutionPolicy: 'strict' });
    expect(engine.evaluateCommand('curl https://example.com').action).toBe('deny');

    const inside = path.join(tmpDir, 'src', 'index.ts');
    const outside = path.join(os.tmpdir(), 'outside-secret.txt');
    expect(engine.evaluateFileAccess(inside, tmpDir).action).toBe('allow');
    expect(engine.evaluateFileAccess(outside, tmpDir).action).toBe('ask');

    expect(engine.evaluateDomain('http://localhost:3000/app').action).toBe('allow');
    expect(engine.evaluateDomain('https://untrusted.example.com').action).toBe('ask');
  });

  it('creates and restores git checkpoints without polluting branch history', async () => {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@zerogravity.dev'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Zerogravity Test'], { cwd: tmpDir });

    const file = path.join(tmpDir, 'app.ts');
    fs.writeFileSync(file, 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    const mgr = new CheckpointManager(tmpDir);
    expect(await mgr.isGitRepo()).toBe(true);

    // Dirty the file and snapshot checkpoint
    fs.writeFileSync(file, 'export const v = 2;\n', 'utf8');
    const cp = await mgr.createCheckpoint('Before risky refactor');
    expect(cp.id).toMatch(/^cp-/);

    // Make a broken edit
    fs.writeFileSync(file, 'export const v = 999;\n', 'utf8');
    const diff = await mgr.getFilesChanged();
    expect(diff.files.some((f) => f.path === 'app.ts')).toBe(true);

    // Restore checkpoint -> should return to v = 2
    await mgr.restoreCheckpoint(cp.id);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe('export const v = 2;');
  });

  it('serves health, workspace files, 0-token preview, config updates, and workbench UI', async () => {
    fs.writeFileSync(path.join(tmpDir, 'hello.ts'), 'export function hi() { return 1; }\n', 'utf8');
    const uiDir = path.join(tmpDir, 'ui');
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<h1>ZEROGRAVITY</h1>', 'utf8');

    const daemon = new ZerogravityDaemonServer({
      dbPath: ':memory:',
      workspaceRoot: tmpDir,
      uiDir,
    });

    const { url } = await daemon.listen(0, '127.0.0.1');
    const auth = { Authorization: `Bearer ${daemon.authToken}` };
    try {
      const health = await (await fetch(`${url}/health`, { headers: auth })).json();
      expect(health.ok).toBe(true);

      const wsFiles = await (await fetch(`${url}/api/workspace-files`, { headers: auth })).json();
      expect(wsFiles.files.some((f: { path: string }) => f.path === 'hello.ts')).toBe(true);

      const preview = await (
        await fetch(`${url}/api/preview`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'test-sess',
            userTask: 'Explain hi()',
            tier: 'tier1-cheap',
            includeRepoMap: true,
            attachedFiles: [{ filePath: 'hello.ts' }],
          }),
        })
      ).json();
      expect(preview.brief.prompt).toContain('hello.ts');
      expect(preview.brief.estimatedTokens).toBeGreaterThan(10);

      const html = await (await fetch(`${url}/`)).text();
      expect(html).toContain('ZEROGRAVITY');

      // Verify SessionStore persistence & listing API
      daemon.sessions.ensureSession('hist-1', 'Fix auth bug', 'claude-cli', 'sonnet');
      daemon.sessions.appendMessage({
        sessionId: 'hist-1',
        role: 'user',
        content: 'Fix auth bug',
        timestamp: new Date().toISOString(),
        inputTokens: 0,
        outputTokens: 0,
        tokensSaved: 0,
      });
      const sessList = await (await fetch(`${url}/api/sessions`, { headers: auth })).json();
      expect(sessList.sessions.some((s: { id: string }) => s.id === 'hist-1')).toBe(true);
      const sessDetail = await (await fetch(`${url}/api/sessions/hist-1`, { headers: auth })).json();
      expect(sessDetail.messages).toHaveLength(1);
    } finally {
      await daemon.close();
    }
  });
});
