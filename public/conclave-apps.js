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
      <div class="na-row"><strong>App chats</strong><button type="button" class="button button-quiet" id="na-connect">Connections</button>
        <button type="button" class="button button-quiet" id="na-reload">Reload</button></div>
      <div id="na-folder" class="na-note"></div>
      <button type="button" class="button button-secondary" id="na-attach" hidden>Attach a repository</button>
      <select id="na-session" aria-label="App chat" hidden></select>
      <form id="na-form" hidden>
        <label id="na-app-label">Run in<select id="na-app"></select></label>
        <div id="na-links" class="na-row" hidden>
          <a class="button button-secondary" id="na-open" hidden>Open in Codex ↗</a>
          <button type="button" class="button button-quiet" id="na-resume">Copy resume command</button>
          <button type="button" class="button button-secondary" id="na-pair" hidden></button>
          <button type="button" class="button button-quiet" id="na-sync">Refresh history</button>
          <button type="button" class="button button-quiet" id="na-forget" title="Remove the local copy. The native chat stays in its app.">Unlink</button>
        </div>
        <div id="na-log" role="log" aria-label="Recent native messages"></div>
        <div class="na-row"><span id="na-status" role="status"></span>
          <button type="button" class="button button-secondary" id="na-stop" hidden>Stop turn</button></div>
        <div id="na-input">
          <textarea id="na-prompt" rows="4" maxlength="16000" aria-label="Message to installed app" placeholder="Give this app a project task…"></textarea>
          <div class="na-row"><button type="button" class="button button-quiet" id="na-mission">Use project brief</button>
            <button type="button" class="button button-quiet" id="na-handoff">Hand off reply</button>
            <button type="button" class="button button-quiet" id="na-import">Link Codex chat</button></div>
          <label id="na-review-label" class="na-note">Second opinion<select id="na-review"></select></label>
          <p class="na-note" id="na-mode"></p>
          <label class="na-consent"><input id="na-confirm" type="checkbox"> <span id="na-disclosure"></span></label>
          <button class="button button-primary" id="na-send" disabled>Start chat</button>
        </div>
        <small class="na-note">Godmode keeps the last 40 messages and tool labels per chat. Unlink clears this copy. The other app keeps its own history.</small>
      </form>
      <p id="na-error" role="alert"></p>`;
    const el = name => root.querySelector('#na-' + name);
    let selected = '', state, linking = false, pending = false, seq = 0, lastReply = '';
    const selectedChat = () => state?.sessions.find(s => s.id === selected);
    const app = () => state?.apps.find(p => p.id === (selectedChat()?.providerId || el('app').value));
    const review = () => !selected && !linking && state.apps.find(a => a.id === el('review').value);
    function reviewers() {
      const choices = state.apps.filter(a => a.kind !== app()?.kind && (a.kind !== 'antigravity-cli' || state.project?.tools));
      const selectedId = el('review').value;
      el('review').replaceChildren(new Option('Off · Just this app', ''), ...choices.map(a => new Option(a.name + ' · ' + a.model, a.id)));
      if (choices.some(a => a.id === selectedId)) el('review').value = selectedId;
      if (selectedId && selectedId !== el('review').value) el('confirm').checked = false;
    }
    function updateForm() {
      const session = selectedChat(), p = app(), codex = p?.kind === 'codex';
      const canSend = p && state.project && (!session || (session.connected && session.nativeId && !session.imported));
      const agy = p?.kind === 'antigravity-cli';
      el('app-label').hidden = !!session;
      el('review-label').hidden = !!session || linking || el('review').options.length < 2;
      const reviewer = review();
      el('input').hidden = !canSend;
      el('import').hidden = !!session || !codex;
      el('import').textContent = linking ? 'Write a message' : 'Link Codex chat';
      el('mission').hidden = linking;
      el('handoff').hidden = !lastReply || !session || !!state.running;
      el('mode').textContent = linking ? 'Read only this Codex thread in the same project. Linked chats stay read-only in Godmode.'
        : agy ? state.project?.tools ? 'Antigravity · Sandboxed plan mode. Tool activity appears here.' : 'Antigravity requires a project with execution enabled.'
        : !state.project?.tools ? 'Project command execution is off.'
        : codex ? 'Codex · Read-only sandbox. Command activity appears here.' : 'Claude Code · Read, Glob and Grep only.';
      el('disclosure').textContent = linking ? 'Import this thread’s recent messages into Godmode.'
        : reviewer ? 'Run ' + p.name + ' and share this prompt and its final reply with ' + reviewer.name + ' for one review. Both CLIs run outside Godmode’s sandbox and may send project context to their providers. Usage limits and charges apply.'
        : 'Use my ' + (p?.name || 'app') + ' account for this project. Its CLI runs outside Godmode’s sandbox and can send project context to its provider. Usage limits and charges apply.';
      el('prompt').placeholder = linking ? 'Paste a Codex chat link or thread ID' : session ? 'Continue this chat…' : 'Give this app a project task…';
      el('send').textContent = linking ? 'Link read-only' : session ? 'Send follow-up' : reviewer ? 'Start with review' : 'Start chat';
      el('send').disabled = !canSend || pending || !!state.running || !el('confirm').checked || !el('prompt').value.trim() || (agy && !state.project?.tools);
      el('session').disabled = pending;
      el('handoff').disabled = el('import').disabled = el('mission').disabled = pending;
      el('app').disabled = pending;
      el('review').disabled = pending;
      el('reload').disabled = pending;
      el('prompt').disabled = pending;
      el('sync').disabled = pending || !!state.running;
      el('forget').disabled = pending || !!state.running;
    }
    function paint(next) {
      if (state && (state.project?.token !== next.project?.token || state.project?.tools !== next.project?.tools))
        el('confirm').checked = false;
      state = next;
      const session = selectedChat();
      const active = state.sessions.find(s => s.id === state.running);
      const model = el('app').value;
      el('app').replaceChildren(...state.apps.map(p => new Option(p.name + ' · ' + p.model, p.id)));
      if (state.apps.some(a => a.id === model)) el('app').value = model;
      if (model && model !== el('app').value) el('confirm').checked = false;
      reviewers();
      el('session').replaceChildren(new Option('+ New app chat', ''), ...state.sessions.map(s =>
        new Option(`${s.name} · ${s.title} · ${s.status}`, s.id)));
      el('session').value = selected;
      el('session').hidden = !state.sessions.length;
      el('folder').textContent = !state.project ? 'Open a project or attach a repository to this chat.'
        : !state.apps.length ? 'Connect Codex, Claude Code or Antigravity in Models. Privacy settings may restrict available apps.' : state.project.cwd;
      el('attach').hidden = !!state.project || window.G0DApp.getSelectedData()?.task?.workspaceKind !== 'conversation';
      el('form').hidden = !session && (!state.project || !state.apps.length);
      el('links').hidden = !session;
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
      el('stop').hidden = !active;
      el('status').textContent = active ? 'Running in ' + active.name + ' · ' + active.title :
        session?.error || (session && !session.connected ? 'The original app or project is unavailable.' :
          session?.imported ? 'Read-only link · Refresh to see new messages' : session ? session.name + ' · ' + session.status : '');
      const log = el('log');
      const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
      log.replaceChildren(...state.messages.map(m => {
        const node = document.createElement('div');
        const label = document.createElement('strong');
        label.textContent = m.role === 'user' ? 'You' : m.role === 'tool' ? 'Tool' : session.name;
        node.append(label, document.createTextNode(m.text));
        return node;
      }));
      if (follow) log.scrollTop = log.scrollHeight;
      lastReply = state.messages.findLast(m => m.role === 'assistant')?.text || '';
      updateForm();
    }
    async function load() {
      clearTimeout(view.timer);
      const n = ++seq;
      try {
        const next = await api(route + '?session=' + encodeURIComponent(selected));
        if (!live() || n !== seq) return;
        if (selected && !next.sessions.some(s => s.id === selected)) return select('');
        paint(next);
        if (next.running) view.timer = setTimeout(load, 900);
      } catch (err) { if (live() && n === seq) el('error').textContent = err.message; }
    }
    function select(id, draft = '') {
      selected = id;
      el('review').value = '';
      linking = false;
      el('prompt').value = draft;
      el('confirm').checked = false;
      el('error').textContent = '';
      el('form').hidden = true;
      void load();
    }
    async function act(action) {
      if (!live() || pending || !state) return;
      if (['send','start','link'].includes(action) && el('send').disabled) return;
      pending = true;
      ++seq;
      clearTimeout(view.timer);
      el('error').textContent = '';
      updateForm();
      try {
        const result = await api(route, { method: 'POST', body: JSON.stringify({
          action, id: action === 'stop' ? state.running : selected, project: state.project?.token,
          ...(action === 'start' && review() ? { reviewerId: review().id, shareReply: true } : {}),
          providerId: app()?.id, confirmed: action === 'refresh' || el('confirm').checked,
          ...(action === 'link' ? { link: el('prompt').value } : ['start','send'].includes(action) ? { prompt: el('prompt').value } : {}),
        }) });
        if (live()) select(result.id || '');
      } catch (err) {
        if (live()) { el('error').textContent = err.message; void load(); }
      } finally { pending = false; }
    }
    el('session').onchange = () => select(el('session').value);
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
    el('handoff').onclick = () => select('', lastReply);
    el('prompt').oninput = el('confirm').onchange = updateForm;
    el('form').onsubmit = e => { e.preventDefault(); void act(linking ? 'link' : selected ? 'send' : 'start'); };
    for (const name of ['stop','forget','sync']) el(name).onclick = () => act(name === 'sync' ? 'refresh' : name);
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
