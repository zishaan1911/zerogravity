// Zerogravity Settings webview. All values live in VS Code user/workspace settings;
// this page only renders them and sends edits to the extension host.
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  /** Friendly titles; anything missing is derived from the key. */
  const TITLES = {
    'chat.defaultMode': 'Default Mode',
    'chat.sendShortcut': 'Send Shortcut',
    'chat.fontSize': 'Chat Font Size',
    enableCodeLens: 'CodeLens Actions',
    'statusBar.enabled': 'Status Bar Ticker',
    tier2Provider: 'Main Agent Provider',
    tier2Model: 'Main Agent Model',
    tier2Effort: 'Main Agent Effort',
    tier1Provider: 'Context AI Provider',
    tier1Model: 'Context AI Model',
    tier1Effort: 'Context AI Effort',
    toolExecutionPolicy: 'Command Execution',
    commandAllowlist: 'Allowed Commands',
    commandDenylist: 'Blocked Commands',
    internetAccess: 'Internet Access',
    browserDomainAllowlist: 'Allowed Domains',
    nonWorkspaceFileAccess: 'Files Outside Workspace',
    'context.includeRepoMap': 'Include Repo Map',
    'context.repoMapMaxTokens': 'Repo Map Token Limit',
    'context.strictLeanTools': 'Lean Tools Only',
    'budget.maxTokensPerTask': 'Per-Request Limit',
    'budget.maxTokensPerSession': 'Per-Conversation Limit',
    'budget.maxTokensPerDay': 'Daily Limit',
    'budget.warnAtPercent': 'Warn At (%)',
  };

  /** Friendly labels for enum values. */
  const ENUM_LABELS = {
    auto: 'Auto',
    'accept-edits': 'Accept edits',
    plan: 'Plan (read-only)',
    enter: 'Enter',
    ctrlEnter: 'Ctrl / Cmd + Enter',
    'claude-cli': 'Claude Code',
    'agy-cli': 'Antigravity',
    'request-review': 'Allowlist only',
    strict: 'Strict (allowlist only)',
    'always-proceed': 'Always proceed',
    ask: 'Ask (allowlist only)',
    allow: 'Allow',
    deny: 'Deny',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
  };

  const CATEGORY_ICONS = { general: '⚙', models: '✦', permissions: '⛨', context: '◧' };
  const SUBTITLES = {
    general: 'How the chat panel looks and behaves.',
    models: 'Which models run your conversations. The main agent handles requests; Context AI does cheap background work.',
    permissions: 'What agents may run and reach. Agents run headless, so anything not allowed is denied rather than asked.',
    context: 'What goes into each request, and hard token limits that stop runaway usage.',
    mcp: 'Extra tools for agents from Model Context Protocol servers.',
    rules: 'Instructions and reusable playbooks injected into agent prompts.',
    data: 'Conversation history and where Zerogravity keeps its data.',
    about: 'Version, environment and health checks.',
  };
  /** Model fields offer the catalog of the provider chosen in a sibling setting. */
  const MODEL_PROVIDER = { tier1Model: 'tier1Provider', tier2Model: 'tier2Provider' };

  const state = {
    schema: [],
    values: {},
    hasWorkspace: false,
    workspaceTrusted: true,
    catalog: null,
    version: '',
    scope: 'user',
    section: 'general',
    query: '',
    customizations: null,
    mcp: null,
    mcpTests: {},
    mcpFormOpen: null,
    diagnostics: null,
  };

  // ------------------------------------------------------------------ helpers

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function titleFor(key) {
    if (TITLES[key]) return TITLES[key];
    const last = key.split('.').pop() || key;
    return last.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
  }

  function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  let toastTimer;
  function toast(message, kind) {
    const t = $('toast');
    t.textContent = message;
    t.className = 'toast show' + (kind === 'error' ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast' + (kind === 'error' ? ' error' : ''); }, kind === 'error' ? 6000 : 2500);
  }

  /** Value shown for a key in the selected scope (falls back to the inherited value). */
  function shownValue(key) {
    const v = state.values[key];
    if (!v) return undefined;
    if (state.scope === 'workspace') {
      if (v.workspace !== undefined) return v.workspace;
      if (v.user !== undefined) return v.user;
      return v.default;
    }
    return v.user !== undefined ? v.user : v.default;
  }

  function scopeValue(key) {
    const v = state.values[key];
    return v ? (state.scope === 'workspace' ? v.workspace : v.user) : undefined;
  }

  function setValue(key, value) {
    vscode.postMessage({ type: 'set', key, value, scope: state.scope });
  }

  // ------------------------------------------------------------------ navigation

  function sections() {
    const fromSchema = state.schema.map((c) => ({ id: c.id, title: c.title, icon: CATEGORY_ICONS[c.id] || '•' }));
    return fromSchema.concat([
      { sep: true },
      { id: 'mcp', title: 'MCP Servers', icon: '⧉' },
      { id: 'rules', title: 'Rules & Skills', icon: '✎' },
      { id: 'data', title: 'Data & Privacy', icon: '⛁' },
      { id: 'about', title: 'About', icon: 'ⓘ' },
    ]);
  }

  function modifiedCount(categoryId) {
    const cat = state.schema.find((c) => c.id === categoryId);
    if (!cat) return 0;
    return cat.properties.filter((p) => scopeValue(p.key) !== undefined).length;
  }

  function renderNav() {
    const nav = $('nav');
    nav.textContent = '';
    for (const s of sections()) {
      if (s.sep) { nav.append(el('li', { class: 'nav-sep', role: 'presentation' })); continue; }
      const count = modifiedCount(s.id);
      const btn = el(
        'button',
        {
          type: 'button',
          role: 'tab',
          class: s.id === state.section && !state.query ? 'active' : '',
          'aria-selected': s.id === state.section && !state.query ? 'true' : 'false',
          onclick: () => navigate(s.id),
        },
        el('span', { class: 'nav-icon', 'aria-hidden': 'true', text: s.icon }),
        el('span', { text: s.title }),
        count > 0 ? el('span', { class: 'nav-count', title: count + ' changed in this scope', text: count }) : null
      );
      nav.append(el('li', {}, btn));
    }
  }

  function navigate(id) {
    state.section = id;
    state.query = '';
    $('search').value = '';
    vscode.setState({ section: id, scope: state.scope });
    if (id === 'rules') vscode.postMessage({ type: 'refreshCustomizations' });
    if (id === 'mcp') vscode.postMessage({ type: 'mcpList' });
    if (id === 'about') vscode.postMessage({ type: 'diagnostics' });
    render();
    $('content').scrollTop = 0;
  }

  // ------------------------------------------------------------------ setting rows

  function renderSetting(prop) {
    const key = prop.key;
    const value = shownValue(key);
    const own = scopeValue(key);
    const info = state.values[key] || {};
    const modified = own !== undefined;
    const overriddenInWorkspace = state.scope === 'user' && info.workspace !== undefined;

    const meta = el('div', { class: 'setting-meta' });
    if (overriddenInWorkspace) {
      meta.append(el('span', { class: 'pill override', title: 'The workspace value wins in this folder', text: 'Overridden in workspace' }));
    }
    if (state.scope === 'workspace' && !modified) {
      meta.append(el('span', { class: 'pill', text: info.user !== undefined ? 'Inherited from user' : 'Default' }));
    }
    if (modified && !same(own, info.default)) {
      meta.append(el('button', { type: 'button', class: 'reset-btn', onclick: () => vscode.postMessage({ type: 'reset', key, scope: state.scope }), text: 'Reset' }));
    } else if (modified) {
      meta.append(el('button', { type: 'button', class: 'reset-btn', onclick: () => vscode.postMessage({ type: 'reset', key, scope: state.scope }), text: 'Clear' }));
    }

    const row = el(
      'div',
      { class: 'setting' + (modified ? ' modified' : '') + (prop.type === 'array' ? ' wide' : ''), 'data-key': key },
      el(
        'div',
        {},
        el('div', { class: 'setting-title' }, highlight(titleFor(key)), el('span', { class: 'setting-key', text: 'zerogravity.' + key })),
        el('div', { class: 'setting-desc' }, highlight(prop.description || '')),
        meta.childNodes.length ? meta : null
      ),
      renderControl(prop, value)
    );
    return row;
  }

  function highlight(text) {
    const q = state.query.trim();
    if (!q) return document.createTextNode(text);
    const idx = text.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return document.createTextNode(text);
    const frag = document.createDocumentFragment();
    frag.append(text.slice(0, idx), el('mark', { text: text.slice(idx, idx + q.length) }), text.slice(idx + q.length));
    return frag;
  }

  function renderControl(prop, value) {
    const key = prop.key;
    const id = 'ctl-' + key.replace(/\W/g, '-');
    const wrap = el('div', { class: 'control' });

    if (prop.type === 'boolean') {
      const input = el('input', { type: 'checkbox', id, onchange: (e) => setValue(key, e.target.checked) });
      input.checked = !!value;
      wrap.append(
        el('label', { class: 'switch', for: id }, input, el('span', { class: 'track', 'aria-hidden': 'true' }), el('span', { class: 'state', text: value ? 'On' : 'Off' }))
      );
      return wrap;
    }

    if (prop.enum) {
      const select = el('select', { id, 'aria-label': titleFor(key), onchange: (e) => setValue(key, e.target.value) });
      prop.enum.forEach((opt) => {
        const o = el('option', { value: opt, text: ENUM_LABELS[opt] || opt });
        if (opt === value) o.selected = true;
        select.append(o);
      });
      wrap.append(select);
      const i = prop.enum.indexOf(value);
      if (prop.enumDescriptions && i >= 0) wrap.append(el('div', { class: 'option-desc', text: prop.enumDescriptions[i] }));
      return wrap;
    }

    if (prop.type === 'number') {
      const err = el('div', { class: 'field-error' });
      const input = el('input', {
        type: 'number',
        id,
        'aria-label': titleFor(key),
        min: prop.minimum,
        max: prop.maximum,
        step: Number.isInteger(prop.default) ? 1 : 0.5,
        value: value,
        onchange: (e) => {
          const n = Number(e.target.value);
          const bad =
            e.target.value === '' || !Number.isFinite(n) ||
            (prop.minimum !== undefined && n < prop.minimum) ||
            (prop.maximum !== undefined && n > prop.maximum);
          e.target.classList.toggle('invalid', bad);
          err.textContent = bad ? 'Enter a number between ' + prop.minimum + ' and ' + prop.maximum + '.' : '';
          if (!bad) setValue(key, n);
        },
      });
      wrap.append(input, err);
      if (prop.minimum !== undefined && prop.maximum !== undefined) {
        wrap.append(el('div', { class: 'option-desc', text: 'Default ' + Number(prop.default).toLocaleString() + ' · range ' + prop.minimum.toLocaleString() + '–' + prop.maximum.toLocaleString() }));
      }
      return wrap;
    }

    if (prop.type === 'array') {
      wrap.append(renderListEditor(key, Array.isArray(value) ? value : []));
      return wrap;
    }

    // string
    const listId = id + '-options';
    const input = el('input', {
      type: 'text',
      id,
      'aria-label': titleFor(key),
      value: value === undefined ? '' : value,
      spellcheck: 'false',
      list: MODEL_PROVIDER[key] ? listId : undefined,
      onchange: (e) => { if (e.target.value.trim()) setValue(key, e.target.value.trim()); },
    });
    wrap.append(input);
    if (MODEL_PROVIDER[key]) {
      const provider = shownValue(MODEL_PROVIDER[key]);
      const models = (state.catalog && state.catalog.models && state.catalog.models[provider]) || [];
      const dl = el('datalist', { id: listId });
      models.forEach((m) => dl.append(el('option', { value: m.id, text: m.label })));
      wrap.append(dl);
      wrap.append(el('div', { class: 'option-desc', text: models.length ? 'Type or pick from ' + models.length + ' known models.' : 'Model list unavailable: the daemon is not running.' }));
    }
    return wrap;
  }

  function renderListEditor(key, items) {
    const box = el('div', { class: 'list-editor' });
    if (items.length === 0) box.append(el('div', { class: 'empty', text: 'No entries.' }));
    items.forEach((item, i) => {
      box.append(
        el('div', { class: 'list-item' },
          el('span', { title: item, text: item }),
          el('button', {
            type: 'button', class: 'icon-x', title: 'Remove ' + item, 'aria-label': 'Remove ' + item,
            onclick: () => setValue(key, items.filter((_, j) => j !== i)),
          }, '×'))
      );
    });
    const input = el('input', { type: 'text', placeholder: 'Add entry…', 'aria-label': 'Add entry to ' + titleFor(key), spellcheck: 'false' });
    const err = el('div', { class: 'field-error' });
    const add = () => {
      const v = input.value.trim();
      if (!v) return;
      if (/[()"%,]/.test(v)) { err.textContent = 'These characters are not allowed: ( ) " % ,'; input.classList.add('invalid'); return; }
      if (items.includes(v)) { err.textContent = 'Already in the list.'; return; }
      setValue(key, items.concat([v]));
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    input.addEventListener('input', () => { err.textContent = ''; input.classList.remove('invalid'); });
    box.append(el('div', { class: 'list-add' }, input, el('button', { type: 'button', class: 'btn secondary', onclick: add, text: 'Add' })), err);
    return box;
  }

  // ------------------------------------------------------------------ pages

  function renderCategory(cat) {
    const page = $('page');
    page.append(...cat.properties.map(renderSetting));
  }

  function renderSearch() {
    const q = state.query.trim().toLowerCase();
    const page = $('page');
    let hits = 0;
    for (const cat of state.schema) {
      const matches = cat.properties.filter((p) =>
        [p.key, titleFor(p.key), p.description || ''].some((s) => s.toLowerCase().includes(q))
      );
      if (!matches.length) continue;
      hits += matches.length;
      page.append(el('div', { class: 'group-title', text: cat.title }), ...matches.map(renderSetting));
    }
    if (!hits) page.append(el('div', { class: 'search-empty', text: 'No settings match “' + state.query.trim() + '”.' }));
  }

  function customizationItem(entry, kind) {
    const sub =
      kind === 'rule'
        ? (entry.alwaysApply ? 'Always applied' : 'Applies to ' + (entry.globs || []).join(', ')) +
          (entry.estimatedTokens ? ' · ~' + entry.estimatedTokens + ' tokens' : '')
        : entry.description || '';
    return el('div', { class: 'item' },
      el('div', { class: 'item-main' },
        el('div', { class: 'item-name', text: entry.name }),
        el('div', { class: 'item-sub', title: sub, text: sub })),
      el('span', { class: 'badge' + (entry.scope === 'global' ? ' global' : ''), text: entry.scope === 'global' ? 'Global' : 'Workspace' }),
      entry.filePath
        ? el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'openCustomization', path: entry.filePath }), text: 'Open' })
        : null
    );
  }

  function scopeSelect(id) {
    const s = el('select', { id });
    s.append(el('option', { value: 'workspace', text: 'This workspace (.agents/)', disabled: !state.hasWorkspace }));
    s.append(el('option', { value: 'global', text: 'All workspaces (~/.zerogravity/)' }));
    s.value = state.hasWorkspace ? 'workspace' : 'global';
    return s;
  }

  function renderRules() {
    const page = $('page');
    const c = state.customizations;
    if (!c) { page.append(el('div', { class: 'empty', text: 'Loading…' })); return; }
    if (c.error) page.append(el('div', { class: 'card' }, el('div', { class: 'bad', text: c.error })));

    // Rules
    const ruleName = el('input', { type: 'text', id: 'rule-name', placeholder: 'e.g. testing-conventions', spellcheck: 'false' });
    const ruleScope = scopeSelect('rule-scope');
    const ruleApply = el('select', { id: 'rule-apply' }, el('option', { value: 'always', text: 'Always' }), el('option', { value: 'globs', text: 'Only for matching files' }));
    const ruleGlobs = el('input', { type: 'text', id: 'rule-globs', placeholder: 'e.g. **/*.test.ts, src/api/**', spellcheck: 'false', disabled: true });
    const ruleDesc = el('input', { type: 'text', id: 'rule-desc', placeholder: 'Optional one-line summary' });
    ruleApply.addEventListener('change', () => { ruleGlobs.disabled = ruleApply.value !== 'globs'; });

    page.append(
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {},
            el('h2', { text: 'Rules' }),
            el('p', { class: 'muted', text: 'Markdown instructions added to agent prompts: always, or only when matching files are attached.' })),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'openFolder', scope: state.hasWorkspace ? 'workspace' : 'global', kind: 'rules' }), text: 'Open folder' }))),
        el('div', { class: 'item-list' },
          (c.rules || []).length ? c.rules.map((r) => customizationItem(r, 'rule')) : el('div', { class: 'empty', text: 'No rules yet.' })),
        el('details', { class: 'new-item' },
          el('summary', { text: '+ New rule' }),
          el('div', { class: 'form' },
            el('label', { for: 'rule-name', text: 'Name' }), ruleName,
            el('label', { for: 'rule-scope', text: 'Save to' }), ruleScope,
            el('label', { for: 'rule-apply', text: 'Apply' }), ruleApply,
            el('label', { for: 'rule-globs', text: 'File patterns' }), ruleGlobs,
            el('label', { for: 'rule-desc', text: 'Description' }), ruleDesc,
            el('div', { class: 'form-actions' },
              el('button', {
                type: 'button', class: 'btn',
                onclick: () => vscode.postMessage({
                  type: 'createRule', name: ruleName.value, scope: ruleScope.value,
                  globs: ruleApply.value === 'globs' ? ruleGlobs.value : '', description: ruleDesc.value,
                }),
                text: 'Create rule',
              }))))
      )
    );

    // Skills
    const skillName = el('input', { type: 'text', id: 'skill-name', placeholder: 'e.g. release-checklist', spellcheck: 'false' });
    const skillScope = scopeSelect('skill-scope');
    const skillDesc = el('input', { type: 'text', id: 'skill-desc', placeholder: 'When should an agent use this skill?' });
    page.append(
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {},
            el('h2', { text: 'Skills' }),
            el('p', { class: 'muted', text: 'Reusable playbooks. Agents see each skill’s name and description, and load the full SKILL.md only when needed.' })),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'openFolder', scope: state.hasWorkspace ? 'workspace' : 'global', kind: 'skills' }), text: 'Open folder' }))),
        el('div', { class: 'item-list' },
          (c.skills || []).length ? c.skills.map((s) => customizationItem(s, 'skill')) : el('div', { class: 'empty', text: 'No skills yet.' })),
        el('details', { class: 'new-item' },
          el('summary', { text: '+ New skill' }),
          el('div', { class: 'form' },
            el('label', { for: 'skill-name', text: 'Name' }), skillName,
            el('label', { for: 'skill-scope', text: 'Save to' }), skillScope,
            el('label', { for: 'skill-desc', text: 'Description' }), skillDesc,
            el('div', { class: 'form-actions' },
              el('button', {
                type: 'button', class: 'btn',
                onclick: () => vscode.postMessage({ type: 'createSkill', name: skillName.value, scope: skillScope.value, description: skillDesc.value }),
                text: 'Create skill',
              }))))
      )
    );
    if (state.hasWorkspace && !state.workspaceTrusted) {
      page.append(el('p', { class: 'muted', text: 'This workspace is in Restricted Mode: review its .agents/ rules before trusting it, since they are sent to agents.' }));
    }
  }

  function renderData() {
    const page = $('page');
    page.append(
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {},
            el('h2', { text: 'Conversation history' }),
            el('p', { class: 'muted', text: 'Stored locally in .zerogravity/ledger.db inside this workspace. Token usage records are kept for budget tracking.' })),
          el('button', { type: 'button', class: 'btn danger', onclick: () => vscode.postMessage({ type: 'clearHistory' }), text: 'Delete all history…' }))),
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {},
            el('h2', { text: 'Settings files' }),
            el('p', { class: 'muted', text: 'Every option on these pages is a normal VS Code setting, so you can also edit or sync them as JSON.' }))),
        el('div', { class: 'btn-row' },
          el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'openSettingsJson', scope: 'user' }), text: 'Open user settings.json' }),
          el('button', { type: 'button', class: 'btn secondary', disabled: !state.hasWorkspace, onclick: () => vscode.postMessage({ type: 'openSettingsJson', scope: 'workspace' }), text: 'Open workspace settings.json' }),
          el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'openNativeSettings' }), text: 'Show in VS Code Settings' })))
    );
  }

  function renderAbout() {
    const page = $('page');
    const d = state.diagnostics;
    const row = (label, value, ok) => [
      el('dt', { text: label }),
      el('dd', { class: ok === undefined ? '' : ok ? 'ok' : 'bad', text: value }),
    ];
    page.append(
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {}, el('h2', { text: 'Zerogravity ' + state.version }), el('p', { class: 'muted', text: 'Token-minimal AI IDE engine for Claude Code CLI and Antigravity CLI.' })),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'btn secondary', onclick: () => { state.diagnostics = null; render(); vscode.postMessage({ type: 'diagnostics' }); }, text: 'Re-check' }),
            el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'showLogs' }), text: 'Show logs' }))),
        d
          ? el('dl', { class: 'kv' },
              row('Daemon', d.daemon, d.daemon.startsWith('running')),
              row('Claude Code CLI', d.claude, d.claude !== 'not found'),
              row('Antigravity CLI', d.agy, d.agy !== 'not found'),
              row('Workspace', d.workspace),
              row('Workspace trusted', d.workspaceTrusted ? 'yes' : 'no (Restricted Mode)', d.workspaceTrusted),
              row('Data folder', d.dataFolder),
              row('Runtime', d.node + ' · ' + d.platform))
          : el('div', { class: 'empty', text: 'Checking…' }))
    );
  }

  // ------------------------------------------------------------------ MCP servers

  function parseLines(text) {
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }

  /** "KEY=value" (env) or "Name: value" (headers) lines → object. */
  function parsePairs(text, sep, what) {
    const out = {};
    for (const line of parseLines(text)) {
      const i = line.indexOf(sep);
      if (i <= 0) throw new Error(what + ' lines must look like NAME' + sep + 'value: ' + line);
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  }

  function serverStatus(s) {
    if (s.error) return { cls: 'bad', text: 'Invalid' };
    if (!s.enabled) return { cls: '', text: 'Disabled' };
    if (!s.approved) return { cls: 'warn', text: 'Needs approval' };
    return { cls: 'ok', text: 'Ready' };
  }

  function renderTestResult(name) {
    const r = state.mcpTests[name];
    if (!r) return null;
    if (r.pending) return el('div', { class: 'test-result muted', text: 'Connecting…' });
    if (!r.ok) {
      return el('div', { class: 'test-result' },
        el('div', { class: 'bad', text: 'Failed: ' + (r.error || 'unknown error') }),
        r.stderr ? el('pre', { class: 'stderr', text: r.stderr }) : null);
    }
    return el('div', { class: 'test-result' },
      el('div', { class: 'ok', text: 'Connected' + (r.serverName ? ' to ' + r.serverName + (r.serverVersion ? ' ' + r.serverVersion : '') : '') +
        ' in ' + r.durationMs + ' ms · ' + r.tools.length + ' tool' + (r.tools.length === 1 ? '' : 's') }),
      r.tools.length
        ? el('ul', { class: 'tool-list' }, r.tools.map((t) => el('li', {}, el('code', { text: t.name }), t.description ? ' — ' + t.description : '')))
        : null);
  }

  function serverItem(s) {
    const status = serverStatus(s);
    const target = s.transport === 'stdio' ? [s.command || ''].concat(s.args || []).join(' ') : s.url || '';
    const send = (type, extra) => vscode.postMessage(Object.assign({ type, name: s.name, scope: s.scope }, extra || {}));
    const runnable = !s.error && s.approved;
    return el('div', { class: 'item mcp-item' },
      el('div', { class: 'item-main' },
        el('div', { class: 'item-name' },
          s.name,
          ' ',
          el('span', { class: 'pill' + (status.cls ? ' ' + status.cls : ''), text: status.text }),
          ' ',
          el('span', { class: 'pill', text: s.transport })),
        el('div', { class: 'item-sub mono', title: target, text: s.error || target }),
        s.description ? el('div', { class: 'item-sub', text: s.description }) : null,
        s.overridesGlobal ? el('div', { class: 'item-sub', text: 'Replaces the global server with the same name in this workspace.' }) : null,
        s.allowedTools ? el('div', { class: 'item-sub', text: 'Allowed tools: ' + s.allowedTools.join(', ') }) : null,
        renderTestResult(s.name)),
      el('span', { class: 'badge' + (s.scope === 'global' ? ' global' : ''), text: s.scope === 'global' ? 'Global' : 'Workspace' }),
      el('div', { class: 'btn-row tight' },
        !s.error && !s.approved
          ? el('button', { type: 'button', class: 'btn', onclick: () => send('mcpApprove'), text: 'Approve…' })
          : null,
        el('button', {
          type: 'button', class: 'btn secondary', disabled: !runnable,
          title: runnable ? 'Start the server and list its tools' : 'Approve it first',
          onclick: () => { state.mcpTests[s.name] = { pending: true }; render(); send('mcpTest'); },
          text: 'Test',
        }),
        !s.error
          ? el('button', { type: 'button', class: 'btn secondary', onclick: () => send('mcpToggle', { enabled: !s.enabled }), text: s.enabled ? 'Disable' : 'Enable' })
          : null,
        s.scope === 'workspace' && s.approved && !s.error
          ? el('button', { type: 'button', class: 'icon-x', title: 'Revoke approval', 'aria-label': 'Revoke approval for ' + s.name, onclick: () => send('mcpRevoke'), text: '⊘' })
          : null,
        el('button', { type: 'button', class: 'icon-x', title: 'Remove ' + s.name, 'aria-label': 'Remove ' + s.name, onclick: () => send('mcpRemove'), text: '×' })));
  }

  function renderAddServerForm() {
    if (state.mcpAddForm) return state.mcpAddForm;
    const f = {};
    const field = (id, node) => { f[id] = node; node.id = 'mcp-' + id; return node; };
    const name = field('name', el('input', { type: 'text', placeholder: 'e.g. github', spellcheck: 'false' }));
    const scope = field('scope', scopeSelect('mcp-scope-sel'));
    const type = field('type', el('select', {},
      el('option', { value: 'stdio', text: 'Local command (stdio)' }),
      el('option', { value: 'http', text: 'Remote (streamable HTTP)' }),
      el('option', { value: 'sse', text: 'Remote (SSE, legacy)' })));
    const command = field('command', el('input', { type: 'text', placeholder: 'e.g. npx', spellcheck: 'false' }));
    const args = field('args', el('textarea', { rows: 3, placeholder: 'One argument per line, e.g.\n-y\n@modelcontextprotocol/server-github', spellcheck: 'false' }));
    const env = field('env', el('textarea', { rows: 2, placeholder: 'KEY=value per line. Use ${VAR} to read from your environment.', spellcheck: 'false' }));
    const url = field('url', el('input', { type: 'text', placeholder: 'https://example.com/mcp', spellcheck: 'false' }));
    const headers = field('headers', el('textarea', { rows: 2, placeholder: 'Header: value per line, e.g.\nAuthorization: Bearer ${API_TOKEN}', spellcheck: 'false' }));
    const desc = field('desc', el('input', { type: 'text', placeholder: 'Optional: what it’s for (shown to agents)' }));
    const tools = field('tools', el('input', { type: 'text', placeholder: 'Blank = all tools. Or: create_issue, search', spellcheck: 'false' }));
    const err = el('div', { class: 'field-error full' });

    const stdioRows = [];
    const remoteRows = [];
    const row = (label, node, bucket) => {
      const l = el('label', { for: node.id, text: label });
      if (bucket) bucket.push(l, node);
      return [l, node];
    };
    const sync = () => {
      const stdio = type.value === 'stdio';
      stdioRows.forEach((n) => { n.hidden = !stdio; });
      remoteRows.forEach((n) => { n.hidden = stdio; });
    };
    type.addEventListener('change', sync);

    const submit = () => {
      err.textContent = '';
      try {
        const server = { type: type.value };
        if (type.value === 'stdio') {
          if (!command.value.trim()) throw new Error('Enter the command that starts the server.');
          server.command = command.value.trim();
          const a = parseLines(args.value);
          if (a.length) server.args = a;
          const e = parsePairs(env.value, '=', 'Environment');
          if (Object.keys(e).length) server.env = e;
        } else {
          if (!url.value.trim()) throw new Error('Enter the server URL.');
          server.url = url.value.trim();
          const h = parsePairs(headers.value, ':', 'Header');
          if (Object.keys(h).length) server.headers = h;
        }
        if (desc.value.trim()) server.description = desc.value.trim();
        const t = tools.value.split(',').map((x) => x.trim()).filter(Boolean);
        if (t.length) server.allowedTools = t;
        vscode.postMessage({ type: 'mcpAdd', scope: scope.value, name: name.value.trim(), server });
      } catch (e) {
        err.textContent = e.message;
      }
    };

    const form = el('div', { class: 'form' },
      row('Name', name), row('Save to', scope), row('Type', type),
      row('Command', command, stdioRows), row('Arguments', args, stdioRows), row('Environment', env, stdioRows),
      row('URL', url, remoteRows), row('Headers', headers, remoteRows),
      row('Description', desc), row('Allowed tools', tools),
      err,
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: submit, text: 'Add server' })));
    sync();
    state.mcpAddForm = form;
    return form;
  }

  /** Accepts `{ "mcpServers": {...} }`, `{ "name": {...} }` or Claude's `claude mcp add-json` shape. */
  function renderPasteForm() {
    if (state.mcpPasteForm) return state.mcpPasteForm;
    const box = el('textarea', { id: 'mcp-json', rows: 7, class: 'mono', spellcheck: 'false',
      placeholder: '{\n  "mcpServers": {\n    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }\n  }\n}' });
    const scope = scopeSelect('mcp-json-scope');
    const err = el('div', { class: 'field-error' });
    const submit = () => {
      err.textContent = '';
      let data;
      try { data = JSON.parse(box.value); } catch (e) { err.textContent = 'Not valid JSON: ' + e.message; return; }
      const servers = data && typeof data === 'object' && data.mcpServers ? data.mcpServers : data;
      const entries = servers && typeof servers === 'object' && !Array.isArray(servers) ? Object.entries(servers) : [];
      if (!entries.length || entries.some(([, v]) => !v || typeof v !== 'object')) {
        err.textContent = 'Expected an object of servers, like { "name": { "command": … } }.';
        return;
      }
      for (const [n, server] of entries) vscode.postMessage({ type: 'mcpAdd', scope: scope.value, name: n, server });
    };
    state.mcpPasteForm = el('div', { class: 'form' },
      el('label', { for: 'mcp-json', text: 'JSON' }), box,
      el('label', { for: 'mcp-json-scope', text: 'Save to' }), scope,
      el('div', { class: 'full' }, err),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: submit, text: 'Import' })));
    return state.mcpPasteForm;
  }

  function renderMcp() {
    const page = $('page');
    const m = state.mcp;

    const leanOn = shownValue('context.leanTools') !== false;
    const leanAvailable = !m || !m.leanTools || m.leanTools.available;
    const leanToggle = el('input', { type: 'checkbox', id: 'mcp-lean', disabled: !leanAvailable,
      onchange: (e) => vscode.postMessage({ type: 'set', key: 'context.leanTools', value: e.target.checked, scope: 'user' }) });
    leanToggle.checked = leanOn;
    page.append(
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {},
            el('h2', {}, 'Zerogravity lean tools ', el('span', { class: 'pill', text: 'Built in' })),
            el('p', { class: 'muted', text: leanAvailable
              ? 'Outline-first reads, count-first search, fuzzy patching and condensed command output. Patching needs a mode that allows edits; running commands needs Command Execution set to always proceed.'
              : 'The bundled server could not be found in this installation.' })),
          el('label', { class: 'switch', for: 'mcp-lean' }, leanToggle, el('span', { class: 'track', 'aria-hidden': 'true' }), el('span', { class: 'state', text: leanOn ? 'On' : 'Off' }))))
    );

    if (!m) { page.append(el('div', { class: 'empty', text: 'Loading…' })); return; }
    if (m.error) { page.append(el('div', { class: 'card' }, el('div', { class: 'bad', text: m.error }))); return; }

    const servers = m.servers || [];
    const pending = servers.filter((s) => !s.error && s.enabled && !s.approved).length;
    page.append(
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('div', {},
            el('h2', { text: 'Your servers' }),
            el('p', { class: 'muted', text: 'Added to every Claude Code request, on top of servers in your own Claude config. Agents may call their tools without asking, unless you list specific allowed tools. Antigravity manages its servers itself (agy mcp).' })),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'btn secondary', onclick: () => vscode.postMessage({ type: 'mcpOpenFile', scope: 'global' }), text: 'Edit global JSON' }),
            el('button', { type: 'button', class: 'btn secondary', disabled: !m.hasWorkspace, onclick: () => vscode.postMessage({ type: 'mcpOpenFile', scope: 'workspace' }), text: 'Edit workspace JSON' }))),
        (m.errors || []).map((e) => el('div', { class: 'bad file-error', text: e })),
        pending ? el('div', { class: 'notice', text: pending + ' workspace server' + (pending === 1 ? '' : 's') + ' came with this project and won’t run until you approve ' + (pending === 1 ? 'it' : 'them') + '.' }) : null,
        el('div', { class: 'item-list' },
          servers.length ? servers.map(serverItem) : el('div', { class: 'empty', text: 'No MCP servers yet. Add one below, or paste a config from Claude, Cursor or another tool.' })),
        el('details', { class: 'new-item', id: 'mcp-add', open: state.mcpFormOpen === 'add' },
          el('summary', { onclick: () => { state.mcpFormOpen = state.mcpFormOpen === 'add' ? null : 'add'; }, text: '+ Add server' }),
          renderAddServerForm()),
        el('details', { class: 'new-item', id: 'mcp-paste', open: state.mcpFormOpen === 'paste' },
          el('summary', { onclick: () => { state.mcpFormOpen = state.mcpFormOpen === 'paste' ? null : 'paste'; }, text: '+ Paste JSON config' }),
          renderPasteForm()))
    );
  }

  // ------------------------------------------------------------------ render

  function render() {
    renderNav();
    const page = $('page');
    page.textContent = '';

    const wsTab = document.querySelector('.scope-tab[data-scope="workspace"]');
    wsTab.disabled = !state.hasWorkspace;
    wsTab.title = state.hasWorkspace ? 'Settings saved in this folder (.vscode/settings.json)' : 'Open a folder to use workspace settings';
    document.querySelectorAll('.scope-tab').forEach((t) => {
      const on = t.getAttribute('data-scope') === state.scope;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    const schemaSection = state.schema.find((c) => c.id === state.section);
    const custom = ['mcp', 'rules', 'data', 'about'].includes(state.section);
    $('scope-tabs').style.visibility = custom && !state.query ? 'hidden' : 'visible';
    $('scope-note').textContent =
      custom && !state.query
        ? ''
        : state.scope === 'workspace'
          ? 'Workspace settings apply only to this folder and override your user settings.'
          : 'User settings apply to every folder you open.';

    if (state.query.trim()) {
      $('page-title').textContent = 'Search results';
      $('page-sub').textContent = '';
      renderSearch();
      return;
    }
    const meta = sections().find((s) => s.id === state.section) || {};
    $('page-title').textContent = meta.title || 'Settings';
    $('page-sub').textContent = SUBTITLES[state.section] || '';
    if (schemaSection) renderCategory(schemaSection);
    else if (state.section === 'rules') renderRules();
    else if (state.section === 'data') renderData();
    else if (state.section === 'about') renderAbout();
    else if (state.section === 'mcp') renderMcp();
  }

  /** Re-render while keeping keyboard focus on the same control. */
  function renderKeepingFocus() {
    const active = document.activeElement;
    const id = active && active.id;
    const scroll = $('content').scrollTop;
    render();
    $('content').scrollTop = scroll;
    if (id && $(id)) $(id).focus();
  }

  // ------------------------------------------------------------------ events

  $('search').addEventListener('input', (e) => {
    state.query = e.target.value;
    render();
  });
  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.target.value = ''; state.query = ''; render(); }
  });
  document.querySelectorAll('.scope-tab').forEach((t) =>
    t.addEventListener('click', () => {
      if (t.disabled) return;
      state.scope = t.getAttribute('data-scope');
      vscode.setState({ section: state.section, scope: state.scope });
      render();
    })
  );
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('search').focus(); $('search').select(); }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'state': {
        state.schema = msg.schema || [];
        state.values = msg.values || {};
        state.hasWorkspace = !!msg.hasWorkspace;
        state.workspaceTrusted = msg.workspaceTrusted !== false;
        state.catalog = msg.catalog || null;
        state.version = msg.version || '';
        if (!state.hasWorkspace) state.scope = 'user';
        navigate(msg.section || state.section);
        break;
      }
      case 'values':
        state.values = msg.values || {};
        renderKeepingFocus();
        break;
      case 'mcp':
        state.mcp = msg;
        if (state.section === 'mcp' && !state.query) renderKeepingFocus();
        break;
      case 'mcpTest':
        state.mcpTests[msg.name] = msg.result;
        if (state.section === 'mcp' && !state.query) renderKeepingFocus();
        break;
      case 'mcpAdded':
        state.mcpFormOpen = null;
        state.mcpAddForm = null;
        state.mcpPasteForm = null;
        break;
      case 'customizations':
        state.customizations = msg;
        if (state.section === 'rules' && !state.query) renderKeepingFocus();
        break;
      case 'diagnostics':
        state.diagnostics = msg.diagnostics;
        if (state.section === 'about' && !state.query) render();
        break;
      case 'navigate':
        navigate(msg.section);
        break;
      case 'toast':
        toast(msg.message, msg.kind);
        break;
    }
  });

  const saved = vscode.getState();
  if (saved) {
    state.section = saved.section || state.section;
    state.scope = saved.scope || state.scope;
  }
  vscode.postMessage({ type: 'ready' });
})();
