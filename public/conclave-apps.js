// Keep native transcripts out of the normal timeline, prompts and memory.
(() => {
  'use strict';
  let current;
  function reset() {
    if (!current) return;
    clearTimeout(current.timer);
    current.root.replaceChildren();
    current = null;
  }

  function show(root, taskId, demo) {
    if (current?.root === root && current.taskId === taskId && current.demo === demo) return;
    reset();
    const view = current = { root, taskId, demo };
    if (!taskId || demo) {
      root.textContent = demo ? 'Exit Preview to connect an installed app.' : 'Open a project or chat to use your installed apps.';
      return;
    }
    const route = '/api/tasks/' + encodeURIComponent(taskId) + '/conclave/apps';
    const live = () => current === view && window.G0DApp?.getSelectedId() === taskId;
    root.innerHTML = `
      <div class="na-row"><strong id="na-count">App chats</strong>
        <button type="button" class="button button-quiet" id="na-connect">Connections</button>
        <button type="button" class="button button-secondary" id="na-new" hidden>+ New</button></div>
      <div id="na-folder" class="na-note"></div>
      <div id="na-chats" role="group" aria-label="Project conversations" hidden></div>
      <button type="button" class="button button-secondary" id="na-attach" hidden>Attach a repository</button>
      <form id="na-form" hidden>
        <label id="na-app-label">Run in<select id="na-app"></select></label>
        <div id="na-links" class="na-row" hidden>
          <button type="button" class="button button-secondary" id="na-handoff" aria-expanded="false" aria-controls="na-target">Delegate ↗</button>
          <a class="button button-quiet" id="na-open" hidden>Open in Codex ↗</a>
          <button type="button" class="button button-quiet" id="na-pair" hidden></button>
          <button type="button" class="button button-secondary" id="na-stop" hidden>Stop</button>
          <select id="na-target" aria-label="Delegate to another chat" hidden></select>
        </div>
        <div id="na-log" role="log" aria-label="Recent native messages"></div>
        <div class="na-row"><span id="na-status" role="status"></span>
          <button type="button" class="button button-quiet" id="na-unqueue" hidden>Cancel queued message</button></div>
        <div id="na-input">
          <div class="na-row" id="na-source" hidden><strong></strong><button type="button" class="button button-quiet" id="na-cancel">Cancel</button></div>
          <textarea id="na-prompt" rows="2" maxlength="16000" aria-label="Message to installed app" placeholder="Give this app a project task…"></textarea>
          <div class="na-row"><button type="button" class="button button-quiet" id="na-mission">Use project brief</button>
            <button type="button" class="button button-quiet" id="na-import">Link Codex chat</button></div>
          <label id="na-review-label" class="na-note">Second opinion<select id="na-review"></select></label>
          <p class="na-note" id="na-mode"></p>
          <label class="na-consent"><input id="na-confirm" type="checkbox"> <span id="na-disclosure"></span></label>
          <button class="button button-primary" id="na-send" disabled>Start chat</button>
        </div>
        <div class="na-row" id="na-actions" hidden>
          <button type="button" class="button button-quiet" id="na-sync">Refresh history</button>
          <button type="button" class="button button-quiet" id="na-resume">Copy resume command</button>
          <button type="button" class="button button-quiet" id="na-forget" title="Remove the local copy. The native chat stays in its app.">Unlink</button>
        </div>
        <small class="na-note">Last 40 messages and tool labels per chat. Unlink clears this copy only.</small>
      </form>
      <p id="na-error" role="alert"></p>
      <button type="button" class="button button-quiet" id="na-reload">Reload apps</button>`;
    const el = name => root.querySelector('#na-' + name);
    const drafts = new Map();
    let selected = '', state, linking = false, pending = false, seq = 0, handoff, sourceText, lastLog;
    const busy = () => state.sessions.filter(s => s.runId).length;
    function options(node, choices) {
      const key = JSON.stringify(choices);
      if (node.dataset.options === key) return;
      const value = node.value;
      node.dataset.options = key;
      node.replaceChildren(...choices.map(([text, id]) => new Option(text, id)));
      if (choices.some(([, id]) => id === value)) node.value = value;
    }
    const selectedChat = () => state?.sessions.find(s => s.id === selected);
    const app = () => state?.apps.find(p => p.id === (selectedChat()?.providerId || el('app').value));
    const review = () => !selected && !linking && state.apps.find(a => a.id === el('review').value);
    function reviewers() {
      const choices = state.apps.filter(a => a.kind !== app()?.kind && (a.kind !== 'antigravity-cli' || state.project?.tools));
      const selectedId = el('review').value;
      options(el('review'), [['Off · Just this app', ''], ...choices.map(a => [a.name + ' · ' + a.model, a.id])]);
      if (choices.some(a => a.id === selectedId)) el('review').value = selectedId;
      if (selectedId && selectedId !== el('review').value) el('confirm').checked = false;
    }
    function renderChats() {
      const list = el('chats');
      const rows = [...state.sessions].sort((a, b) => Number(!!b.runId) - Number(!!a.runId));
      list.hidden = !rows.length;
      el('count').textContent = busy() ? busy() + ' running' : 'App chats';
      el('new').hidden = !rows.length;
      const buttons = new Map(Array.from(list.children, n => [n.dataset.id, n]));
      rows.forEach((row, index) => {
        const button = buttons.get(row.id) || document.createElement('button');
        if (!buttons.has(row.id)) {
          button.type = 'button';
          button.dataset.id = row.id;
          button.innerHTML = '<b></b><span></span><small></small>';
          button.onclick = () => { if (!pending && row.id !== selected) select(row.id); };
        }
        button.dataset.active = String(!!row.runId);
        button.setAttribute('aria-pressed', String(selected === row.id));
        button.children[0].textContent = row.name;
        button.children[1].textContent = row.title;
        button.children[2].textContent = row.queued ? 'Queued' : row.runId ? row.tool?.replaceAll('_', ' ') || 'Running' : row.status;
        button.title = [row.name, row.title, row.status, row.tool].filter(Boolean).join(' · ');
        if (list.children[index] !== button) list.insertBefore(button, list.children[index] || null);
        buttons.delete(row.id);
      });
      for (const button of buttons.values()) button.remove();
    }
    function destinations(session) {
      const targets = [['Choose where to send a draft…', '']];
      if (session && state.project && session.project === state.project.token) {
        for (const a of state.apps) {
          if (a.kind === 'antigravity-cli' && !state.project.tools) continue;
          targets.push(['New · ' + a.name + ' · ' + a.model, 'new:' + a.id]);
        }
        for (const s of state.sessions) {
          if (s.id !== selected && !s.imported && s.connected && s.nativeId && (!s.runId || (s.steering && !s.queued)))
            targets.push([s.name + ' · ' + s.title, s.id]);
        }
      }
      options(el('target'), targets);
      el('handoff').hidden = !sourceText || targets.length === 1;
    }
    function updateForm() {
      const session = selectedChat(), p = app(), codex = p?.kind === 'codex';
      const canSend = p && state.project && (!session || (session.connected && !session.imported && (session.nativeId || session.runId)));
      const running = !!session?.runId;
      const full = busy() >= state.maxActive && !running;
      const blocked = running && (!session.steering || session.queued);
      el('source').hidden = !handoff;
      el('source').firstElementChild.textContent = handoff ? 'From ' + handoff.name + ' · Edit before sending' : '';
      el('stop').hidden = !running;
      el('stop').disabled = pending;
      el('unqueue').hidden = !session?.queued;
      el('unqueue').disabled = pending;
      el('status').textContent = session?.error || (session && !session.connected ? 'The original app or project is unavailable.'
        : session?.queued ? 'Follow-up queued for ' + session.name
        : running ? session.name + ' · ' + (session.tool || 'Running')
        : full ? 'Three chats running. Wait for a slot or stop one.'
        : session?.imported ? 'Read-only · Refresh history to see changes' : '');
      const agy = p?.kind === 'antigravity-cli';
      el('app-label').hidden = !!session;
      el('review-label').hidden = !!session || linking || el('review').options.length < 2;
      const reviewer = review();
      el('input').hidden = !canSend;
      el('import').hidden = !!session || !!handoff || !codex;
      el('import').textContent = linking ? 'Write a message' : 'Link Codex chat';
      el('mission').hidden = linking || !!session || !!handoff;
      el('mode').textContent = running ? (session.steering === 'steer' ? 'Steer the current Codex turn.'
        : session.steering === 'queue' ? 'Send after this turn succeeds. Stop cancels the queue.' : 'Wait for this turn or stop it.')
        : linking ? 'Read only this Codex thread in the same project. Linked chats stay read-only in Godmode.'
        : agy ? state.project?.tools ? 'Antigravity · Sandboxed plan mode. Tool activity appears here.' : 'Antigravity requires a project with execution enabled.'
        : !state.project?.tools ? 'Project command execution is off.'
        : codex ? 'Codex · Read-only sandbox. Command activity appears here.' : 'Claude Code · Read, Glob and Grep only.';
      el('disclosure').textContent = linking ? 'Import this thread’s recent messages into Godmode.'
        : reviewer ? 'Run ' + p.name + ' and share this prompt and its final reply with ' + reviewer.name + ' for one review. Both CLIs run outside Godmode’s sandbox and may send project context to their providers. Usage limits and charges apply.'
        : 'Use ' + (p?.name || 'app') + ' outside Godmode’s sandbox. It can share project context with its provider and use paid quota.';
      el('prompt').placeholder = linking ? 'Paste a Codex chat link or thread ID' : session ? 'Continue this chat…' : 'Give this app a project task…';
      el('send').textContent = linking ? 'Link read-only' : session?.queued ? 'Queued' : session?.steering === 'steer' ? 'Steer now'
        : session?.steering === 'queue' ? 'Queue next' : reviewer ? 'Start with review' : handoff ? 'Send to ' + p?.name
        : session ? 'Send follow-up' : 'Start chat';
      el('send').disabled = !canSend || pending || full || blocked || !el('confirm').checked || !el('prompt').value.trim() || (agy && !state.project?.tools);
      for (const name of ['new','target','handoff','cancel','import','mission','app','review','reload','prompt','confirm']) el(name).disabled = pending;
      el('sync').disabled = pending || running || full;
      el('forget').disabled = pending || running;
    }
    function paint(next) {
      if (state && (state.project?.token !== next.project?.token || state.project?.tools !== next.project?.tools))
        el('confirm').checked = false;
      if (state && state.project?.token !== next.project?.token) {
        drafts.clear();
        handoff = null;
        el('prompt').value = '';
      }
      const wasRunning = selectedChat()?.runId;
      state = next;
      const session = selectedChat();
      if (wasRunning !== session?.runId) el('confirm').checked = false;
      renderChats();
      const model = el('app').value;
      options(el('app'), state.apps.map(p => [p.name + ' · ' + p.model, p.id]));
      if (state.apps.some(a => a.id === model)) el('app').value = model;
      if (model && model !== el('app').value) {
        el('confirm').checked = false;
        linking = false;
      }
      reviewers();
      el('folder').title = state.project?.cwd || '';
      el('folder').textContent = !state.project ? 'Open a project or attach a repository to this chat.'
        : !state.apps.length ? 'Connect Codex, Claude Code or Antigravity in Models. Privacy settings may restrict available apps.'
        : session ? 'Project · ' + (state.project.cwd.split(/[\\/]/).pop() || state.project.cwd) : state.project.cwd;
      el('attach').hidden = !!state.project || window.G0DApp.getSelectedData()?.task?.workspaceKind !== 'conversation';
      el('form').hidden = !session && (!state.project || !state.apps.length);
      el('links').hidden = el('actions').hidden = !session;
      const pair = state.sessions.find(s => s.id === (session?.reviewId || session?.reviewOf));
      el('pair').hidden = !pair;
      el('pair').textContent = session?.reviewOf ? 'View original' : 'Second opinion';
      el('pair').onclick = () => { if (pair && !pending) select(pair.id); };
      const nativeId = session?.nativeId;
      el('resume').hidden = !nativeId;
      el('open').hidden = !nativeId || session?.kind !== 'codex';
      if (!el('open').hidden) el('open').href = 'codex://threads/' + nativeId;
      else el('open').removeAttribute('href');
      el('sync').hidden = !nativeId || session.kind !== 'codex' || !session.connected;
      sourceText = state.messages.findLast(m => m.role === 'assistant' || m.role === 'user')?.text || '';
      destinations(session);
      updateForm();
      const signature = JSON.stringify([selected, state.messages]);
      if (signature === lastLog) return;
      lastLog = signature;
      const log = el('log');
      const follow = log.dataset.chat !== selected || log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
      log.replaceChildren(...state.messages.map(m => {
        const node = document.createElement('div');
        const label = document.createElement('strong');
        label.textContent = m.role === 'user' ? 'You' : m.role === 'tool' ? 'Tool' : session.name;
        node.append(label, document.createTextNode(m.text));
        return node;
      }));
      log.dataset.chat = selected;
      if (follow) log.scrollTop = log.scrollHeight;
      const list = el('chats'), picked = list.querySelector('[aria-pressed=true]');
      if (picked && !list.matches(':focus-within')) {
        const offset = picked.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (offset < 0 || offset + picked.offsetHeight > list.clientHeight) list.scrollTop += offset;
      }
    }
    async function load() {
      clearTimeout(view.timer);
      const n = ++seq;
      try {
        const next = await api(route + '?session=' + encodeURIComponent(selected));
        if (!live() || n !== seq) return;
        if (selected && !next.sessions.some(s => s.id === selected)) return select('');
        if (!state && next.running) {
          state = next;
          return select(next.running);
        }
        paint(next);
        if (next.running) view.timer = setTimeout(load, 900);
      } catch (err) { if (live() && n === seq) el('error').textContent = err.message; }
    }
    function select(id, source) {
      if (state && !handoff && !linking) {
        if (el('prompt').value) drafts.set(selected, el('prompt').value);
        else drafts.delete(selected);
      }
      handoff = source;
      selected = id;
      el('review').value = '';
      linking = false;
      el('target').hidden = true;
      el('handoff').setAttribute('aria-expanded', 'false');
      el('prompt').value = source?.text ?? drafts.get(id) ?? '';
      el('confirm').checked = false;
      el('error').textContent = '';
      el('form').hidden = true;
      root.scrollTop = 0;
      void load();
    }
    async function act(action) {
      if (!live() || pending || !state) return;
      const submitting = ['send','start','link','steer','queue'].includes(action);
      if (submitting && el('send').disabled) return;
      pending = true;
      ++seq;
      clearTimeout(view.timer);
      el('error').textContent = '';
      updateForm();
      try {
        const result = await api(route, { method: 'POST', body: JSON.stringify({
          action, id: selected, runId: selectedChat()?.runId, project: state.project?.token,
          ...(action === 'start' && review() ? { reviewerId: review().id, shareReply: true } : {}),
          providerId: app()?.id, confirmed: action === 'refresh' || el('confirm').checked,
          ...(action === 'link' ? { link: el('prompt').value } : submitting ? { prompt: el('prompt').value } : {}),
        }) });
        if (live()) {
          if (submitting || action === 'forget') {
            el('prompt').value = '';
            if (action === 'forget') drafts.delete(selected);
            select(result.id || '');
          } else void load();
        }
      } catch (err) {
        if (live()) { el('error').textContent = err.message; void load(); }
      } finally { pending = false; }
    }
    el('new').onclick = () => select('');
    el('reload').onclick = () => { el('error').textContent = ''; void load(); };
    el('connect').onclick = () => openSettings('models', { subtab: 'connections' });
    el('attach').onclick = () => window.openChatCode?.(window.G0DApp.getSelectedData().task);
    el('app').onchange = () => { linking = false; reviewers(); el('confirm').checked = false; updateForm(); };
    el('review').onchange = () => { el('confirm').checked = false; updateForm(); };
    el('import').onclick = () => { linking = !linking; el('confirm').checked = false; el('prompt').value = ''; updateForm(); el('prompt').focus(); };
    el('mission').onclick = () => {
      el('prompt').value = String(window.G0DApp.getSelectedData()?.task?.objective || '').slice(0, 16000);
      updateForm(); el('prompt').focus();
    };
    el('handoff').onclick = () => {
      el('target').hidden = !el('target').hidden;
      el('handoff').setAttribute('aria-expanded', String(!el('target').hidden));
      if (!el('target').hidden) el('target').focus();
    };
    el('target').onchange = () => {
      const target = el('target').value;
      if (!target || !sourceText) return;
      el('target').value = '';
      const fresh = target.startsWith('new:');
      if (fresh) el('app').value = target.slice(4);
      select(fresh ? '' : target, { name: selectedChat().name, id: selected, text: sourceText });
    };
    el('cancel').onclick = () => select(handoff.id);
    el('prompt').oninput = el('confirm').onchange = updateForm;
    el('form').onsubmit = e => { e.preventDefault(); void act(linking ? 'link' : selected ? selectedChat()?.steering || 'send' : 'start'); };
    for (const name of ['stop','forget','sync','unqueue']) el(name).onclick = () => act(name === 'sync' ? 'refresh' : name);
    el('resume').onclick = async () => {
      const s = selectedChat();
      const command = ({ codex: 'codex resume ', claude: 'claude --resume ', 'antigravity-cli': 'agy --conversation ' })[s.kind] + s.nativeId;
      try { await navigator.clipboard.writeText(command); window.toast?.('Copied. Run in this project folder.'); }
      catch { el('status').textContent = command; }
    };
    void load();
  }
  window.G0DNativeApps = { show, reset };
})();
