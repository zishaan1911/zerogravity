import { beforeAll, describe, expect, it } from 'vitest';
import { estimateTokens } from '@zerogravity/shared';
import {
  extractOutline,
  extractRegexOutline,
  extractTreeSitterOutline,
  initTreeSitterOutline,
  isTreeSitterReady,
} from '../src/index.js';

const names = (items: Array<{ kind: string; name: string }>) => items.map((i) => `${i.kind}:${i.name}`);
const find = (items: Array<{ name: string; startLine: number; endLine: number }>, name: string) =>
  items.find((i) => i.name === name);

describe('tree-sitter outlines', () => {
  beforeAll(async () => {
    await initTreeSitterOutline();
  });

  it('loads grammars for every supported language', () => {
    for (const f of ['a.ts', 'a.tsx', 'a.js', 'a.py', 'a.go', 'a.rs', 'a.java', 'a.cs']) {
      expect(isTreeSitterReady(f), f).toBe(true);
    }
    expect(isTreeSitterReady('a.unknown')).toBe(false);
  });

  it('gets TS ranges right where the regex outliner breaks', () => {
    const src = [
      'export class Server {', //            1
      '  private tpl = `<style>{ }</style>`;', // 2  braces inside a template string
      '  handle = async (req: Req) => {', //  3  arrow-function class field
      '    const s = "}";', //                  4  brace inside a string
      '    return s;', //                        5
      '  };', //                                 6
      '  listen(port = 0): Promise<void> {', // 7
      '    // } closing brace in a comment', // 8
      '    return Promise.resolve();', //       9
      '  }', //                                  10
      '}', //                                    11
      'export const helper = (x: number) => x * 2;', // 12
      'const internalValue = 5;', //             13 not exported, not a function: skipped
      'export interface Opts { a: string }', // 14
      'export type Id = string;', //            15
      'export enum Mode { A, B }', //            16
      'export default function main() {}', //  17
    ].join('\n');

    const items = extractOutline('server.ts', src);
    expect(names(items)).toEqual([
      'class:Server',
      'method:handle',
      'method:listen',
      'function:helper',
      'interface:Opts',
      'type:Id',
      'enum:Mode',
      'function:main',
    ]);
    expect(find(items, 'Server')).toMatchObject({ startLine: 1, endLine: 11 });
    expect(find(items, 'handle')).toMatchObject({ startLine: 3, endLine: 6 });
    expect(find(items, 'listen')).toMatchObject({ startLine: 7, endLine: 10 });
    expect(find(items, 'listen')!.signature).toBe('listen(port = 0): Promise<void>');
  });

  it('ignores code-looking text inside string literals', () => {
    const src = 'export const html = `\n<script>\nfunction notReal() { return 1; }\n</script>`;\n';
    const items = extractOutline('view.ts', src);
    expect(names(items)).toEqual(['const:html']);
    // The regex outliner is fooled by the embedded script.
    expect(names(extractRegexOutline('view.ts', src))).toContain('function:notReal');
  });

  it('handles Python decorators and methods', () => {
    const src = [
      '@dataclass', //               1
      'class User:', //               2
      '    name: str', //             3
      '', //                          4
      '    @property', //             5
      '    def display(self):', //   6
      '        return self.name', // 7
      '', //                          8
      'async def fetch(url):', //    9
      '    pass', //                  10
    ].join('\n');
    const items = extractOutline('m.py', src);
    expect(names(items)).toEqual(['class:User', 'method:display', 'function:fetch']);
    expect(find(items, 'User')).toMatchObject({ startLine: 1, endLine: 7 });
    expect(find(items, 'display')).toMatchObject({ startLine: 5, endLine: 7 });
  });

  it('outlines Go, Rust, Java and C#', () => {
    expect(
      names(extractOutline('m.go', 'package m\ntype S struct{}\ntype I interface{}\nfunc (s *S) Run() {}\nfunc New() *S { return nil }\n'))
    ).toEqual(['class:S', 'interface:I', 'method:Run', 'function:New']);

    expect(
      names(extractOutline('m.rs', 'pub struct S;\nenum E { A }\ntrait T {}\nimpl S {\n    pub fn new() -> S { S }\n}\nfn main() {}\n'))
    ).toEqual(['class:S', 'enum:E', 'interface:T', 'class:S', 'method:new', 'function:main']);

    expect(
      names(extractOutline('A.java', 'public class A {\n  A() {}\n  void run() {}\n  interface Cb {}\n}\n'))
    ).toEqual(['class:A', 'method:A', 'method:run', 'interface:Cb']);

    expect(
      names(extractOutline('A.cs', 'namespace N {\n  public class A {\n    public void Run() {}\n  }\n}\n'))
    ).toEqual(['export:N', 'class:A', 'method:Run']);
  });

  it('falls back to regex for unsupported languages and huge files', () => {
    expect(extractTreeSitterOutline('a.kt', 'fun x() {}')).toBeUndefined();
    const huge = 'export function big() {}\n' + '// filler\n'.repeat(30_000);
    expect(extractTreeSitterOutline('big.ts', huge)).toBeUndefined();
    expect(names(extractOutline('big.ts', huge))).toEqual(['function:big']);
  });

  it('caches by content and returns independent copies', () => {
    const src = 'export function a() {}\n';
    const first = extractOutline('c.ts', src);
    first[0].name = 'mutated';
    expect(extractOutline('c.ts', src)[0].name).toBe('a');
  });
});

