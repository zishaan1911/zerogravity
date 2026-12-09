// Shared markdown renderer for Zerogravity webviews.
// Depends on vendor/markdown-it.min.js (window.markdownit) and vendor/highlight.min.js (window.hljs).
(function () {
  'use strict';

  const hasHljs = typeof window.hljs !== 'undefined';
  if (hasHljs) window.hljs.configure({ ignoreUnescapedHTML: true });

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function highlight(code, lang) {
    if (!hasHljs) return escapeHtml(code);
    try {
      if (lang && window.hljs.getLanguage(lang)) {
        return window.hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      }
      // Auto-detect only for reasonably sized blocks (it is relatively expensive).
      if (code.length < 20000) return window.hljs.highlightAuto(code).value;
    } catch (_) {
      /* fall through */
    }
    return escapeHtml(code);
  }

  const md = window.markdownit({
    html: false, // never pass raw HTML from model output through
    linkify: true,
    breaks: false,
    typographer: false,
  });

  // Fenced/indented code: header with language label + copy button.
  md.renderer.rules.fence = function (tokens, idx) {
    const token = tokens[idx];
    const lang = (token.info || '').trim().split(/\s+/)[0].toLowerCase();
    const label = lang || 'text';
    return (
      '<div class="code-block">' +
      '<div class="code-head"><span class="code-lang">' + escapeHtml(label) + '</span>' +
      '<button class="code-copy" type="button" data-action="copy-code" title="Copy code">Copy</button></div>' +
      '<pre><code class="hljs' + (lang ? ' language-' + escapeHtml(lang) : '') + '">' +
      highlight(token.content, lang) +
      '</code></pre></div>'
    );
  };
  md.renderer.rules.code_block = function (tokens, idx) {
    return md.renderer.rules.fence(tokens, idx);
  };

  // Tables scroll horizontally inside narrow sidebars.
  md.renderer.rules.table_open = function () {
    return '<div class="table-wrap"><table>';
  };
  md.renderer.rules.table_close = function () {
    return '</table></div>';
  };

  // Links open via the extension host (VS Code asks before opening external URLs).
  const defaultLinkOpen =
    md.renderer.rules.link_open ||
    function (tokens, idx, options, env, self) {
      return self.renderToken(tokens, idx, options);
    };
  md.renderer.rules.link_open = function (tokens, idx, options, env, self) {
    tokens[idx].attrSet('data-action', 'open-link');
    tokens[idx].attrSet('title', tokens[idx].attrGet('href') || '');
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  // `path/to/file.ext` or `path/to/file.ext:42` in inline code -> clickable file reference.
  const FILE_REF = /^(?:\.{0,2}\/)?[\w@.\-]+(?:[\\/][\w@.\-]+)*\.[A-Za-z0-9]{1,8}(?::(\d+)(?::\d+)?)?$/;
  md.renderer.rules.code_inline = function (tokens, idx) {
    const text = tokens[idx].content;
    const m = FILE_REF.exec(text);
    if (m && /[\\/]/.test(text.split(':')[0])) {
      const filePath = text.replace(/:\d+(?::\d+)?$/, '');
      return (
        '<code class="file-ref" data-action="open-file" data-path="' + escapeHtml(filePath) + '"' +
        (m[1] ? ' data-line="' + escapeHtml(m[1]) + '"' : '') +
        ' title="Open ' + escapeHtml(text) + '">' + escapeHtml(text) + '</code>'
      );
    }
    return '<code>' + escapeHtml(text) + '</code>';
  };

  /** Renders model markdown to safe HTML. Unclosed fences (mid-stream) render as code. */
  function render(text) {
    let src = String(text || '');
    const fences = (src.match(/^\s*(```|~~~)/gm) || []).length;
    if (fences % 2 === 1) src += '\n```';
    return md.render(src);
  }

  window.ZGMarkdown = { render, escapeHtml };
})();
