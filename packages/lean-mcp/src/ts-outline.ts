import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser, type Node } from 'web-tree-sitter';
import type { SymbolOutlineItem } from '@zerogravity/shared';

/**
 * Syntax-accurate outlines via tree-sitter (WASM, runs locally: 0 LLM tokens).
 *
 * Parsers load asynchronously once (`initTreeSitterOutline`); after that
 * `extractTreeSitterOutline` is synchronous. Until loaded, or for languages without
 * a grammar, it returns `undefined` and callers fall back to the regex outliner.
 */

type Kind = SymbolOutlineItem['kind'];

interface LanguageSpec {
  grammar: string;
  /** Node types that become outline items. */
  symbols: Record<string, Kind | ((node: Node, inContainer: boolean) => Kind | undefined)>;
  /** Node types whose children are searched for more symbols (class bodies, namespaces, impls...). */
  containers: Set<string>;
  /** Wrapper node types searched transparently (export statements, decorators). */
  transparent?: Set<string>;
}

const methodIfInClass = (fnKind: Kind) => (_n: Node, inContainer: boolean): Kind => (inContainer ? 'method' : fnKind);

const isFunctionValue = (n: Node | null): boolean =>
  !!n && ['arrow_function', 'function_expression', 'function', 'generator_function'].includes(n.type);

function topLevelConstKind(node: Node, inContainer: boolean): Kind | undefined {
  if (inContainer) return undefined;
  const declarator = node.namedChildren.find((c) => c?.type === 'variable_declarator');
  if (isFunctionValue(declarator?.childForFieldName('value') ?? null)) return 'function';
  return node.parent?.type === 'export_statement' ? 'const' : undefined;
}

/** Wrappers whose first line (decorators, `export`) belongs to the symbol. */
const OWNING_WRAPPERS = new Set(['decorated_definition', 'export_statement', 'ambient_declaration']);

const TS_LIKE: Omit<LanguageSpec, 'grammar'> = {
  symbols: {
    class_declaration: 'class',
    abstract_class_declaration: 'class',
    interface_declaration: 'interface',
    type_alias_declaration: 'type',
    enum_declaration: 'enum',
    function_declaration: 'function',
    generator_function_declaration: 'function',
    function_signature: 'function',
    method_definition: 'method',
    abstract_method_signature: 'method',
    method_signature: 'method',
    // Class fields holding functions: `handle = async () => {}`
    public_field_definition: (n) => (isFunctionValue(n.childForFieldName('value')) ? 'method' : undefined),
    field_definition: (n) => (isFunctionValue(n.childForFieldName('value')) ? 'method' : undefined),
    // Top-level `const x = () => {}` (any) and exported consts
    lexical_declaration: (n, inContainer) => topLevelConstKind(n, inContainer),
    variable_declaration: (n, inContainer) => topLevelConstKind(n, inContainer),
  },
  containers: new Set(['class_body', 'internal_module', 'module', 'statement_block_namespace']),
  transparent: new Set(['export_statement', 'ambient_declaration', 'statement_block']),
};

const SPECS: Record<string, LanguageSpec> = {
  typescript: { grammar: 'typescript', ...TS_LIKE },
  tsx: { grammar: 'tsx', ...TS_LIKE },
  javascript: { grammar: 'javascript', ...TS_LIKE },
  python: {
    grammar: 'python',
    symbols: {
      class_definition: 'class',
      function_definition: methodIfInClass('function'),
    },
    containers: new Set(['block']),
    transparent: new Set(['decorated_definition']),
  },
  go: {
    grammar: 'go',
    symbols: {
      function_declaration: 'function',
      method_declaration: 'method',
      type_spec: (n) => {
        const t = n.childForFieldName('type')?.type;
        return t === 'struct_type' ? 'class' : t === 'interface_type' ? 'interface' : 'type';
      },
    },
    containers: new Set(),
    transparent: new Set(['type_declaration']),
  },
  rust: {
    grammar: 'rust',
    symbols: {
      function_item: methodIfInClass('function'),
      function_signature_item: methodIfInClass('function'),
      struct_item: 'class',
      enum_item: 'enum',
      trait_item: 'interface',
      type_item: 'type',
      impl_item: 'class',
      mod_item: 'export',
    },
    containers: new Set(['declaration_list']),
  },
  java: {
    grammar: 'java',
    symbols: {
      class_declaration: 'class',
      record_declaration: 'class',
      interface_declaration: 'interface',
      enum_declaration: 'enum',
      method_declaration: 'method',
      constructor_declaration: 'method',
    },
    containers: new Set(['class_body', 'interface_body', 'enum_body', 'enum_body_declarations']),
  },
  c_sharp: {
    grammar: 'c_sharp',
    symbols: {
      class_declaration: 'class',
      struct_declaration: 'class',
      record_declaration: 'class',
      interface_declaration: 'interface',
      enum_declaration: 'enum',
      method_declaration: 'method',
      constructor_declaration: 'method',
      namespace_declaration: 'export',
    },
    containers: new Set(['declaration_list']),
    transparent: new Set(['file_scoped_namespace_declaration']),
  },
};