describe('regex fallback', () => {
  it('ignores braces inside strings and comments when finding block ends', () => {
    const src = ['export function f() {', '  const s = "}}}";', '  // }', '  /* } */', '  return s;', '}', 'export function g() {}'].join('\n');
    const items = extractRegexOutline('f.ts', src);
    expect(find(items, 'f')).toMatchObject({ startLine: 1, endLine: 6 });
    expect(find(items, 'g')).toMatchObject({ startLine: 7, endLine: 7 });
  });
});

describe('token estimator', () => {
  it('keeps ASCII at ~3.7 chars/token and counts non-ASCII chars individually', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a'.repeat(37))).toBe(10);
    // 10 CJK characters are ~10 tokens, not ceil(10 / 3.7) = 3.
    expect(estimateTokens('漢字漢字漢字漢字漢字')).toBe(10);
    expect(estimateTokens('abc 漢字')).toBe(Math.ceil(4 / 3.7 + 2));
  });
});

describe('lean MCP server path confinement', () => {
  it('refuses paths outside the workspace unless allowed', async () => {
    const fsm = await import('node:fs');
    const osm = await import('node:os');
    const pathm = await import('node:path');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createLeanMcpServer } = await import('../src/index.js');

    const tmp = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'zg-lean-'));
    const ws = pathm.join(tmp, 'ws');
    fsm.mkdirSync(ws);
    fsm.writeFileSync(pathm.join(ws, 'in.txt'), 'inside\n');
    fsm.writeFileSync(pathm.join(tmp, 'secret.txt'), 'outside\n');

    const connect = async (allowOutsideRoot: boolean) => {
      const { server } = createLeanMcpServer(ws, { root: ws, allowOutsideRoot });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 't', version: '0' });
      await Promise.all([server.connect(a), client.connect(b)]);
      return client;
    };
    const text = (r: unknown) => JSON.stringify(r);
    try {
      const strict = await connect(false);
      expect(text(await strict.callTool({ name: 'lean_read', arguments: { filePath: 'in.txt' } }))).toContain('inside');
      const blocked = await strict.callTool({ name: 'lean_read', arguments: { filePath: '../secret.txt' } });
      expect(blocked.isError).toBe(true);
      expect(text(blocked)).toContain('outside the workspace');
      const patched = await strict.callTool({
        name: 'lean_patch',
        arguments: { filePath: pathm.join(tmp, 'secret.txt'), hunks: [{ target: 'outside', replacement: 'pwned' }] },
      });
      expect(patched.isError).toBe(true);
      expect(fsm.readFileSync(pathm.join(tmp, 'secret.txt'), 'utf8')).toBe('outside\n');
      const run = await strict.callTool({ name: 'lean_run', arguments: { command: 'echo hi', cwd: tmp } });
      expect(run.isError).toBe(true);

      const open = await connect(true);
      expect(text(await open.callTool({ name: 'lean_read', arguments: { filePath: '../secret.txt' } }))).toContain('outside');
    } finally {
      fsm.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
