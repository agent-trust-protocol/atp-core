'use strict';
// The Agent Watch card. It talks only to the chat app that shows it, by the
// MCP Apps messages, and asks for one read-only tool. Values from the record
// are set as text, never as markup, and what Ask sends comes from boundary.js.
{
  const W = self.AtpWords; const B = self.AtpBoundary;
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  const KINDS = ['allow', 'hold', 'deny'];
  const COUNT_WORDS = { allow: 'allowed', hold: 'needing approval', deny: 'denied' };
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const CLAUDE = 'Claude Code';

  let data = null; let events = []; // newest first
  // `chosen` is the decision a person picked, kept as the record itself: the list holds only the newest few,
  // and a picked one that newer ones push off it must not turn into a different decision under the person's hand.
  let state = 'wait'; let misses = 0; let chosen = null; let filter = 'all'; let full = false; let canAsk = false; let stopped = false;
  const newest = () => events[0] ?? null;
  const shown = () => chosen ?? newest();
  const nameOf = (ev) => W.nameOf(ev);
  const OWN = ' (your own agent)';
  /** Shortened in the middle when it has to be, so the words that say whose agent it is always stay. */
  const short = (text, max) => {
    if (text.length <= max) return text;
    const tail = text.endsWith(OWN) && max > OWN.length + 2 ? OWN : '';
    return `${text.slice(0, max - tail.length - 1)}…${tail}`;
  };
  const agentOf = (ev) => short(ev.agentName ?? 'Unnamed agent', 80);
  /** Only a known runtime's tool has a name in ATP's own words. Anything else is quoted, so it never reads as them. */
  const said = (ev, max = Infinity) => { const name = short(nameOf(ev), max); return (ev.source === 'claude-code' || ev.source === 'hermes') && name !== ev.action ? name : `“${name}”`; };
  const missing = () => (data?.trail?.expected ?? 0) > (data?.trail?.total ?? 0);
  // What the server could see of Claude Code's own settings: 'all', 'some', 'none', or null when unreadable. A project's settings are out of its sight.
  const guardOff = () => data?.claudeChecked === 'none';
  const guardPart = () => data?.claudeChecked === 'some';
  const GUARD_WORDS = {
    none: "ATP's check isn't in your own Claude Code settings. Unless a project's settings add it, Claude Code can act without asking ATP. To add it, run: atp guard install claude-code",
    some: "ATP's check in your Claude Code settings covers only some tools, so Claude Code can use the others without asking ATP. To cover every tool, run: atp guard install claude-code",
  };
  const say = (text) => { $('announce').textContent = text; };
  function clock(time) {
    const at = new Date(time);
    if (Number.isNaN(at.getTime())) return 'an unknown time';
    const hour = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return at.toDateString() === new Date().toDateString() ? hour : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hour}`;
  }

  // ---- Small builders. Every word goes in as text, never as markup. ----
  const el = (tag, props = {}, ...kids) => { const n = document.createElement(tag); for (const [k, v] of Object.entries(props)) n.setAttribute(k, v); n.append(...kids); return n; };
  const sv = (tag, attrs = {}, ...kids) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.append(...kids); return n; };
  const icon = (kind, attrs = {}) => sv('svg', { class: 'ico', 'aria-hidden': 'true', ...attrs }, sv('use', { href: `#i-${kind}` }));
  const verdict = (node, kind) => { node.dataset.verdict = kind; node.replaceChildren(icon(kind), W.LABEL[kind]); };

  // ---- The command floor: the agents on the left, one gate, one action. ----
  const floors = { cardFloor: { run: 0, key: null }, panelFloor: { run: 0, key: null } };
  /** Up to three agents: the one asking, Claude Code, then the latest others. In a fixed order, so nobody jumps about. */
  function lineUp(ev) {
    const names = [...new Set([agentOf(ev), CLAUDE, ...events.map(agentOf)])].slice(0, 3);
    return names.sort((a, b) => (b === CLAUDE) - (a === CLAUDE) || (a < b ? -1 : 1));
  }
  function drawFloor(id, ev, animate) {
    const box = $(id); const floor = floors[id];
    const w = box.clientWidth; const h = box.clientHeight;
    if (!w || !h || !ev) return;
    const agents = lineUp(ev);
    const key = [ev.id, ev.decision, w, h, guardOff(), ...agents].join('\n');
    if (key === floor.key) return; // nothing changed: leave a running animation alone
    floor.key = key;
    const mine = ++floor.run;
    const small = w < 420; const kind = W.kindOf(ev);
    const gx = Math.round(w * (small ? .56 : .54)); const gy = (h - 40) / 2 + 4; const ax = w - (small ? 44 : 72); const step = (h - 62) / 3;
    const svg = sv('svg', { viewBox: `0 0 ${w} ${h}` });
    const lines = sv('g'); const top = sv('g');
    const room = Math.max(6, Math.floor((gx - 48 - 64) / 7.4)); // letters that fit before the gate
    let path = null;
    agents.forEach((name, i) => {
      const off = name === CLAUDE && guardOff();
      const words = off ? short('Claude Code: check not set', room) : name.endsWith(OWN) && room < name.length ? short(`Yours: ${name.slice(0, -OWN.length)}`, room) : short(name, room);
      const y = gy + (i - (agents.length - 1) / 2) * step; const asking = name === agentOf(ev); const from = 48 + words.length * 7.4;
      const d = `M${from} ${y} C${(from + gx) / 2} ${y} ${(from + gx) / 2} ${gy} ${gx - 40} ${gy}`;
      if (!off || asking) lines.append(sv('path', { class: 'route', d }));
      if (asking) path = d;
      top.append(sv('g', asking ? {} : { class: 'dim' }, sv('g', { transform: `translate(20 ${y})` }, sv('rect', { class: 'bot-body', x: -13, y: -11, width: 26, height: 21, rx: 7 }), sv('rect', { class: 'visor', x: -8.5, y: -6, width: 17, height: 9, rx: 4 }), sv('circle', { class: 'eye', cx: -3.4, cy: -1.5, r: 1.6 }), sv('circle', { class: 'eye', cx: 3.4, cy: -1.5, r: 1.6 })), sv('text', { x: 41, y }, words)));
    });
    // The chat's own agent never asks ATP, so it has no line to the gate.
    top.append(sv('g', { class: 'apart' }, sv('path', { class: 'fence', d: `M0 ${h - 42} H${w}` }), sv('g', { transform: `translate(20 ${h - 22})` }, sv('rect', { class: 'ghost', x: -13, y: -11, width: 26, height: 21, rx: 7 }), sv('circle', { class: 'ghost-eye', cx: -3.4, cy: -1, r: 1.8 }), sv('circle', { class: 'ghost-eye', cx: 3.4, cy: -1, r: 1.8 })), sv('text', { x: 41, y: h - 22 }, 'This chat: not checked by ATP')));
    const out = `M${gx + 40} ${gy} L${ax - 24} ${gy}`;
    lines.append(sv('path', { class: 'route', d: out }));
    const badge = icon(kind, { class: 'ico badge', x: 14, y: -58, width: 30, height: 30 });
    const gate = sv('g', { transform: `translate(${gx} ${gy})` },
      sv('path', { class: 'shield', d: 'M0 -46 C13 -39 24 -38 33 -39 L33 -11 C33 10 19 26 0 36 C-19 26 -33 10 -33 -11 L-33 -39 C-24 -38 -13 -39 0 -46 Z' }),
      sv('image', { href: $('mark').getAttribute('src'), x: -21, y: -32, width: 42, height: 39 }), badge);
    const thing = sv('g', { transform: `translate(${ax} ${gy})`, ...(kind === 'allow' ? {} : { class: 'dim' }) }, sv('rect', { class: 'desk', x: -20, y: -20, width: 40, height: 40, rx: 7 }), sv('path', { class: 'slat', d: 'M-10 -8H10M-10 0H10M-10 8H4' }));
    svg.append(lines, gate, thing, top, sv('text', { x: w - 10, y: gy + 38, 'text-anchor': 'end' }, said(ev, small ? 13 : 24)));
    const paths = [path, ...(kind === 'allow' ? [out] : [])].map((d) => sv('path', { class: 'route on', d }));
    const dot = sv('circle', { class: 'packet', r: 7 });
    const finish = () => { svg.dataset.verdict = kind; lines.append(...paths); if (kind === 'allow') dot.remove(); else { dot.setAttribute('cx', gx - 47); dot.setAttribute('cy', gy); svg.append(dot); } badge.style.visibility = ''; };
    box.replaceChildren(svg);
    if (!animate || calm.matches || document.hidden || typeof paths[0].getPointAtLength !== 'function') { finish(); return; }
    badge.style.visibility = 'hidden';
    svg.append(dot);
    let leg = 0; let began = null;
    lines.append(paths[0]); paths[0].style.visibility = 'hidden';
    const tick = (now) => {
      if (floor.run !== mine) return;
      began ??= now;
      const t = Math.min(1, (now - began) / (leg ? 520 : 820)); const line = paths[leg];
      const at = line.getPointAtLength(line.getTotalLength() * (1 - (1 - t) ** 3));
      dot.setAttribute('cx', at.x); dot.setAttribute('cy', at.y);
      if (t < 1) { requestAnimationFrame(tick); return; }
      if (leg === 0) { paths[0].style.visibility = ''; svg.dataset.verdict = kind; badge.style.visibility = ''; }
      if (leg === 0 && paths[1]) { leg = 1; began = null; lines.append(paths[1]); requestAnimationFrame(tick); return; }
      finish();
    };
    requestAnimationFrame(tick);
  }

  // ---- The words ----
  const whoLine = (ev) => (ev.source === 'agent' ? `${agentOf(ev)} wrote this name at ${clock(ev.time)}` : `${agentOf(ev)} asked at ${clock(ev.time)}`);
  /** Where a decision that waits for a person belongs. Never here. */
  const ASKS = ['ask_user', 'escalated_to_runtime']; // what Claude Code and Hermes record when they were told to ask the person
  const hostOf = (ev) => (Object.hasOwn(W.HOST, ev.source) ? W.HOST[ev.source] : 'the agent');
  const whereOf = (ev) => (W.kindOf(ev) !== 'hold' ? '' : ASKS.includes(ev.enforcement) ? (ev.outcome ? '' : `Answer it in ${hostOf(ev)}, not in this chat.`) : "It can't be approved from here. If you want it done, do it yourself.");
  /** A long name is set small. */
  const title = (node, ev) => { const name = nameOf(ev); node.textContent = said(ev); node.classList.toggle('long', name.length > 40); };

  function render(animate = false) {
    const last = newest(); const lost = state === 'lost';
    $('app').classList.toggle('lost', lost || state === 'broken');
    for (const s of document.querySelectorAll('[data-live]')) { s.dataset.state = state; s.textContent = { wait: 'Connecting', live: 'Live', lost: 'Lost contact', broken: 'Out of date' }[state]; }
    $('noData').hidden = Boolean(data) || !lost;
    $('cardBody').hidden = !last; $('cardActs').hidden = !last; $('cardFoot').hidden = !last; $('cardEmpty').hidden = Boolean(last) || !data || missing();
    for (const p of document.querySelectorAll('[data-missing]')) { p.hidden = !missing(); if (missing()) p.textContent = `Records are missing. The last receipt ATP wrote counts ${data.trail.expected}, and there ${data.trail.total === 1 ? 'is' : 'are'} ${data.trail.total} now. In Terminal, run: atp audit verify`; }
    const open = full && Boolean(last); // with no decision, the full view has nothing true to show: the card says so instead
    $('card').hidden = open; $('panel').hidden = !open;
    for (const b of document.querySelectorAll('[data-ask]')) b.hidden = !canAsk;
    if (!last) return;
    if (full) { renderPanel(shown()); drawFloor('panelFloor', shown(), animate); return; }
    verdict($('cVerdict'), W.kindOf(last));
    title($('cAction'), last); $('cWho').textContent = whoLine(last); $('cLine').textContent = W.explain(last).headline;
    $('cWhere').textContent = whereOf(last); $('cWhere').hidden = !whereOf(last);
    const n = { allow: data.today.allowed, hold: data.today.needsApproval, deny: data.today.denied };
    $('cCounts').replaceChildren(...KINDS.map((k) => el('li', { 'data-verdict': k }, icon(k), el('b', {}, `${n[k]}${data.today.partial ? '+' : ''}`), COUNT_WORDS[k])), el('li', { class: 'fine' }, 'today'));
    $('cProblem').hidden = !(guardOff() || guardPart() || lost);
    $('cProblem').textContent = lost ? "Newer decisions won't show until contact is back. Your agents may still be asking." : GUARD_WORDS[guardOff() ? 'none' : 'some'];
    drawFloor('cardFloor', last, animate);
  }
  function renderPanel(ev) {
    const x = W.explain(ev);
    verdict($('dVerdict'), x.kind);
    title($('dAction'), ev); $('dWho').textContent = whoLine(ev);
    $('dHead').textContent = x.headline; $('dRan').textContent = x.ran;
    $('dWhy').textContent = x.known ? x.why : "ATP gave a reason this screen has no plain words for. The Agent Watch page shows it: atp watch";
    $('dNext').textContent = x.next ?? ''; $('dNext').hidden = !x.next;
    $('dCmdBox').hidden = !x.command; $('dCmd').textContent = x.command ?? '';
    $('newest').hidden = ev === newest();
    $('dGone').hidden = events.includes(ev);
    const lastClaude = events.find((e) => e.source === 'claude-code');
    const asked = lastClaude ? ` It last asked at ${clock(lastClaude.time)}.` : '';
    const rows = [
      guardOff() ? ['deny', CLAUDE, "Its check isn't in your own settings. Unless a project's settings add it, it isn't asking ATP."]
        : guardPart() ? ['hold', CLAUDE, `Its check covers only some tools. It can use the others without asking ATP.${asked}`]
          : data.claudeChecked === 'all' ? ['allow', CLAUDE, `Its check is on in your settings, for every tool.${asked}`] : ['none', CLAUDE, `ATP couldn't read its settings.${asked}`],
      ['none', 'Your own agents', "Checked only where their code asks. ATP can't see the rest."],
      ['none', "This chat's agent", "Not checked. ATP can't see or stop what it does."],
    ];
    $('whoList').replaceChildren(...rows.map(([k, name, words]) => el('li', k === 'none' ? {} : { 'data-verdict': k }, k === 'none' ? el('span', { class: 'open', 'aria-hidden': 'true' }) : icon(k), el('span', {}, el('b', {}, name), ` ${words}`))));
    $('proof').hidden = !data.head;
    if (data.head) $('match').textContent = `Record ${data.head.count}, code ${data.head.hash.slice(0, 16)}…`;
    for (const b of $('chips').children) b.setAttribute('aria-pressed', String(b.dataset.filter === filter));
    const listed = events.filter((e) => filter === 'all' || W.kindOf(e) === filter); const keep = document.activeElement?.dataset?.id;
    $('list').replaceChildren(...listed.map((e) => { const k = W.kindOf(e); return el('li', { 'data-verdict': k }, el('button', { 'data-id': e.id, 'aria-current': String(e === ev) }, icon(k), el('b', {}, said(e, 60)), el('span', {}, clock(e.time)), el('span', { class: 'fine' }, `${W.LABEL[k]} · ${agentOf(e)}`))); }));
    if (keep) [...$('list').querySelectorAll('button')].find((b) => b.dataset.id === keep)?.focus();
    $('listNote').textContent = data.more ? `Showing ${listed.length} of the newest ${events.length} decisions. The Agent Watch page has them all: atp watch` : listed.length ? 'Showing all of them.' : 'None yet.';
  }

  // ---- Messages to and from the chat app ----
  let nextId = 1; const waiting = new Map(); let modes = []; let mode = null;
  // Why '*', and why the listener below checks who sent a message and not event.origin:
  // The MCP Apps standard (2026-01-26, "Transport Layer" and "Sandbox proxy") has the card post to window.parent
  // with '*'. The parent is the chat app's sandbox frame, on an origin of the app's choosing that the card is never
  // told, so there is no origin to name or to compare. Naming a guessed one would stop every message.
  // What holds instead: the card sends to window.parent alone and takes messages from window.parent alone, as the
  // standard's own client does. Nothing sent is secret (fixed words, a record ID, a height), and nothing received
  // is run or set as markup. A frame that could stand in as the parent could already draw its own card.
  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  function request(method, params, ms = 10000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error('no answer')); }, ms);
      waiting.set(id, (message) => { clearTimeout(timer); waiting.delete(id); if (message.error) reject(new Error('refused')); else resolve(message.result ?? {}); });
      post({ id, method, params });
    });
  }
  function hostSays(context) {
    if (context?.theme === 'light' || context?.theme === 'dark') document.documentElement.dataset.theme = context.theme;
    if (Array.isArray(context?.availableDisplayModes)) modes = context.availableDisplayModes;
    if (typeof context?.displayMode === 'string' && context.displayMode !== mode) {
      const before = mode; mode = context.displayMode;
      if (mode === 'fullscreen' || before === 'fullscreen') { full = mode === 'fullscreen'; if (!full) chosen = null; render(); }
    }
  }
  // The sender is checked by window, not by origin: see the note above `post`.
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.method === undefined) waiting.get(message.id)?.(message);
    else if (message.method === 'ui/notifications/host-context-changed') hostSays(message.params);
    else if (message.method === 'ui/resource-teardown') { stopped = true; post({ id: message.id, result: {} }); }
    else if (message.method === 'ping') post({ id: message.id, result: {} });
    else if (message.id !== undefined) post({ id: message.id, error: { code: -32601, message: 'Method not found' } });
  });
  function broken() {
    for (const s of document.querySelectorAll('[data-live]')) { s.dataset.state = 'lost'; s.textContent = 'Out of date'; }
    $('app').classList.add('lost');
    say("This card couldn't show a decision, so it may be out of date. In Terminal, run: atp audit");
    $('stuck').hidden = false;
  }
  async function refresh() {
    let body = null;
    try { const result = await request('tools/call', { name: 'agent_watch_card', arguments: {} }); if (!result.isError) body = result.structuredContent; } catch { /* counted as a miss below */ }
    if (!body || body.error || !Array.isArray(body.events) || !body.today) { if (++misses > 1 && state !== 'lost') { state = 'lost'; render(); } return; }
    const before = newest()?.id;
    misses = 0; $('stuck').hidden = true; state = 'live'; data = body; events = [...body.events].reverse();
    // Take the fresh copy of a picked decision (it may now say how the action ended); keep the old one if the list has moved past it.
    if (chosen) chosen = events.length ? events.find((ev) => ev.id === chosen.id) ?? chosen : null;
    const last = newest(); const isNew = Boolean(last) && last.id !== before;
    render(isNew);
    if (isNew && before) say(`${W.LABEL[W.kindOf(last)]}. ${agentOf(last)} asked for ${said(last, 80)}`);
  }

  // ---- What the buttons do ----
  function openPanel(open) {
    full = open; if (!open) chosen = null;
    render();
    $(open ? 'panelTitle' : 'open').focus();
    if (modes.includes('fullscreen')) request('ui/request-display-mode', { mode: open ? 'fullscreen' : 'inline' }).then((r) => { mode = r.mode ?? mode; }, () => {});
  }
  async function ask(ev) {
    if (!ev) return;
    const sent = await request('ui/message', { role: 'user', content: [{ type: 'text', text: B.question(ev, B.reasonOf(W.codeOf(ev))) }] }, 60000).then((r) => !r.isError, () => false);
    if (sent && full) openPanel(false);
    say(sent ? 'Asked in the chat.' : "The chat app didn't take the question.");
  }
  function copy(button) {
    const text = button.parentElement.querySelector('code').textContent;
    const done = (words) => { button.textContent = words; setTimeout(() => { button.textContent = 'Copy'; }, 1600); };
    (navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'))).then(() => done('Copied'), () => done('Select it'));
  }
  $('app').addEventListener('click', (event) => {
    const b = event.target.closest('button'); if (!b) return;
    if (b.dataset.filter) { filter = b.dataset.filter; render(); }
    else if (b.dataset.id) { chosen = events.find((ev) => ev.id === b.dataset.id) ?? null; render(); say(`Showing ${said(shown(), 80)}.`); }
    else if (b.hasAttribute('data-copy')) copy(b);
  });
  $('open').addEventListener('click', () => openPanel(true));
  $('close').addEventListener('click', () => openPanel(false));
  $('newest').addEventListener('click', () => { chosen = null; render(); $('panelTitle').focus(); });
  $('cardAsk').addEventListener('click', () => ask(newest()));
  $('panelAsk').addEventListener('click', () => ask(shown()));

  // ---- Start ----
  async function start() {
    try {
      const result = await request('ui/initialize', { appInfo: { name: 'atp-agent-watch', version: '1' }, appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] }, protocolVersion: '2026-01-26' });
      canAsk = Boolean(result.hostCapabilities?.message);
      hostSays(result.hostContext);
      post({ method: 'ui/notifications/initialized', params: {} });
    } catch { state = 'lost'; render(); return; }
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        post({ method: 'ui/notifications/size-changed', params: { height: Math.ceil($('app').getBoundingClientRect().height) } });
        const ev = full ? shown() : newest();
        if (ev) drawFloor(full ? 'panelFloor' : 'cardFloor', ev, false);
      }).observe($('app'));
    }
    while (!stopped) {
      // One decision that can't be drawn must not end the updates, or leave the card saying Live.
      try { if (!document.hidden) await refresh(); } catch { state = 'broken'; broken(); }
      await new Promise((resolve) => setTimeout(resolve, misses > 1 ? 15000 : 4000));
    }
  }
  start();
}