const EXTENSIONS: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.py': 'python', '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.cs': 'c_sharp',
};

const parsers = new Map<string, Parser>();
let initPromise: Promise<void> | undefined;

function grammarDir(): string {
  const require = createRequire(import.meta.url);
  return path.join(path.dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');
}

/**
 * Loads the tree-sitter runtime and grammars. Safe to call many times; never throws
 * (on failure the regex outliner keeps working).
 */
export function initTreeSitterOutline(): Promise<void> {
  initPromise ??= (async () => {
    try {
      await Parser.init();
      const dir = grammarDir();
      await Promise.all(
        Object.entries(SPECS).map(async ([id, spec]) => {
          try {
            const lang = await Language.load(path.join(dir, `tree-sitter-${spec.grammar}.wasm`));
            const parser = new Parser();
            parser.setLanguage(lang);
            parsers.set(id, parser);
          } catch {
            // This grammar stays on the regex fallback.
          }
        })
      );
    } catch {
      // Runtime unavailable: everything stays on the regex fallback.
    }
  })();
  return initPromise;
}

export function isTreeSitterReady(filePath: string): boolean {
  const id = EXTENSIONS[path.extname(filePath).toLowerCase()];
  return !!id && parsers.has(id);
}

function nameOf(node: Node): string | undefined {
  const direct =
    node.childForFieldName('name') ?? node.childForFieldName('property') ?? node.childForFieldName('type');
  if (direct) return direct.text;
  // lexical_declaration → first declarator's name
  for (const child of node.namedChildren) {
    if (child && (child.type === 'variable_declarator' || child.type === 'type_spec')) {
      const n = child.childForFieldName('name');
      if (n) return n.text;
    }
  }
  return undefined;
}

function signatureOf(node: Node, lines: string[]): string {
  const line = lines[node.startPosition.row] ?? '';
  const sig = line.trim().replace(/\{\s*$/, '').trim();
  return sig.length > 160 ? `${sig.slice(0, 157)}...` : sig;
}

/** Larger files (usually generated/minified) use the regex outliner: WASM parsing runs at ~1 MB/s. */
const MAX_TREE_SITTER_CHARS = 256 * 1024;
const CACHE_LIMIT = 500;
/** Outlines keyed by language + content hash: unchanged files are parsed once per process. */
const outlineCache = new Map<string, SymbolOutlineItem[]>();

export function extractTreeSitterOutline(filePath: string, content: string): SymbolOutlineItem[] | undefined {
  const id = EXTENSIONS[path.extname(filePath).toLowerCase()];
  const parser = id ? parsers.get(id) : undefined;
  if (!id || !parser || content.length > MAX_TREE_SITTER_CHARS) return undefined;

  const key = `${id}:${crypto.createHash('sha1').update(content).digest('base64')}`;
  const cached = outlineCache.get(key);
  if (cached) {
    // Refresh LRU position.
    outlineCache.delete(key);
    outlineCache.set(key, cached);
    return cached.map((item) => ({ ...item }));
  }

  const items = parseOutline(id, parser, content);
  if (items) {
    outlineCache.set(key, items);
    if (outlineCache.size > CACHE_LIMIT) {
      outlineCache.delete(outlineCache.keys().next().value as string);
    }
    return items.map((item) => ({ ...item }));
  }
  return undefined;
}

function parseOutline(id: string, parser: Parser, content: string): SymbolOutlineItem[] | undefined {
  const spec = SPECS[id];

  const tree = parser.parse(content);
  if (!tree) return undefined;
  const lines = content.split(/\r?\n/);
  const items: SymbolOutlineItem[] = [];

  try {
    const visit = (node: Node, inContainer: boolean, depth: number) => {
      if (depth > 12) return;
      for (const child of node.namedChildren) {
        if (!child) continue;
        if (spec.transparent?.has(child.type)) {
          visit(child, inContainer, depth + 1);
          continue;
        }
        if (spec.containers.has(child.type)) {
          visit(child, true, depth + 1);
          continue;
        }

        const rule = spec.symbols[child.type];
        const kind = typeof rule === 'function' ? rule(child, inContainer) : rule;
        if (kind) {
          // Decorated Python defs / exported TS decls: report from the wrapper's first line.
          const outer = child.parent && OWNING_WRAPPERS.has(child.parent.type) ? child.parent : child;
          const name = nameOf(child);
          if (name) {
            items.push({
              kind,
              name,
              startLine: outer.startPosition.row + 1,
              endLine: outer.endPosition.row + 1,
              signature: signatureOf(child, lines),
            });
          }
          // Look inside classes / impls / namespaces for members.
          const body = child.childForFieldName('body');
          if (body && (kind === 'class' || kind === 'export')) {
            visit(body, true, depth + 1);
          }
        }
      }
    };
    visit(tree.rootNode, false, 0);
  } finally {
    tree.delete();
  }

  return items.sort((a, b) => a.startLine - b.startLine);
}
