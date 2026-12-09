import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CustomizationsLoader,
  McpRegistry,
  SubagentManager,
  buildPreFlightBrief,
} from '../src/index.js';

describe('@zerogravity/daemon Phase 5: Customizations, Lazy MCP & Worktree Subagents', () => {
  let tmpDir: string;
  let globalDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-p5-ws-'));
    globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-p5-global-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
  });

  it('conditionally loads only glob-matching .agents/ rules and keeps skills as a 1-line catalog', async () => {
    const rulesDir = path.join(tmpDir, '.agents', 'rules');
    const skillDir = path.join(tmpDir, '.agents', 'skills', 'perf-audit');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.mkdirSync(skillDir, { recursive: true });

    fs.writeFileSync(
      path.join(rulesDir, 'ts-only.md'),
      '---\nname: ts-rules\nglobs: **/*.ts\n---\nAlways use strict TypeScript types.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(rulesDir, 'py-only.md'),
      '---\nname: py-rules\nglobs: **/*.py\n---\nUse type hints in Python functions. ' + 'x'.repeat(400),
      'utf8'
    );
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: perf-audit\ndescription: Audits hot loops and allocations\n---\nFull 500-line skill body omitted from catalog.\n',
      'utf8'
    );

    const loader = new CustomizationsLoader(tmpDir, globalDir);
    const res = loader.selectApplicableRules(['src/app.ts']);
    expect(res.selected.map((r) => r.name)).toEqual(['ts-rules']);
    expect(res.skippedCount).toBe(1);
    expect(res.tokensSaved).toBeGreaterThan(100);

    const mcp = new McpRegistry(tmpDir, { globalRoot: path.join(tmpDir, 'home') });
    mcp.upsert('global', 'postgres-readonly', {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      description: 'Read-only SQL queries',
    });

    fs.writeFileSync(path.join(tmpDir, 'app.ts'), 'export const x = 1;\n', 'utf8');
    const brief = await buildPreFlightBrief({
      userTask: 'Check app.ts',
      cwd: tmpDir,
      attachedFiles: [{ filePath: 'app.ts' }],
      customizations: loader,
      mcpRegistry: mcp,
    });

    expect(brief.prompt).toContain('[RULE: ts-rules]');
    expect(brief.prompt).not.toContain('[RULE: py-rules]');
    expect(brief.prompt).toContain('[SKILLS CATALOG');
    expect(brief.prompt).toContain('perf-audit');
    expect(brief.prompt).not.toContain('Full 500-line skill body');
    expect(brief.prompt).toContain('postgres-readonly');
  });

  it('runs an isolated subagent inside a real git worktree and cleans up cleanly', async () => {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@zerogravity.dev'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Zerogravity Test'], { cwd: tmpDir });

    fs.writeFileSync(path.join(tmpDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    // Mock CLI that writes a file in its CWD (which is the isolated worktree!) and returns a summary
    const mockJs = path.join(globalDir, 'mock-worker.mjs');
    fs.writeFileSync(
      mockJs,
      `
      import fs from 'node:fs';
      fs.writeFileSync('worker-note.txt', 'isolated edit\\n');
      console.log(JSON.stringify({
        type: 'result',
        result: 'Distilled worker summary: created worker-note.txt',
        usage: { input_tokens: 100, output_tokens: 20 }
      }));
      `,
      'utf8'
    );
    const mockBin =
      process.platform === 'win32'
        ? path.join(globalDir, 'mock-worker.cmd')
        : path.join(globalDir, 'mock-worker.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockJs}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(mockBin, `#!/bin/sh\n"${process.execPath}" "${mockJs}"\n`, 'utf8');
      fs.chmodSync(mockBin, 0o755);
    }

    const mgr = new SubagentManager(tmpDir);
    const rec = await mgr.spawn({
      role: 'coder',
      task: 'Create worker-note.txt',
      tier: 'tier1-cheap',
      workspaceMode: 'worktree',
      providerOverride: 'claude-cli',
      binaryOverride: mockBin,
    });

    expect(rec.status).toBe('completed');
    expect(rec.distilledSummary).toContain('Distilled worker summary');
    expect(rec.changedFiles).toContain('worker-note.txt');
    // Main workspace must remain untouched!
    expect(fs.existsSync(path.join(tmpDir, 'worker-note.txt'))).toBe(false);

    await mgr.cleanupWorktree(rec.id);
    expect(fs.existsSync(rec.worktreePath!)).toBe(false);
  });
});
