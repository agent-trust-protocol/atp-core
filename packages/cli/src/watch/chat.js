'use strict';
// The Agent Watch card. It talks only to the chat app that shows it, by the
// MCP Apps messages, and asks for one read-only tool. Values from the record
// are set as text, never as markup, and never sent to the chat.
(() => {
  const { kindOf, LABEL, nameOf, codeOf, explain } = AtpWords;
  const $ = (id) => document.getElementById(id);
  const make = (tag, props = {}, ...children) => { const el = Object.assign(document.createElement(tag), props); el.append(...children); return el; };
  const clock = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? 'no time recorded' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
  const setText = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };

  // ---- Messages to and from the chat app ----
  let nextId = 1;
  const waiting = new Map();
  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  function request(method, params, ms = 10000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error('no answer')); }, ms);
      waiting.set(id, (message) => { clearTimeout(timer); waiting.delete(id); if (message.error) reject(new Error('refused')); else resolve(message.result ?? {}); });
      post({ id, method, params });
    });
  }
  let host = {}; let modes = []; let canAsk = false; let stopped = false;
  function hostSays(context = {}) {
    host = { ...host, ...context };
    if (host.theme === 'light' || host.theme === 'dark') document.documentElement.dataset.theme = host.theme;
    if (Array.isArray(host.availableDisplayModes)) modes = host.availableDisplayModes;
    if (context.displayMode && opened !== (context.displayMode === 'fullscreen') && modes.includes('fullscreen')) showFull(context.displayMode === 'fullscreen');
  }
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.method === undefined) { waiting.get(message.id)?.(message); return; }
    if (message.method === 'ui/notifications/host-context-changed') hostSays(message.params);
    else if (message.method === 'ui/resource-teardown') { stopped = true; post({ id: message.id, result: {} }); }
    else if (message.method === 'ping') post({ id: message.id, result: {} });
    else if (message.id !== undefined) post({ id: message.id, error: { code: -32601, message: 'Method not found' } });
  });

  // ---- State ----
  let events = []; let data = null; let picked = null; let opened = false; let filter = 'all'; let misses = 0; let run = 0; let drawn = null;
  const current = () => events.find((ev) => ev.id === picked) ?? events.at(-1) ?? null;

  // ---- The command floor ----
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const AT = { desk: [92, 116], gate: [150, 106], back: [112, 113], vault: [318, 75] };
  const spot = ([x, y], opacity) => ({ transform: `translate(${x}px,${y}px)`, opacity });
  function rest(kind) {
    const { desk, gate } = AT;
    $('stage').dataset.state = kind ?? 'idle';
    $('legA').style.strokeDashoffset = kind ? '0' : '1';
    $('legB').style.strokeDashoffset = kind === 'allow' ? '0' : '1';
    Object.assign($('packet').style, spot(kind === 'hold' ? gate : desk, kind === 'hold' ? '1' : '0'));
    const use = kind && document.createElementNS('http://www.w3.org/2000/svg', 'use');
    if (use) for (const [name, value] of [['href', `#i-${kind}`], ['width', '30'], ['height', '30'], ['data-verdict', kind]]) use.setAttribute(name, value);
    $('stamp').replaceChildren(...(use ? [use] : []));
  }
  async function play(kind) {
    const mine = ++run;
    if (still.matches || document.hidden) return rest(kind);
    rest(null); $('stage').dataset.state = 'pending';
    const move = (el, frames, duration) => el.animate(frames, { duration, easing: 'cubic-bezier(.65,0,.35,1)' }).finished.catch(() => {});
    await Promise.all([move($('packet'), [spot(AT.desk, 0), { ...spot(AT.desk, 1), offset: .1 }, spot(AT.gate, 1)], 850), move($('legA'), [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 850)]);
    if (mine !== run) return;
    rest(kind);
    if (kind === 'allow') await Promise.all([move($('packet'), [spot(AT.gate, 1), spot(AT.vault, 0)], 750), move($('legB'), [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 750)]);
    if (kind === 'deny') await Promise.all([move($('gate'), [0, -4, 4, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })), 320), move($('packet'), [spot(AT.gate, 1), spot(AT.back, 0)], 500)]);
  }

  // ---- What the card says ----
  function showDecision() {
    const ev = current();
    const lost = $('card').dataset.state === 'lost';
    $('decision').hidden = !ev; $('empty').hidden = Boolean(ev) || !data;
    $('open').hidden = !data; $('ask').hidden = !ev || !canAsk || lost;
    $('newest').hidden = !picked || picked === events.at(-1)?.id;
    if (!ev) { if (drawn !== null) { drawn = null; run += 1; rest(null); } return; }
    const say = explain(ev);
    $('verdict').dataset.verdict = say.kind; $('verdictIcon').setAttribute('href', `#i-${say.kind}`);
    setText('verdictText', LABEL[say.kind]); setText('action', nameOf(ev));
    setText('who', `${ev.agentName ?? 'Unnamed agent'} · ${clock(ev.time)}`);
    setText('headline', say.headline);
    setText('why', say.known ? say.why : 'ATP gave a reason this card has no plain words for. Run atp watch in Terminal to read it.');
    setText('ran', say.ran); setText('next', say.next ?? '');
    const name = ev.agentName ?? 'Agent';
    setText('agentLabel', name.length > 18 ? `${name.slice(0, 17)}…` : name);
    if (drawn !== ev.id) { drawn = ev.id; $('asked').hidden = true; play(say.kind); }
  }
  function showList() {
    const list = events.filter((ev) => filter === 'all' || kindOf(ev) === filter).reverse();
    const id = document.activeElement?.dataset?.id;
    $('list').replaceChildren(...list.map((ev) => {
      const button = make('button', {}, make('b', { textContent: LABEL[kindOf(ev)] }), make('span', {}, nameOf(ev), make('small', { textContent: ev.agentName ?? 'Unnamed agent' })), make('small', { textContent: clock(ev.time) }));
      button.dataset.id = ev.id; button.setAttribute('aria-current', String(ev.id === current()?.id));
      button.addEventListener('click', () => { picked = ev.id; showDecision(); showList(); });
      if (ev.id === id) queueMicrotask(() => button.focus());
      return make('li', {}, button);
    }));
    $('listNote').hidden = list.length > 0 && !data?.more;
    setText('listNote', list.length === 0 ? 'None among the latest decisions.' : 'Older decisions are in the full page: run atp watch in Terminal.');
  }
  function showWho() {
    const counts = new Map();
    for (const ev of events) { const name = ev.agentName ?? 'Unnamed agent'; counts.set(name, (counts.get(name) ?? 0) + 1); }
    if (!counts.has('Claude Code')) counts.set('Claude Code', 0);
    const row = (name, note) => make('li', {}, make('span', { textContent: name }), make('span', { textContent: note }));
    const seen = (n) => (n ? `${n} of the latest ${events.length} decisions` : 'none of the latest decisions');
    $('whoList').replaceChildren(
      ...[...counts].map(([name, n]) => row(name, name === 'Claude Code' && data.claudeChecked === false ? `check is off · ${seen(n)}` : seen(n))),
      row('This chat', 'not checked'),
    );
  }
  function show() {
    showDecision();
    if (!data) return;
    $('counts').hidden = false; $('atLeast').hidden = !data.today.partial;
    setText('nAllow', String(data.today.allowed)); setText('nHold', String(data.today.needsApproval)); setText('nDeny', String(data.today.denied));
    if ($('card').dataset.state === 'live') {
      $('problem').hidden = data.claudeChecked !== false;
      setText('problem', "Claude Code's ATP check isn't on in your user settings, so its actions may not show up here.");
    }
    $('proof').hidden = !data.head;
    if (data.head) setText('match', `record ${data.head.count} · ${data.head.hash}`);
    showWho(); showList();
  }
  function setState(state, words) { $('card').dataset.state = state; setText('live', words); }
  function lose() {
    if (++misses < 2) return;
    setState('lost', 'Lost contact');
    $('problem').hidden = false;
    setText('problem', data ? "This card can't reach ATP's record right now. What you see may be out of date." : "This card can't read ATP's record. Run atp doctor in Terminal.");
    show();
  }
  async function refresh() {
    let body;
    try { const result = await request('tools/call', { name: 'agent_watch_card', arguments: {} }); body = result.isError ? null : result.structuredContent; } catch { body = null; }
    if (!body || body.error || !Array.isArray(body.events) || !body.today) { lose(); return; }
    misses = 0; data = body; events = body.events;
    if (picked && !events.some((ev) => ev.id === picked)) picked = null;
    setState('live', 'Live'); show();
  }

  // ---- Buttons ----
  function showFull(on) {
    opened = on;
    for (const el of document.querySelectorAll('.more')) el.hidden = !on;
    $('open').textContent = on ? 'Close full view' : 'Open full view'; $('open').setAttribute('aria-expanded', String(on));
  }
  $('open').addEventListener('click', async () => {
    const want = !opened;
    showFull(want);
    if (modes.includes('fullscreen')) await request('ui/request-display-mode', { mode: want ? 'fullscreen' : 'inline' }).catch(() => {});
  });
  $('newest').addEventListener('click', () => { picked = null; show(); });
  $('chips').addEventListener('click', (event) => {
    const button = event.target.closest('button'); if (!button) return;
    filter = button.dataset.filter;
    for (const el of $('chips').children) el.setAttribute('aria-pressed', String(el === button));
    showList();
  });
  // What Ask may tell the chat about the reason: ATP's own words only. A reason can hold a tool name or an
  // address that an agent chose, so anything not listed here is left out.
  const REASONS = {
    allowed_by_profile: 'the policy allows this kind of action', session_tool: "it only affects Claude Code's own session",
    control_blocked: "the policy doesn't allow this kind of action without approval", state_approval_required: "the policy needs a person's approval",
    state_restricted: "the policy doesn't allow this at the agent's current stage", unknown_action_type: 'the policy has no rule for this kind of action',
    filesystem_write_not_permitted: 'the policy allows reading files, not changing them', filesystem_read_not_permitted: "the policy doesn't allow reading files",
    protected_path_atp_home: "it would touch ATP's own folder", protected_path_agent_identity: "it would touch an agent's secret keys",
    protected_path_claude_settings: 'it would change the settings that control these checks', protected_path_atp_settings: 'it would change the settings that control these checks',
    destination_not_listed: "the address isn't on the allowed list",
    approval_unavailable_in_auto_mode: 'it needed approval, but Claude Code was in auto mode',
    approval_unavailable_in_dontAsk_mode: "it needed approval, but Claude Code was in don't-ask mode",
    approval_unavailable_in_bypassPermissions_mode: 'it needed approval, but Claude Code was in bypass mode',
  };
  function question(ev) {
    const code = (codeOf(ev) ?? '').split(': ')[0];
    const reason = Object.hasOwn(REASONS, code) ? ` ATP's reason: ${REASONS[code]}.` : '';
    const id = /^[0-9a-f]{16}$/.test(ev.id) ? ` (record ${ev.id})` : '';
    return `Explain this ATP decision to me${id}: ${LABEL[kindOf(ev)]}.${reason} Only explain it. Don't change my policy or settings, and don't retry the action.`;
  }
  $('ask').addEventListener('click', async () => {
    const ev = current(); if (!ev) return;
    const sent = await request('ui/message', { role: 'user', content: [{ type: 'text', text: question(ev) }] }, 60000).then((r) => !r.isError, () => false);
    $('asked').hidden = false;
    setText('asked', sent ? "Asked in the chat. The action's name was left out, because an agent chose it." : "The chat app didn't accept the question.");
  });

  // ---- Start ----
  const tell = () => { const height = Math.ceil($('card').getBoundingClientRect().height); post({ method: 'ui/notifications/size-changed', params: { height } }); };
  async function start() {
    rest(null);
    try {
      const result = await request('ui/initialize', { appInfo: { name: 'atp-agent-watch', version: '1' }, appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] }, protocolVersion: '2026-01-26' });
      canAsk = Boolean(result.hostCapabilities?.message);
      hostSays(result.hostContext);
      post({ method: 'ui/notifications/initialized', params: {} });
    } catch { misses = 1; lose(); return; }
    if (typeof ResizeObserver === 'function') new ResizeObserver(tell).observe($('card'));
    for (;;) {
      if (stopped) return;
      if (!document.hidden) await refresh();
      await new Promise((resolve) => setTimeout(resolve, misses > 1 ? 15000 : 4000));
    }
  }
  start();
})();
