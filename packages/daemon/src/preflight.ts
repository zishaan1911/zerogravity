import path from 'node:path';
import { estimateTokens } from '@zerogravity/shared';
import {
  DedupContextCache,
  generateRepoMap,
  leanRead,
  leanSearch,
} from '@zerogravity/lean-mcp';
import { CustomizationsLoader } from './customizations.js';
import type { McpRegistry } from './mcp-registry.js';

export interface AttachedFileSlice {
  filePath: string;
  startLine?: number;
  endLine?: number;
}

export interface PreFlightOptions {
  userTask: string;
  cwd: string;
  includeRepoMap?: boolean;
  repoMapMaxTokens?: number;
  attachedFiles?: AttachedFileSlice[];
  searchHints?: string[];
  dedupCache?: DedupContextCache;
  customizations?: CustomizationsLoader;
  mcpRegistry?: McpRegistry;
}

export interface PreFlightSection {
  label: string;
  tokens: number;
  tokensSaved: number;
}

export interface PreFlightBrief {
  prompt: string;
  estimatedTokens: number;
  tokensSavedByPreFlight: number;
  sections: PreFlightSection[];
}

const LEAN_DIRECTIVE = [
  '[ZEROGRAVITY LEAN PROTOCOL]',
  '- Minimize tokens: prefer targeted line ranges over full files, count-first search, and minimal search/replace patches.',
  '- Do not re-read unchanged slices already provided below. Keep replies concise.',
].join('\n');

/**
 * Assembles a surgical, token-minimal prompt at 0 LLM tokens before invoking
 * `claude` or `agy`, cutting exploratory turns and bloated context reads.
 */
export async function buildPreFlightBrief(options: PreFlightOptions): Promise<PreFlightBrief> {
  const parts: string[] = [LEAN_DIRECTIVE];
  const sections: PreFlightSection[] = [
    { label: 'directive', tokens: estimateTokens(LEAN_DIRECTIVE), tokensSaved: 0 },
  ];
  let totalSaved = 0;

  if (options.includeRepoMap) {
    const map = generateRepoMap({
      rootDir: options.cwd,
      maxTokens: options.repoMapMaxTokens ?? 800,
    });
    parts.push(map.mapText);
    sections.push({
      label: 'repo_map',
      tokens: map.estimatedTokens,
      tokensSaved: 0,
    });
  }

  if (options.searchHints && options.searchHints.length > 0) {
    for (const pattern of options.searchHints) {
      const searchRes = await leanSearch({
        pattern,
        cwd: options.cwd,
        mode: 'count',
        maxResults: 20,
      });
      parts.push(searchRes.text);
      sections.push({
        label: `search:${pattern}`,
        tokens: searchRes.estimatedTokens,
        tokensSaved: 0,
      });
    }
  }

  if (options.attachedFiles && options.attachedFiles.length > 0) {
    for (const file of options.attachedFiles) {
      const fullPath = path.isAbsolute(file.filePath)
        ? file.filePath
        : path.join(options.cwd, file.filePath);
      const readRes = leanRead({
        filePath: fullPath,
        startLine: file.startLine,
        endLine: file.endLine,
        dedupCache: options.dedupCache,
      });
      parts.push(readRes.text);
      totalSaved += readRes.tokensSaved;
      sections.push({
        label: `file:${file.filePath} (${readRes.mode})`,
        tokens: readRes.estimatedTokens,
        tokensSaved: readRes.tokensSaved,
      });
    }
  }

  if (options.customizations) {
    const activeFiles = (options.attachedFiles ?? []).map((f) => f.filePath);
    const { selected, tokensSaved } = options.customizations.selectApplicableRules(activeFiles);
    totalSaved += tokensSaved;
    for (const rule of selected) {
      const block = `[RULE: ${rule.name}]\n${rule.body}`;
      parts.push(block);
      sections.push({
        label: `rule:${rule.name}`,
        tokens: estimateTokens(block),
        tokensSaved: 0,
      });
    }
    const skillCatalog = options.customizations.formatSkillCatalogBlock();
    if (skillCatalog) {
      parts.push(skillCatalog);
      sections.push({
        label: 'skills_catalog',
        tokens: estimateTokens(skillCatalog),
        tokensSaved: 0,
      });
    }
  }

  if (options.mcpRegistry) {
    const mcpCatalog = options.mcpRegistry.formatLazyCatalog();
    if (mcpCatalog) {
      parts.push(mcpCatalog);
      sections.push({
        label: 'mcp_lazy_catalog',
        tokens: estimateTokens(mcpCatalog),
        tokensSaved: 0,
      });
    }
  }

  const taskBlock = `[TASK]\n${options.userTask.trim()}`;
  parts.push(taskBlock);
  sections.push({
    label: 'user_task',
    tokens: estimateTokens(taskBlock),
    tokensSaved: 0,
  });

  const prompt = parts.join('\n\n');
  return {
    prompt,
    estimatedTokens: estimateTokens(prompt),
    tokensSavedByPreFlight: totalSaved,
    sections,
  };
}
