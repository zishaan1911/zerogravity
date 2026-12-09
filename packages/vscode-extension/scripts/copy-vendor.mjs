// Copies browser builds of third-party webview libraries into media/shared/vendor.
// The webviews load them as local files (the CSP forbids any network access).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const outDir = path.resolve(here, '..', 'media', 'shared', 'vendor');
fs.mkdirSync(outDir, { recursive: true });

const pkgDir = (name) => path.dirname(require.resolve(`${name}/package.json`));
const files = [
  [path.join(pkgDir('markdown-it'), 'dist', 'markdown-it.min.js'), 'markdown-it.min.js'],
  [path.join(pkgDir('markdown-it'), 'LICENSE'), 'markdown-it.LICENSE'],
  [path.join(pkgDir('@highlightjs/cdn-assets'), 'highlight.min.js'), 'highlight.min.js'],
  [path.join(pkgDir('@highlightjs/cdn-assets'), 'LICENSE'), 'highlight.LICENSE'],
];
for (const [src, dest] of files) fs.copyFileSync(src, path.join(outDir, dest));
console.log(`[copy-vendor] ${files.length} files -> ${path.relative(process.cwd(), outDir)}`);
