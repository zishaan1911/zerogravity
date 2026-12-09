import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { expandEnvVars, type McpServerEntry } from './mcp-registry.js';

export interface McpTestResult {
  ok: boolean;
  durationMs: number;
  serverName?: string;
  serverVersion?: string;
  tools: Array<{ name: string; description: string }>;
  error?: string;
  /** Last lines the server printed to stderr (stdio only), to explain failures. */
  stderr?: string;
}

const expandRecord = (r: Record<string, string>) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, expandEnvVars(v)]));

/**
 * Connects to a server, lists its tools and disconnects. Only call this for servers
 * that are allowed to launch (global, or approved workspace servers).
 */
export async function testMcpServer(entry: McpServerEntry, cwd: string, timeoutMs = 20_000): Promise<McpTestResult> {
  const started = Date.now();
  let stderr = '';
  let transport: Transport;

  if (entry.transport === 'stdio') {
    const stdio = new StdioClientTransport({
      command: expandEnvVars(entry.command ?? ''),
      args: entry.args.map((a) => expandEnvVars(a)),
      env: { ...(process.env as Record<string, string>), ...expandRecord(entry.env) },
      cwd,
      stderr: 'pipe',
    });
    stdio.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    transport = stdio;
  } else {
    const url = new URL(expandEnvVars(entry.url ?? ''));
    const requestInit = { headers: expandRecord(entry.headers) };
    transport =
      entry.transport === 'sse'
        ? new SSEClientTransport(url, { requestInit })
        : new StreamableHTTPClientTransport(url, { requestInit });
  }

  const client = new Client({ name: 'zerogravity', version: '0.1.0' });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No response after ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
  });

  try {
    await Promise.race([client.connect(transport), timeout]);
    const listed = await Promise.race([client.listTools(), timeout]);
    const info = client.getServerVersion();
    return {
      ok: true,
      durationMs: Date.now() - started,
      serverName: info?.name,
      serverVersion: info?.version,
      tools: listed.tools.map((t) => ({ name: t.name, description: (t.description ?? '').split('\n')[0].slice(0, 200) })),
    };
  } catch (err) {
    return {
      ok: false,
      durationMs: Date.now() - started,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
      stderr: stderr.trim().split('\n').slice(-12).join('\n') || undefined,
    };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}
