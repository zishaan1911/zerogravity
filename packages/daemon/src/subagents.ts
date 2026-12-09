import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ModelTier, ProviderKind, ProviderRouteConfig } from '@zerogravity/shared';
import { invokeTieredCli, type CliEffort } from '@zerogravity/cli-adapters';
import { DEFAULT_PERMISSION_POLICY, type PermissionPolicyConfig } from '@zerogravity/shared';

const execFileAsync = promisify(execFile);

export type SubagentRole = 'research' | 'coder' | 'verifier';
export type SubagentWorkspaceMode = 'inherit' | 'worktree';

export interface SpawnSubagentOptions {
  role: SubagentRole;
  task: string;
  tier: ModelTier;
  workspaceMode?: SubagentWorkspaceMode;
  routeConfig?: ProviderRouteConfig;
  providerOverride?: ProviderKind;
  modelOverride?: string;
  effortOverride?: CliEffort;
  binaryOverride?: string;
  timeoutMs?: number;
}

export interface SubagentRecord {
  id: string;
  role: SubagentRole;
  task: string;
  workspaceMode: SubagentWorkspaceMode;
  worktreePath?: string;
  branchName?: string;
  status: 'running' | 'completed' | 'failed';
  createdAt: string;
  completedAt?: string;
  distilledSummary?: string;
  changedFiles?: string[];
  tokensUsed?: number;
  error?: string;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trimEnd();
}

/**
 * Isolated Subagent & Git Worktree Manager.
 * Runs workers in isolated CLI contexts (and optional git worktrees) so
 * exploration noise never pollutes the main session. Returns only distilled summaries.
 */
export class SubagentManager {
  private readonly workspaceRoot: string;
  private readonly records = new Map<string, SubagentRecord>();

  constructor(
    workspaceRoot: string,
    private readonly permissionPolicyProvider: () => PermissionPolicyConfig = () => DEFAULT_PERMISSION_POLICY
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
  }

  list(): SubagentRecord[] {
    return Array.from(this.records.values());
  }

  get(id: string): SubagentRecord | undefined {
    return this.records.get(id);
  }

  async createWorktree(id: string): Promise<{ worktreePath: string; branchName: string }> {
    const worktreesRoot = path.join(this.workspaceRoot, '.zerogravity', 'worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const worktreePath = path.join(worktreesRoot, id);
    const branchName = `zg-worker/${id}`;

    await runGit(this.workspaceRoot, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);
    return { worktreePath, branchName };
  }

  async cleanupWorktree(id: string): Promise<void> {
    const rec = this.records.get(id);
    if (!rec?.worktreePath) return;

    try {
      await runGit(this.workspaceRoot, ['worktree', 'remove', '--force', rec.worktreePath]);
    } catch {
      if (fs.existsSync(rec.worktreePath)) {
        fs.rmSync(rec.worktreePath, { recursive: true, force: true });
      }
    }

    if (rec.branchName) {
      try {
        await runGit(this.workspaceRoot, ['branch', '-D', rec.branchName]);
      } catch {
        // branch may already be deleted
      }
    }
  }

  async spawn(options: SpawnSubagentOptions): Promise<SubagentRecord> {
    const id = `sa-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const workspaceMode = options.workspaceMode ?? 'inherit';
    let workdir = this.workspaceRoot;
    let worktreePath: string | undefined;
    let branchName: string | undefined;

    if (workspaceMode === 'worktree') {
      const wt = await this.createWorktree(id);
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      workdir = wt.worktreePath;
    }

    const record: SubagentRecord = {
      id,
      role: options.role,
      task: options.task,
      workspaceMode,
      worktreePath,
      branchName,
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    this.records.set(id, record);

    const scopedPrompt = [
      `[ZEROGRAVITY SUBAGENT: ${options.role.toUpperCase()}]`,
      'Work independently and return ONLY a concise distilled summary (<= 15 lines) of findings or edits.',
      `[TASK]\n${options.task}`,
    ].join('\n\n');

    try {
      const res = await invokeTieredCli({
        prompt: scopedPrompt,
        cwd: workdir,
        tier: options.tier,
        routeConfig: options.routeConfig,
        providerOverride: options.providerOverride,
        modelOverride: options.modelOverride,
        effortOverride: options.effortOverride,
        binaryOverride: options.binaryOverride,
        permissionPolicy: this.permissionPolicyProvider(),
        timeoutMs: options.timeoutMs,
      });

      let changedFiles: string[] = [];
      if (workspaceMode === 'worktree' && worktreePath) {
        try {
          const status = await runGit(worktreePath, ['status', '--porcelain']);
          changedFiles = status
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => l.slice(3).trim());
        } catch {
          // ignore
        }
      }

      record.status = res.exitCode === 0 ? 'completed' : 'failed';
      record.completedAt = new Date().toISOString();
      record.distilledSummary = res.text.slice(0, 1500);
      record.changedFiles = changedFiles;
      record.tokensUsed = res.inputTokens + res.outputTokens;
      if (res.exitCode !== 0 && res.stderr) {
        record.error = res.stderr.slice(0, 500);
      }
    } catch (err) {
      record.status = 'failed';
      record.completedAt = new Date().toISOString();
      record.error = err instanceof Error ? err.message : String(err);
    }

    return record;
  }
}
