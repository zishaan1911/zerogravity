#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DedupContextCache } from './dedup-cache.js';
import { generateRepoMap } from './repo-map.js';
import { leanRead } from './lean-reader.js';
import { leanSearch } from './count-search.js';
import { leanPatch } from './fuzzy-patcher.js';
import { leanRun } from './log-condenser.js';

export * from './ast-outline.js';
export { initTreeSitterOutline, isTreeSitterReady, extractTreeSitterOutline } from './ts-outline.js';
import { initTreeSitterOutline } from './ts-outline.js';
export * from './repo-map.js';
export * from './dedup-cache.js';
export * from './lean-reader.js';
export * from './count-search.js';
export * from './fuzzy-patcher.js';
export * from './log-condenser.js';

export interface LeanMcpServerOptions {
  /** Paths given to the tools must stay inside this folder (defaults to defaultCwd). */
  root?: string;
  /** Allow paths outside root (the "Files Outside Workspace" policy). */
  allowOutsideRoot?: boolean;
}

function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Env var names the daemon uses to hand the workspace confinement to this server. */
export const LEAN_ROOT_ENV = 'ZEROGRAVITY_LEAN_ROOT';
export const LEAN_ALLOW_OUTSIDE_ENV = 'ZEROGRAVITY_LEAN_ALLOW_OUTSIDE';

export function createLeanMcpServer(
  defaultCwd: string = process.cwd(),
  options: LeanMcpServerOptions = {}
): {
  server: McpServer;
  dedupCache: DedupContextCache;
} {
  const dedupCache = new DedupContextCache();
  const root = path.resolve(options.root ?? defaultCwd);
  /** Resolves a tool-supplied path against the root and refuses to leave it. */
  const confine = (p: string | undefined): string => {
    const resolved = path.resolve(root, p ?? defaultCwd);
    if (options.allowOutsideRoot) return resolved;
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      // Not created yet: the lexical check below still applies.
    }
    let realRoot = root;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      /* keep lexical root */
    }
    if (!isInsideDir(root, resolved) || !isInsideDir(realRoot, real)) {
      throw new Error(`Path is outside the workspace: ${p}`);
    }
    return resolved;
  };
  const server = new McpServer({
    name: 'zerogravity-lean-mcp',
    version: '0.1.0',
  });

  server.tool(
    'lean_repo_map',
    'Generate a token-minimal workspace map (files + top-level symbol signatures, ignoring build/vendor/lockfiles).',
    {
      rootDir: z.string().optional(),
      maxFiles: z.number().int().positive().optional(),
      maxTokens: z.number().int().positive().optional(),
    },
    async ({ rootDir, maxFiles, maxTokens }) => {
      const res = generateRepoMap({
        rootDir: confine(rootDir),
        maxFiles,
        maxTokens,
      });
      return {
        content: [{ type: 'text', text: res.mapText }],
      };
    }
  );

  server.tool(
    'lean_search',
    'Count-first ripgrep search. Defaults to mode="count" to avoid dumping hundreds of lines into context.',
    {
      pattern: z.string(),
      cwd: z.string().optional(),
      mode: z.enum(['count', 'lines']).optional(),
      fixedStrings: z.boolean().optional(),
      caseSensitive: z.boolean().optional(),
      glob: z.string().optional(),
      maxResults: z.number().int().positive().optional(),
    },
    async (args) => {
      const res = await leanSearch({
        ...args,
        cwd: confine(args.cwd),
      });
      return {
        content: [{ type: 'text', text: res.text }],
      };
    }
  );

  server.tool(
    'lean_read',
    'Outline-first, deduplicated file reader. Files >150 lines return a symbol outline unless startLine/endLine are given. Unchanged re-reads return a tiny dedup pointer.',
    {
      filePath: z.string(),
      startLine: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional(),
      forceFull: z.boolean().optional(),
    },
    async (args) => {
      const res = leanRead({
        ...args,
        filePath: confine(args.filePath),
        dedupCache,
      });
      return {
        content: [{ type: 'text', text: res.text }],
      };
    }
  );

  server.tool(
    'lean_patch',
    'Targeted multi-hunk search/replace patcher with local whitespace-tolerant fuzzy recovery (avoids wasted retry turns and full-file rewrites).',
    {
      filePath: z.string(),
      hunks: z.array(
        z.object({
          target: z.string(),
          replacement: z.string(),
        })
      ),
      allowFuzzy: z.boolean().optional(),
    },
    async (args) => {
      const res = leanPatch({
        ...args,
        filePath: confine(args.filePath),
        dedupCache,
      });
      return {
        content: [
          {
            type: 'text',
            text: `[PATCHED] ${res.filePath}: ${res.applied} hunks (${res.exactMatches} exact, ${res.fuzzyRecoveries} fuzzy-recovered)`,
          },
        ],
      };
    }
  );

  server.tool(
    'lean_run',
    'Run a shell command with ANSI stripping, error highlighting, last-30-lines truncation, and automatic spill-to-file for large logs.',
    {
      command: z.string(),
      cwd: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      tailLines: z.number().int().positive().optional(),
    },
    async (args) => {
      const res = await leanRun({
        ...args,
        cwd: confine(args.cwd),
      });
      const text = `[EXIT ${res.exitCode}]\n${res.condensedText}`;
      return {
        content: [{ type: 'text', text }],
      };
    }
  );

  return { server, dedupCache };
}

// Run as stdio MCP server when executed directly
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.env[LEAN_ROOT_ENV] || process.cwd();
  const { server } = createLeanMcpServer(root, {
    root,
    allowOutsideRoot: process.env[LEAN_ALLOW_OUTSIDE_ENV] === '1',
  });
  const transport = new StdioServerTransport();
  initTreeSitterOutline()
    .then(() => server.connect(transport))
    .catch((err) => {
      console.error('[zerogravity-lean-mcp] Fatal error:', err);
      process.exit(1);
    });
}
