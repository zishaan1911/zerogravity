import crypto from 'node:crypto';
import fs from 'node:fs';
import * as vscode from 'vscode';

/**
 * Loads `media/<page>/<page>.html` and fills its placeholders:
 *   {{csp}}  {{nonce}}  {{cspSource}}  {{cssUri}}  {{jsUri}}  {{shared:<path under media/shared>}}
 * Every page gets the same strict CSP: only our own nonce'd scripts and local files.
 */
export function renderWebviewPage(webview: vscode.Webview, extensionUri: vscode.Uri, page: string): string {
  const dir = vscode.Uri.joinPath(extensionUri, 'media', page);
  const nonce = crypto.randomBytes(16).toString('base64');
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `img-src ${webview.cspSource} data:`,
    `font-src ${webview.cspSource}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(dir, file)).toString();
  const shared = (file: string) => {
    if (file.split('/').includes('..')) throw new Error(`Invalid shared asset path: ${file}`);
    return webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'shared', ...file.split('/'))).toString();
  };

  const template = fs.readFileSync(vscode.Uri.joinPath(dir, `${page}.html`).fsPath, 'utf8');
  return template
    .replace(/\{\{csp\}\}/g, csp)
    .replace(/\{\{nonce\}\}/g, nonce)
    .replace(/\{\{cspSource\}\}/g, webview.cspSource)
    .replace(/\{\{cssUri\}\}/g, uri(`${page}.css`))
    .replace(/\{\{jsUri\}\}/g, uri(`${page}.js`))
    .replace(/\{\{shared:([\w./-]+)\}\}/g, (_m, file: string) => shared(file));
}

export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
  };
}
