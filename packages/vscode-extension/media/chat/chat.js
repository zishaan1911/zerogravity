  const vscode = acquireVsCodeApi();
  const attached = [];
  let allSessions = [];
  let activeSessionId = '';
  let activeProvider = 'agy-cli';
  let activeModelId = 'gemini-4-neon-medium';
  let activeEffort = 'medium';
  let activeMode = 'auto';
  let browsingProvider = 'agy-cli';
  let expandedFamily = null;
  let activeAssistantBody = null;
  let activeAssistantMeta = null;
  let activeWorkingEl = null;
  let streamedText = '';
  let catalog = {
    models: {
      'claude-cli': [{ id: 'sonnet', label: 'Claude Sonnet (Latest Alias)' }],
      'agy-cli': [{ id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' }],
    },
    slashCommands: { 'claude-cli': [], 'agy-cli': [] },
  };
  let slashIdx = 0;

  const CLAUDE_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="#D97757" xmlns="http://www.w3.org/2000/svg"><path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>';
  const GEMINI_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="gemClip"><path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81Z"/></clipPath></defs><g clip-path="url(#gemClip)"><rect x="0" y="0" width="12" height="12" fill="#EA4335"/><rect x="12" y="0" width="12" height="12" fill="#4285F4"/><rect x="0" y="12" width="12" height="12" fill="#FBBC05"/><rect x="12" y="12" width="12" height="12" fill="#34A853"/></g></svg>';

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function renderMarkdown(raw) {
    return window.ZGMarkdown.render(raw);
  }

  // Re-render streamed markdown at most once per animation frame (and keep the
  // view pinned to the bottom only if the user hasn't scrolled up to read).
  let pendingRender = null;
  function scheduleStreamRender() {
    if (pendingRender) return;
    pendingRender = requestAnimationFrame(() => {
      pendingRender = null;
      if (!activeAssistantBody) return;
      const stream = $('stream');
      const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
      activeAssistantBody.innerHTML = renderMarkdown(streamedText);
      if (atBottom) stream.scrollTop = stream.scrollHeight;
    });
  }

  // Delegated actions inside rendered markdown (code copy, links, file references).
  $('stream').addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.getAttribute('data-action');
    if (action === 'copy-code') {
      const code = el.closest('.code-block').querySelector('code');
      vscode.postMessage({ type: 'copyText', text: code ? code.textContent : '' });
      el.textContent = 'Copied';
      setTimeout(() => { el.textContent = 'Copy'; }, 1200);
    } else if (action === 'open-link') {
      e.preventDefault();
      vscode.postMessage({ type: 'openLink', href: el.getAttribute('href') });
    } else if (action === 'open-file') {
      vscode.postMessage({ type: 'openFile', path: el.getAttribute('data-path'), line: Number(el.getAttribute('data-line')) || undefined });
    }
  });

  function closeMenus() {
    ['menu-slash', 'menu-model', 'menu-attach', 'menu-usage'].forEach((id) => $(id).classList.remove('open'));
    $('mm-flyout').classList.remove('open');
  }

  function fillModelSelect(selectEl, provider, preferredId) {
    const items = catalog.models[provider] || [];
    selectEl.innerHTML = '';
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      selectEl.appendChild(opt);
    }
    if (preferredId && items.some((i) => i.id === preferredId)) {
      selectEl.value = preferredId;
    } else if (preferredId) {
      // A model from settings that the catalog doesn't list: keep it rather than silently swapping.
      const opt = document.createElement('option');
      opt.value = preferredId;
      opt.textContent = preferredId + ' (custom)';
      selectEl.insertBefore(opt, selectEl.firstChild);
      selectEl.value = preferredId;
    } else if (items.length > 0) {
      selectEl.value = items[0].id;
    }
  }

  function groupModelsByFamily(items) {
    const map = new Map();
    for (const item of items) {
      const m = item.label.match(/^(.+?)\s*\(([^)]+)\)$/);
      const family = m ? m[1].trim() : item.label;
      const variant = m ? m[2].trim() : 'Default';
      if (!map.has(family)) map.set(family, []);
      map.get(family).push({ id: item.id, label: item.label, variant });
    }
    return Array.from(map.entries()).map(([family, variants]) => ({ family, variants }));
  }

  function showFlyout(grp, rowEl) {
    const fly = $('mm-flyout');
    if (grp.variants.length <= 1) {
      fly.classList.remove('open');
      return;
    }
    fly.innerHTML = '';
    for (const v of grp.variants) {
      const btn = document.createElement('button');
      const isAct = v.id === activeModelId && browsingProvider === activeProvider;
      btn.className = 'mm-fly-item' + (isAct ? ' active' : '');
      btn.innerHTML = '<span>' + escapeHtml(v.variant) + '</span><span>' + (isAct ? '✓' : '') + '</span>';
      btn.onclick = (e) => {
        e.stopPropagation();
        selectModel(browsingProvider, v.id);
        closeMenus();
      };
      fly.appendChild(btn);
    }
    fly.style.top = Math.max(6, rowEl.offsetTop) + 'px';
    fly.classList.add('open');
  }

  function renderModelMenu() {
    $('tab-agy').classList.toggle('active', browsingProvider === 'agy-cli');
    $('tab-claude').classList.toggle('active', browsingProvider === 'claude-cli');
    $('mm-flyout').classList.remove('open');

    const items = catalog.models[browsingProvider] || [];
    const groups = groupModelsByFamily(items);
    const listEl = $('mm-list');
    listEl.innerHTML = '';

    for (const grp of groups) {
      const activeInGroup = grp.variants.find((v) => v.id === activeModelId && browsingProvider === activeProvider);
      const defaultVar = activeInGroup || grp.variants.find((v) => /medium/i.test(v.variant)) || grp.variants[0];
      const isClaude = browsingProvider === 'claude-cli' || grp.family.toLowerCase().includes('claude');
      const isOrch = grp.family.toLowerCase().includes('orchestrator');

      const row = document.createElement('div');
      row.className = 'mm-row' + (activeInGroup ? ' selected' : '');
      row.innerHTML =
        '<div class="mm-row-left">' +
          '<span class="mm-icon">' + (isOrch ? '' : isClaude ? CLAUDE_SVG : GEMINI_SVG) + '</span>' +
          '<span class="mm-name">' + escapeHtml(grp.family) + '</span>' +
          '<span class="mm-variant">' + escapeHtml(defaultVar.variant) + '</span>' +
        '</div>' +
        '<span class="mm-right">' + (activeInGroup ? '✓' : '›') + '</span>';

      row.onmouseenter = () => showFlyout(grp, row);
      row.onclick = () => {
        selectModel(browsingProvider, defaultVar.id);
        closeMenus();
      };
      listEl.appendChild(row);
    }
  }

  function selectModel(provider, modelId) {
    activeProvider = provider;
    browsingProvider = provider;
    activeModelId = modelId;
    const effMatch = modelId.match(/-(low|medium|high|xhigh)$/i);
    if (effMatch) activeEffort = effMatch[1].toLowerCase();
    syncModelTrigger();
  }

  function setPrimaryProvider(provider, preferredModel) {
    activeProvider = provider;
    browsingProvider = provider;
    const items = catalog.models[provider] || [];
    if (preferredModel && items.some((i) => i.id === preferredModel)) {
      activeModelId = preferredModel;
    } else if (items.length > 0) {
      const med = items.find((i) => i.id.includes('neon-medium')) || items[0];
      activeModelId = med.id;
    }
    syncModelTrigger();
    renderModelMenu();
  }

  function syncModelTrigger() {
    const items = catalog.models[activeProvider] || [];
    const found = items.find((i) => i.id === activeModelId);
    const label = found ? found.label : activeModelId;
    const m = label.match(/^(.+?)\s*\(([^)]+)\)$/);
    const family = m ? m[1].trim() : label;
    const variant = m ? m[2].trim() : '';

    const isClaudeModel = activeProvider === 'claude-cli' || activeModelId.toLowerCase().includes('claude');
    $('provider-logo').innerHTML = isClaudeModel ? CLAUDE_SVG : GEMINI_SVG;
    $('lbl-model').textContent = family;
    $('lbl-variant').textContent = variant;
  }

  function renderSlashMenu(filterQuery = '') {
    const cmds = (catalog.slashCommands[activeProvider] || []).filter((c) =>
      !filterQuery || c.command.toLowerCase().includes(filterQuery.toLowerCase())
    );
    $('slash-header').textContent =
      (activeProvider === 'agy-cli' ? 'Antigravity (agy)' : 'Claude Code') + ' Native Slash Commands';
    const list = $('slash-list');
    list.innerHTML = '';
    if (cmds.length === 0) {
      $('menu-slash').classList.remove('open');
      return;
    }
    slashIdx = Math.min(slashIdx, cmds.length - 1);
    cmds.forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'slash-row' + (i === slashIdx ? ' selected' : '');
      row.innerHTML = '<span class="slash-cmd">' + escapeHtml(c.command) + '</span><span class="slash-desc">' + escapeHtml(c.description) + '</span>';
      row.onclick = () => selectSlashCommand(c.command);
      list.appendChild(row);
    });
    $('menu-slash').classList.add('open');
  }

  function selectSlashCommand(cmd) {
    closeMenus();
    if (cmd === '/clear') {
      $('prompt').value = '';
      vscode.postMessage({ type: 'newSession' });
      return;
    }
    if (cmd === '/usage' && activeProvider === 'agy-cli') {
      $('prompt').value = '';
      vscode.postMessage({ type: 'probeAgy' });
      return;
    }
    $('prompt').value = cmd + ' ';
    $('prompt').focus();
  }

  function appendUserMsg(text) {
    const empty = $('empty-state');
    if (empty) empty.remove();
    const div = document.createElement('div');
    div.className = 'msg-user';
    div.textContent = text;
    $('stream').appendChild(div);
    $('stream').scrollTop = $('stream').scrollHeight;
  }

  function appendAssistantMsg(text, metaText = '', savedTokens = 0, workingLabel = '') {
    const empty = $('empty-state');
    if (empty) empty.remove();
    const wrap = document.createElement('div');
    wrap.className = 'msg-assistant';

    const working = document.createElement('div');
    working.className = 'working-status' + (workingLabel ? '' : ' hidden');
    working.textContent = workingLabel;

    const body = document.createElement('div');
    body.className = 'md-body';
    if (text) body.innerHTML = renderMarkdown(text);

    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    actions.innerHTML =
      '<button class="icon-btn" title="Copy response"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>' +
      '<button class="icon-btn" title="Restore checkpoint"><svg viewBox="0 0 24 24"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg></button>' +
      '<span class="meta-text"></span><span class="saved-tag"></span>';
    actions.children[0].onclick = () => vscode.postMessage({ type: 'copyText', text: body.textContent || '' });
    actions.children[1].onclick = () => vscode.postMessage({ type: 'restoreCheckpoint' });
    actions.querySelector('.meta-text').textContent = metaText || 'just now';
    if (savedTokens > 0) actions.querySelector('.saved-tag').textContent = '· saved ' + savedTokens + 't';

    wrap.appendChild(working);
    wrap.appendChild(body);
    wrap.appendChild(actions);
    $('stream').appendChild(wrap);
    $('stream').scrollTop = $('stream').scrollHeight;
    return { body, actions, working };
  }

  function renderChips() {
    const el = $('chips');
    el.innerHTML = '';
    attached.forEach((f, idx) => {
      const span = document.createElement('span');
      span.className = 'chip';
      const range = f.startLine ? ':' + f.startLine + '-' + f.endLine : '';
      span.innerHTML = '<span>@' + escapeHtml(f.filePath + range) + '</span><span class="x">×</span>';
      span.querySelector('.x').onclick = () => { attached.splice(idx, 1); renderChips(); };
      el.appendChild(span);
    });
  }

  function renderSessions(filterText = '') {
    const list = $('session-list');
    list.innerHTML = '';
    const q = filterText.trim().toLowerCase();
    const filtered = allSessions.filter((s) => !q || String(s.title).toLowerCase().includes(q));
    if (filtered.length === 0) {
      list.innerHTML = '<div class="session-sub" style="padding:4px;">No saved sessions.</div>';
      return;
    }
    for (const s of filtered) {
      const row = document.createElement('div');
      row.className = 'session-row' + (s.id === activeSessionId ? ' active' : '');
      row.innerHTML =
        '<div class="session-info"><div class="session-name"></div><div class="session-sub">' +
        escapeHtml(s.model) + ' · ' + escapeHtml(s.messageCount) + ' msgs</div></div>' +
        '<button class="icon-btn" title="Delete">×</button>';
      row.querySelector('.session-name').textContent = s.title;
      row.querySelector('.session-info').onclick = () => vscode.postMessage({ type: 'loadSession', sessionId: s.id });
      row.querySelector('.icon-btn').onclick = (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'deleteSession', sessionId: s.id });
      };
      list.appendChild(row);
    }
  }

  function buildPayload(explicitTask) {
    return {
      userTask: (explicitTask !== undefined ? explicitTask : $('prompt').value.trim()) || '(preview context)',
      tier: 'tier2-frontier',
      providerOverride: activeProvider,
      modelOverride: activeModelId,
      effortOverride: activeEffort,
      mode: activeMode,
      includeRepoMap: $('ctx-repomap').value === 'on',
      repoMapMaxTokens: repoMapMaxTokens,
      attachedFiles: attached,
    };
  }

  function triggerSend() {
    const text = $('prompt').value.trim();
    if (!text) return;
    closeMenus();
    if (text === '/clear') { $('prompt').value = ''; vscode.postMessage({ type: 'newSession' }); return; }
    const payload = buildPayload(text);
    $('prompt').value = '';
    if ($('conv-title').textContent === 'New Conversation') {
      $('conv-title').textContent = text.slice(0, 48);
    }
    appendUserMsg(text);
    streamedText = '';
    const node = appendAssistantMsg('', $('lbl-model').textContent, 0, 'Working · ' + $('lbl-model').textContent + '...');
    activeAssistantBody = node.body;
    activeAssistantMeta = node.actions;
    activeWorkingEl = node.working;
    vscode.postMessage({ type: 'execute', payload });
  }

  // Docked Sidebar Toggles (Real Sidebars, NOT hover!)
  $('btn-left-sidebar').onclick = () => {
    const open = $('dock-left').classList.toggle('open');
    $('btn-left-sidebar').classList.toggle('active', open);
  };
  $('btn-search-hist').onclick = () => {
    $('dock-left').classList.add('open');
    $('btn-left-sidebar').classList.add('active');
    $('hist-filter').focus();
  };
  $('btn-right-sidebar').onclick = () => {
    const open = $('dock-right').classList.toggle('open');
    $('btn-right-sidebar').classList.toggle('active', open);
    if (open) vscode.postMessage({ type: 'preview', payload: buildPayload() });
  };

  $('hist-filter').oninput = (e) => renderSessions(e.target.value);
  $('btn-new').onclick = () => { closeMenus(); vscode.postMessage({ type: 'newSession' }); };
  $('btn-review').onclick = () => vscode.postMessage({ type: 'reviewDiff' });

  $('btn-model-trigger').onclick = () => {
    const wasOpen = $('menu-model').classList.contains('open');
    closeMenus();
    if (!wasOpen) {
      browsingProvider = activeProvider;
      expandedFamily = null;
      renderModelMenu();
      $('menu-model').classList.add('open');
    }
  };
  $('tab-agy').onclick = () => { browsingProvider = 'agy-cli'; expandedFamily = null; renderModelMenu(); };
  $('tab-claude').onclick = () => { browsingProvider = 'claude-cli'; expandedFamily = null; renderModelMenu(); };
  $('mm-open-ctx').onclick = () => {
    closeMenus();
    $('dock-right').classList.add('open');
    $('btn-right-sidebar').classList.add('active');
  };
  $('btn-plus').onclick = () => {
    const wasOpen = $('menu-attach').classList.contains('open');
    closeMenus();
    if (!wasOpen) $('menu-attach').classList.add('open');
  };
  $('btn-slash').onclick = () => {
    const wasOpen = $('menu-slash').classList.contains('open');
    closeMenus();
    if (!wasOpen) { slashIdx = 0; renderSlashMenu(''); }
  };

  $('ctx-provider').onchange = () => fillModelSelect($('ctx-model'), $('ctx-provider').value);
  $('ctx-exec-mode').onchange = () => { activeMode = $('ctx-exec-mode').value; };
  // "Save as default" persists the Context AI + mode choices to settings.json.
  $('btn-save-ctx').onclick = () => {
    const ctxOpt = $('ctx-model').options[$('ctx-model').selectedIndex];
    $('mm-ctx-label').textContent = ctxOpt ? ctxOpt.textContent : $('ctx-model').value;
    vscode.postMessage({
      type: 'updateSettings',
      values: {
        tier1Provider: $('ctx-provider').value,
        tier1Model: $('ctx-model').value,
        tier1Effort: $('ctx-effort').value,
        'chat.defaultMode': $('ctx-exec-mode').value,
        'context.includeRepoMap': $('ctx-repomap').value === 'on',
      },
    });
  };
  $('btn-settings').onclick = () => { closeMenus(); vscode.postMessage({ type: 'openSettings' }); };
  $('btn-all-settings').onclick = () => vscode.postMessage({ type: 'openSettings' });

  $('sel-file').onchange = (e) => {
    const v = e.target.value;
    if (v && !attached.some((a) => a.filePath === v && !a.startLine)) {
      attached.push({ filePath: v });
      renderChips();
    }
    e.target.value = '';
    closeMenus();
  };

  $('btn-preview').onclick = () => {
    $('dock-right').classList.add('open');
    $('btn-right-sidebar').classList.add('active');
    vscode.postMessage({ type: 'preview', payload: buildPayload() });
  };
  $('btn-refresh-pf').onclick = () => vscode.postMessage({ type: 'preview', payload: buildPayload() });

  $('btn-send').onclick = triggerSend;
  $('prompt').addEventListener('input', () => {
    const val = $('prompt').value;
    if (val.startsWith('/') && !val.includes(' ')) {
      slashIdx = 0;
      renderSlashMenu(val);
    } else {
      $('menu-slash').classList.remove('open');
    }
  });
  $('prompt').addEventListener('keydown', (e) => {
    if ($('menu-slash').classList.contains('open')) {
      const rows = $('slash-list').querySelectorAll('.slash-row');
      if (e.key === 'ArrowDown') { e.preventDefault(); slashIdx = (slashIdx + 1) % rows.length; renderSlashMenu($('prompt').value); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); slashIdx = (slashIdx - 1 + rows.length) % rows.length; renderSlashMenu($('prompt').value); return; }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const chosen = rows[slashIdx]?.querySelector('.slash-cmd')?.textContent;
        if (chosen) selectSlashCommand(chosen);
        return;
      }
      if (e.key === 'Escape') { closeMenus(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const modifier = e.ctrlKey || e.metaKey;
      if (sendShortcut === 'enter' || modifier) {
        e.preventDefault();
        triggerSend();
      }
    }
  });

  // ---- Usage panel -----------------------------------------------------------
  function mk(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function untilText(iso) {
    const ms = Date.parse(iso) - Date.now();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 0) return 'resets now';
    const m = Math.round(ms / 60000);
    const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
    return 'resets in ' + (d ? d + 'd ' + h + 'h' : h ? h + 'h ' + mm + 'm' : mm + 'm');
  }

  /** pct = how full the bar is; level picks the colour (fraction of the resource that's left). */
  function usageRow(label, value, pct, leftFraction) {
    const row = mk('div', 'usage-row');
    const top = mk('div', 'usage-row-top');
    top.append(mk('span', '', label), mk('span', 'v', value));
    const bar = mk('div', 'usage-bar');
    const fill = mk('span', leftFraction < 0.2 ? 'low' : leftFraction < 0.5 ? 'mid' : '');
    fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    bar.append(fill);
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', label);
    bar.setAttribute('aria-valuenow', String(Math.round(pct)));
    row.append(top, bar);
    return row;
  }

  function windowName(w) {
    return w.replace(/\s*limit remaining\s*/i, '').replace(/^five hour$/i, '5-hour') || w;
  }

  function renderUsage(msg) {
    const body = $('usage-body');
    $('usage-refresh').classList.toggle('spinning', !!msg.loading);
    if (msg.loading) {
      if (!body.childNodes.length) body.append(mk('div', 'usage-note', 'Checking usage…'));
      return;
    }
    body.textContent = '';

    // Antigravity account limits
    const agy = mk('div', 'usage-section');
    agy.append(mk('div', 'usage-label', 'Antigravity limits'));
    const q = msg.quota || {};
    const limits = Array.isArray(q.limits) ? q.limits : [];
    if (limits.length) {
      const groups = new Map();
      for (const l of limits) {
        if (!groups.has(l.group)) groups.set(l.group, []);
        groups.get(l.group).push(l);
      }
      for (const [group, rows] of groups) {
        agy.append(mk('div', 'usage-group', group));
        for (const l of rows) {
          const value = l.remainingPercent + '% left' + (l.resetsAt ? ' · ' + untilText(l.resetsAt) : '');
          agy.append(usageRow(windowName(l.window), value, l.remainingPercent, l.remainingPercent / 100));
        }
      }
    } else if (q.ok && q.rawOutput) {
      agy.append(mk('pre', 'usage-raw', q.rawOutput));
    } else {
      agy.append(mk('div', 'usage-note', q.rawOutput
        ? String(q.rawOutput).slice(0, 600)
        : 'Couldn’t read Antigravity usage. Is the agy CLI installed and signed in?'));
    }
    body.append(agy);

    // Zerogravity token budgets
    const b = msg.budget;
    const budget = mk('div', 'usage-section');
    budget.append(mk('div', 'usage-label', 'Your token budgets'));
    if (b) {
      const row = (label, used, limit) => {
        const pct = limit > 0 ? (used / limit) * 100 : 0;
        return usageRow(label, used.toLocaleString() + ' / ' + limit.toLocaleString(), pct, 1 - pct / 100);
      };
      budget.append(row('This conversation', b.sessionUsed, b.sessionLimit), row('Today', b.dayUsed, b.dayLimit));
      if (b.state === 'blocked') budget.append(mk('div', 'usage-note', 'Limit reached: new requests are blocked. Raise it in Settings → Context & Budgets.'));
      else if (b.state === 'warning') budget.append(mk('div', 'usage-note', 'Close to a limit.'));
    } else {
      budget.append(mk('div', 'usage-note', 'Not available until the daemon is running.'));
    }
    const link = mk('button', 'link-btn', 'Change limits…');
    link.type = 'button';
    link.onclick = () => vscode.postMessage({ type: 'openSettings', section: 'context' });
    budget.append(link);
    body.append(budget);

    if (msg.checkedAt) {
      body.append(mk('div', 'usage-note', 'Checked ' + new Date(msg.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    }
  }

  function openUsage() {
    const wasOpen = $('menu-usage').classList.contains('open');
    closeMenus();
    $('menu-usage').classList.add('open');
    if (!wasOpen) vscode.postMessage({ type: 'checkUsage' });
  }
  $('btn-probe-agy').onclick = openUsage;
  $('mm-view-usage').onclick = openUsage;
  $('usage-refresh').onclick = () => vscode.postMessage({ type: 'checkUsage' });
  $('usage-close').onclick = () => $('menu-usage').classList.remove('open');

  // ---- Defaults from Settings ------------------------------------------------
  let sendShortcut = 'enter';
  let repoMapMaxTokens = 800;

  function isFreshConversation() {
    return !$('stream').querySelector('.msg-user');
  }

  /**
   * Applies user preferences. Display prefs always apply; model / mode / context
   * defaults only change a conversation that hasn't started, so an in-progress
   * session keeps whatever the user picked for it.
   */
  let lastDefaults = null;
  function applyDefaults(d) {
    if (!d) return;
    lastDefaults = d;
    if (typeof d.fontSize === 'number') document.body.style.fontSize = d.fontSize + 'px';
    sendShortcut = d.sendShortcut === 'ctrlEnter' ? 'ctrlEnter' : 'enter';
    $('prompt').placeholder = sendShortcut === 'enter'
      ? 'Ask anything · / for commands'
      : 'Ask anything · Ctrl+Enter to send';
    $('btn-send').title = sendShortcut === 'enter' ? 'Send (Enter)' : 'Send (Ctrl+Enter)';
    if (typeof d.repoMapMaxTokens === 'number') repoMapMaxTokens = d.repoMapMaxTokens;
    if (!isFreshConversation()) return;

    if (d.mode) { activeMode = d.mode; $('ctx-exec-mode').value = d.mode; }
    $('ctx-repomap').value = d.includeRepoMap === false ? 'off' : 'on';
    if (d.provider && d.model) {
      setPrimaryProvider(d.provider, d.model);
      if (d.effort) activeEffort = d.effort;
    }
    if (d.contextProvider) {
      $('ctx-provider').value = d.contextProvider;
      fillModelSelect($('ctx-model'), d.contextProvider, d.contextModel);
      if (d.contextEffort) $('ctx-effort').value = d.contextEffort;
      const ctxOpt = $('ctx-model').options[$('ctx-model').selectedIndex];
      if (ctxOpt) $('mm-ctx-label').textContent = ctxOpt.textContent;
    }
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'usage') {
      $('menu-usage').classList.add('open');
      renderUsage(msg);
      return;
    }
    if (msg.type === 'applyDefaults') {
      applyDefaults(msg.defaults);
      return;
    }
    if (msg.type === 'initData') {
      if (msg.catalog) catalog = msg.catalog;
      const r = msg.config?.routeConfig;
      if (msg.defaults) {
        applyDefaults(msg.defaults);
      } else if (r) {
        setPrimaryProvider(r.tier2.provider, r.tier2.model);
        activeEffort = r.tier2.effort || 'medium';
        $('ctx-provider').value = r.tier1.provider;
        fillModelSelect($('ctx-model'), r.tier1.provider, r.tier1.model);
        $('ctx-effort').value = r.tier1.effort || 'low';
        const ctxOpt = $('ctx-model').options[$('ctx-model').selectedIndex];
        if (ctxOpt) $('mm-ctx-label').textContent = ctxOpt.textContent;
      } else {
        setPrimaryProvider('agy-cli', 'gemini-4-neon-medium');
        fillModelSelect($('ctx-model'), 'agy-cli', 'gemini-4-hydrogen-low');
      }
      const sel = $('sel-file');
      sel.innerHTML = '<option value="">Select a workspace file...</option>';
      for (const f of msg.files || []) {
        const opt = document.createElement('option');
        opt.value = f.path;
        opt.textContent = f.path + ' (' + f.lines + 'L' + (f.willOutline ? ' · OUTLINE' : '') + ')';
        sel.appendChild(opt);
      }
      allSessions = msg.sessions || [];
      activeSessionId = msg.activeSessionId || '';
      renderSessions();
    } else if (msg.type === 'sessionsList') {
      allSessions = msg.sessions || [];
      activeSessionId = msg.activeSessionId || '';
      renderSessions($('hist-filter').value);
    } else if (msg.type === 'sessionSwitched') {
      activeSessionId = msg.sessionId || '';
      $('conv-title').textContent = msg.title || 'New Conversation';
      $('stream').innerHTML = '';
      if (msg.session) setPrimaryProvider(msg.session.provider, msg.session.model);
      for (const m of msg.messages || []) {
        if (m.role === 'user') appendUserMsg(m.content);
        else if (m.role === 'error') {
          const d = document.createElement('div'); d.className = 'msg-err'; d.textContent = m.content; $('stream').appendChild(d);
        } else {
          appendAssistantMsg(m.content, '', m.tokensSaved || 0);
        }
      }
      renderSessions($('hist-filter').value);
      if (!msg.messages || msg.messages.length === 0) applyDefaults(lastDefaults);
    } else if (msg.type === 'ledgerUpdate') {
      const s = msg.ledger.summary;
      $('btn-preview').textContent = s.tokensSavedEstimate > 0 ? '-' + s.tokensSavedEstimate + 't' : '0t';
      $('ledger-mini').textContent = s.tokensSavedEstimate.toLocaleString() + ' saved';
    } else if (msg.type === 'filesChanged') {
      const files = msg.files || [];
      const card = $('files-card');
      if (files.length === 0) card.classList.remove('visible');
      else {
        const add = files.reduce((a, f) => a + (f.additions || 0), 0);
        const del = files.reduce((a, f) => a + (f.deletions || 0), 0);
        $('fc-count').textContent = files.length + (files.length === 1 ? ' file changed' : ' files changed');
        $('fc-add').textContent = '+' + add;
        $('fc-del').textContent = '-' + del;
        card.classList.add('visible');
      }
    } else if (msg.type === 'previewResult') {
      const b = msg.preview.brief;
      $('pf-box').innerHTML =
        '<div class="pf-row head"><span>Total: ' + escapeHtml(b.estimatedTokens) + ' tok</span><span style="color:var(--mint)">-' + escapeHtml(b.tokensSavedByPreFlight) + 't saved</span></div>' +
        b.sections.map((s) => '<div class="pf-row"><span>' + escapeHtml(s.label) + '</span><span>' + escapeHtml(s.tokens) + 't</span></div>').join('');
    } else if (msg.type === 'streamEvent') {
      if (msg.event === 'cli' && msg.data.type === 'text' && activeAssistantBody) {
        if (activeWorkingEl) activeWorkingEl.classList.add('hidden');
        streamedText += msg.data.text;
        scheduleStreamRender();
      } else if (msg.event === 'cli' && msg.data.type === 'question') {
        if (activeWorkingEl) activeWorkingEl.classList.add('hidden');
        const card = document.createElement('div');
        card.className = 'q-card';
        const qTitle = document.createElement('div');
        qTitle.className = 'q-title';
        qTitle.textContent = msg.data.question;
        card.appendChild(qTitle);
        const opts = document.createElement('div');
        opts.className = 'q-opts';
        for (const opt of msg.data.options || []) {
          const btn = document.createElement('button');
          btn.className = 'q-opt-btn';
          btn.textContent = opt;
          btn.onclick = () => {
            $('prompt').value = opt;
            triggerSend();
          };
          opts.appendChild(btn);
        }
        card.appendChild(opts);
        $('stream').appendChild(card);
        $('stream').scrollTop = $('stream').scrollHeight;
      } else if (msg.event === 'cli' && msg.data.type === 'tool_use' && activeWorkingEl) {
        activeWorkingEl.classList.remove('hidden');
        activeWorkingEl.textContent = 'Using tool · ' + msg.data.name + '...';
      } else if (msg.event === 'cli' && msg.data.type === 'notice') {
        const d = document.createElement('div'); d.className = 'msg-warn'; d.textContent = msg.data.message; $('stream').appendChild(d);
      } else if (msg.event === 'cli' && msg.data.type === 'rate_limit') {
        if (activeWorkingEl) activeWorkingEl.classList.add('hidden');
        const d = document.createElement('div'); d.className = 'msg-warn'; d.textContent = msg.data.rawMessage; $('stream').appendChild(d);
      } else if (msg.event === 'cli' && msg.data.type === 'error') {
        if (activeWorkingEl) activeWorkingEl.classList.add('hidden');
        const d = document.createElement('div'); d.className = 'msg-err'; d.textContent = msg.data.message; $('stream').appendChild(d);
      } else if (msg.event === 'budget_blocked' || msg.event === 'error') {
        if (activeWorkingEl) activeWorkingEl.classList.add('hidden');
        const d = document.createElement('div'); d.className = 'msg-err'; d.textContent = msg.data.message; $('stream').appendChild(d);
      } else if (msg.event === 'done' && activeAssistantBody) {
        if (activeWorkingEl) activeWorkingEl.classList.add('hidden');
        if (!streamedText && msg.data.cliResult?.text) {
          activeAssistantBody.innerHTML = renderMarkdown(msg.data.cliResult.text);
        } else if (!streamedText && msg.data.cliResult?.stderr) {
          const d = document.createElement('div'); d.className = 'msg-err'; d.textContent = msg.data.cliResult.stderr; $('stream').appendChild(d);
        }
        const saved = msg.data.brief?.tokensSavedByPreFlight || 0;
        if (saved > 0 && activeAssistantMeta) {
          activeAssistantMeta.querySelector('.saved-tag').textContent = '· saved ' + saved + 't';
        }
      }
    } else if (msg.type === 'prefillScoped') {
      const r = msg.req;
      $('prompt').value = r.userTask;
      attached.length = 0;
      if (r.filePath) attached.push({ filePath: r.filePath, startLine: r.startLine, endLine: r.endLine });
      renderChips();
      $('dock-right').classList.add('open');
      $('btn-right-sidebar').classList.add('active');
      vscode.postMessage({ type: 'preview', payload: buildPayload() });
    } else if (msg.type === 'error') {
      const d = document.createElement('div'); d.className = 'msg-err'; d.textContent = msg.message; $('stream').appendChild(d);
    }
  });

  vscode.postMessage({ type: 'init' });
