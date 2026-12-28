'use strict';
// Agent Watch, the live page (`atp watch`). It polls ./events.json for the
// decisions recorded in the audit trail, plays each new one through the scene,
// and explains it with words.js. It only reads: nothing here can approve or run
// an action. Every value from a record is set as text, never parsed as markup.

const { kindOf, LABEL, HOST, nameOf, explain, cap } = AtpWords;
const $ = (id) => document.getElementById(id);
const now = () => Date.now();
async function read(path) {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
const make = (tag, props = {}, ...children) => { const el = Object.assign(document.createElement(tag), props); el.append(...children); return el; };
const NS = 'http://www.w3.org/2000/svg';
function icon(kind) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `#i-${kind}`);
  svg.append(use);
  return svg;
}

// ---- Times -----------------------------------------------------------------

const clock = (t, seconds) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) });
const dayKey = (t) => new Date(t).toDateString();
const timed = (ev) => typeof ev.time === 'string' && !Number.isNaN(Date.parse(ev.time));
const dayOf = (ev) => (timed(ev) ? dayName(ev.time) : 'No time recorded');
function dayName(t) {
  const today = new Date(now());
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (dayKey(t) === dayKey(today)) return 'Today';
  if (dayKey(t) === dayKey(yesterday)) return 'Yesterday';
  return new Date(t).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// ---- Command floor ---------------------------------------------------------

const stage = $('stage'); const segA = $('segA'); const segB = $('segB');
const gate = $('gate'); const vault = $('vault'); const packet = $('packet');
const EASE = 'cubic-bezier(.65,0,.35,1)';
const narrow = matchMedia('(max-width: 700px)');
const PLACES = {
  wide: { box: '0 0 800 420', desk: [175, 262], gate: [400, 205], vault: [640, 148], agent: [95, 330], cut: 24 },
  narrow: { box: '0 0 380 345', desk: [72, 206], gate: [196, 160], vault: [314, 108], agent: [72, 284], cut: 15 },
};
let place = PLACES.wide; let DESK; let GATE; let VAULT; let HOLD;
function layFloor() {
  place = narrow.matches ? PLACES.narrow : PLACES.wide;
  stage.setAttribute('viewBox', place.box);
  for (const id of ['desk', 'gate', 'vault', 'agent']) $(id).setAttribute('transform', `translate(${place[id].join(' ')})`);
  const line = (a, b) => `M${a.join(' ')} L${b.join(' ')}`;
  for (const [ids, d] of [[['baseA', 'segA'], line(place.desk, place.gate)], [['baseB', 'segB'], line(place.gate, place.vault)]]) for (const id of ids) $(id).setAttribute('d', d);
  for (const seg of [segA, segB]) seg.style.setProperty('--len', String(seg.getTotalLength()));
  [DESK, GATE, VAULT] = [place.desk, place.gate, place.vault].map(([x, y]) => ({ x, y }));
  const reach = Math.hypot(GATE.x - DESK.x, GATE.y - DESK.y);
  const stop = 1 - 66 / reach; // just in front of the gate
  HOLD = { x: DESK.x + (GATE.x - DESK.x) * stop, y: DESK.y + (GATE.y - DESK.y) * stop };
  fitLabels();
}
function fitLabels() {
  for (const label of stage.querySelectorAll('.label')) {
    const width = label.querySelector('text').getComputedTextLength() + 20;
    label.querySelector('rect').setAttribute('x', String(-width / 2));
    label.querySelector('rect').setAttribute('width', String(width));
  }
}
const cut = (s) => { const t = String(s); return t.length > place.cut ? `${t.slice(0, place.cut - 1)}…` : t; };

let run = 0; // bumps on every jump, so a running sequence knows to stop
const moving = new Set();
const reduced = () => $('motion').checked;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function animate(el, frames, options) {
  const a = el.animate(frames, { fill: 'forwards', easing: EASE, ...options });
  moving.add(a);
  return a.finished.then(() => true, () => false).finally(() => moving.delete(a));
}
function stopAll() { for (const a of [...moving, ...packet.getAnimations(), ...segA.getAnimations(), ...segB.getAnimations()]) a.cancel(); moving.clear(); }
const at = (p) => `translate(${p.x}px, ${p.y}px)`;
function travel(from, to, duration, tone, { fadeIn = true, fadeOut = false, easing = EASE } = {}) {
  packet.dataset.kind = tone;
  return animate(packet, [{ transform: at(from), opacity: fadeIn ? 0 : 1 }, { transform: at(from), opacity: 1, offset: 0.06 }, { transform: at(to), opacity: fadeOut ? 0 : 1 }], { duration, easing });
}
function draw(seg, tone, duration) {
  seg.dataset.tone = tone;
  seg.classList.remove('on');
  return animate(seg, [{ strokeDashoffset: seg.getTotalLength() }, { strokeDashoffset: 0 }], { duration }).then((done) => { if (done) seg.classList.add('on'); });
}

/** Resting scene: allowed goes through, needs approval waits at the gate, denied stops there. */
function rest(ev) {
  stopAll();
  const kind = ev ? kindOf(ev) : null;
  segA.classList.toggle('on', Boolean(ev)); segA.dataset.tone = kind ?? 'read';
  segB.classList.toggle('on', kind === 'allow'); segB.dataset.tone = 'allow';
  gate.dataset.state = kind ?? 'idle';
  vault.dataset.lit = String(kind === 'allow');
  packet.classList.toggle('waiting', kind === 'hold');
  packet.dataset.kind = kind ?? 'read';
  packet.style.transform = at(HOLD);
}
async function playScene(ev) {
  const token = ++run;
  const kind = kindOf(ev);
  if (!reduced() && !$('layout').classList.contains('list')) {
    stopAll();
    packet.classList.remove('waiting');
    vault.dataset.lit = 'false'; segB.classList.remove('on'); gate.dataset.state = 'pending';
    await Promise.all([travel(DESK, HOLD, 900, 'read'), draw(segA, 'read', 900)]);
    if (token !== run) return;
    await wait(260);
    if (token !== run) return;
    gate.dataset.state = kind; segA.dataset.tone = kind;
    if (kind === 'allow') await Promise.all([travel(HOLD, VAULT, 820, 'allow', { fadeIn: false, fadeOut: true }), draw(segB, 'allow', 760)]);
    if (kind === 'deny') {
      const back = { x: GATE.x + (DESK.x - GATE.x) * 0.6, y: GATE.y + (DESK.y - GATE.y) * 0.6 };
      await Promise.all([
        animate(gate.querySelector('.gate-body'), [0, -4, 4, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 320, easing: 'ease-out', fill: 'none' }),
        travel(HOLD, back, 520, 'deny', { fadeIn: false, fadeOut: true, easing: 'cubic-bezier(.2,.9,.3,1)' }),
      ]);
    }
    if (token !== run) return;
  }
  rest(ev);
}

// ---- State and panels ------------------------------------------------------

const PAGE = 20;
const KEEP = 6000; // decisions held by the page
let events = []; // oldest first
const seen = new Map(); // record id -> the event in the list
let more = false; // there are decisions older than events[0] to load
let limited = false; // the record may go further back than this page can
let selected = null;
let following = true; // the panel moves to each new decision until an older one is picked
let unread = 0; // new decisions since then
let filter = 'all'; let who = ''; let shown = PAGE; let loadingOlder = false; let listDay = null;
let trail = null; let most = 0; // most: the largest record seen since the page was opened
let custody = null; let partial = false; // partial: today may hold more than ATP Shield sent
let check = null; let checkFailed = null; let checking = false;
let covered = new Set(); // the decisions already here when the last check began
let broken = false; // a decision could not be drawn, so this page may be behind until it is loaded again
let lost = false; let lastGood = null; let first = true;

/** What is known about a record's signature. Carrying one is not the same as having it checked. */
function signatureText(ev) {
  if (ev.signed === undefined) return '—';
  if (!ev.signed) return "None. This record doesn't show who wrote it.";
  if (!check || !covered.has(ev.id)) return 'Carries one, not checked yet';
  return `Carries one. The ${clock(check.at)} check found ${check.ok ? 'no changes' : 'a problem in the record'}.`;
}
const floorTitle = (ev) => { $('sceneTitle').textContent = `${lost ? 'LAST KNOWN' : 'LIVE'}${ev?.profile ? ` / ${ev.profile.toUpperCase()}` : ''}`; };
function showDecision(ev) {
  selected = ev?.id ?? null;
  $('decided').hidden = !ev; $('nothing').hidden = Boolean(ev);
  $('evidence').dataset.empty = String(!ev);
  if (!ev) {
    $('sceneNote').textContent = 'Waiting for the first decision';
    floorTitle(); $('agentLabel').textContent = 'Agent'; $('vaultLabel').textContent = 'Action';
    fitLabels();
    return;
  }
  const say = explain(ev);
  $('outcome').dataset.verdict = say.kind;
  $('outcomeIcon').setAttribute('href', `#i-${say.kind}`);
  $('outcomeText').textContent = LABEL[say.kind];
  $('action').textContent = nameOf(ev);
  $('who').textContent = `${ev.agentName ?? 'Unnamed agent'} · ${dayOf(ev)}${timed(ev) ? `, ${clock(ev.time)}` : ''}`;
  $('headline').textContent = say.headline;
  $('why').textContent = say.why;
  $('ran').textContent = say.ran;
  $('next').hidden = !say.next;
  $('nextText').textContent = say.next ?? '';
  $('cmdBox').hidden = !say.command;
  $('cmd').textContent = say.command ?? '';
  const rows = [
    ['Decision', ev.decision], ['Exact reason', ev.reason ?? 'none recorded'],
    ['Action', ev.source === 'agent' ? `${ev.action} (a label your agent's code wrote)` : `${ev.action} (the tool's name; ATP doesn't keep what was in the request)`],
    ['Category', ev.category ?? '—'], ['Policy', ev.profile ?? '—'],
    ['Decided by', ev.custody === 'service' ? 'ATP Shield' : 'ATP on this computer, in your account'],
    ['Agent identity', ev.agent ?? `None recorded. The request came through ${HOST[ev.source] ?? 'a hook'}.`],
    ['Signature', signatureText(ev)],
    ['Time', timed(ev) ? `${clock(ev.time, true)} here, ${ev.time} UTC` : 'None recorded'], ['Record ID', ev.id],
  ];
  $('techList').replaceChildren(...rows.flatMap(([k, v]) => [make('dt', { textContent: k }), make('dd', { textContent: v })]));
  $('tech').open = $('tech').open || !say.known;
  $('sceneNote').textContent = `${LABEL[say.kind]}: ${nameOf(ev)}`;
  floorTitle(ev);
  $('agentLabel').textContent = cut(ev.agentName ?? 'Agent');
  $('vaultLabel').textContent = cut(nameOf(ev));
  fitLabels();
}

function showUnread() {
  $('newest').hidden = unread === 0;
  $('newest').textContent = `Show ${plural(unread, 'new decision')}`;
}

const matches = (ev) => (filter === 'all' || kindOf(ev) === filter) && (!who || (ev.agentName ?? '') === who);
function showList({ focus } = {}) {
  listDay = dayKey(now());
  const list = events.filter(matches).reverse();
  const box = $('events');
  const groups = [];
  let day = null; let ol;
  for (const ev of list.slice(0, shown)) {
    if (dayOf(ev) !== day) {
      day = dayOf(ev);
      ol = make('ol');
      groups.push(make('h3', { textContent: day }), ol);
    }
    const kind = kindOf(ev);
    const tag = make('span', { className: 'tag' }, icon(kind), LABEL[kind]);
    tag.dataset.verdict = kind;
    const agent = make('span', { className: 'by', textContent: ev.agentName ?? 'Unnamed agent' });
    if (ev.signed === false) agent.append(make('span', { className: 'unsigned', textContent: ' · unsigned' }));
    const time = make('time', timed(ev) ? { textContent: clock(ev.time), dateTime: ev.time } : { textContent: '—' });
    const button = make('button', { type: 'button', className: 'row' }, tag, make('span', { className: 'what', textContent: nameOf(ev) }), agent, time);
    button.dataset.id = ev.id;
    button.tabIndex = -1;
    button.setAttribute('aria-current', String(ev.id === selected));
    ol.append(make('li', {}, button));
  }
  const had = box.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  box.replaceChildren(...groups);
  const rows = [...box.querySelectorAll('.row')];
  const target = rows.find((r) => r.dataset.id === selected) ?? rows[0];
  if (target) target.tabIndex = 0;
  if (had) rows.find((r) => r.dataset.id === had)?.focus({ preventScroll: true });
  if (focus !== undefined) (rows[focus] ?? $('timelineTitle')).focus();
  const left = list.length - Math.min(shown, list.length);
  $('older').hidden = left === 0 && !more;
  $('older').disabled = loadingOlder || (left === 0 && lost);
  $('older').textContent = loadingOlder ? 'Loading…' : left === 0 ? 'Load older decisions' : `Show ${Math.min(PAGE, left)} older${more ? '' : ` (${left} left)`}`;
  $('limit').hidden = !limited || more || left > 0;
  $('limit').textContent = custody === 'service' ? 'ATP Shield sends this page only its latest decisions, so older ones may exist.' : "This page doesn't go back further. Older decisions may exist: atp audit --limit 20000 lists more.";
  $('none').hidden = list.length > 0;
  $('none').textContent = events.length ? `No decisions match these filters${more ? ' yet. Older ones may' : ''}.` : 'Decisions will be listed here, newest first.';
  for (const chip of $('chips').children) {
    const f = chip.dataset.filter;
    const n = events.filter((ev) => (f === 'all' || kindOf(ev) === f) && (!who || ev.agentName === who)).length;
    chip.setAttribute('aria-pressed', String(f === filter));
    chip.textContent = `${f === 'all' ? 'All' : LABEL[f]} ${n}${more ? '+' : ''}`; // + : older ones are not loaded
  }
}

const unsignedText = (n) => (n ? ` ${plural(n, 'record')} ${n === 1 ? 'has' : 'have'} no signature.` : '');
function showHealth() {
  const total = trail?.total ?? 0;
  const newer = check ? total - check.total : 0;
  let state = 'unchecked'; let line = 'Not checked yet'; let sub = `${plural(total, 'record')}, counting what Claude Code reported afterwards.${unsignedText(trail?.unsigned)}`;
  if (custody === 'service') {
    state = 'shield'; line = 'Kept by ATP Shield'; sub = "Your account can't read or check that record. The administrator of this computer can.";
  } else if (checking) {
    state = 'checking'; line = 'Checking…';
  } else if (check && !check.ok) {
    state = 'bad'; line = `${plural(check.problemCount, 'problem')} found`;
    sub = `Checked at ${clock(check.at)}. ${cap(check.problems[0])}. Don't rely on this record until you know why. Run atp audit verify for the full list.`;
  } else if (total < (trail?.expected ?? 0)) { // so an emptied record is not a first visit, even to a page opened afterwards
    state = 'bad'; line = 'Records are missing';
    sub = `The last receipt ATP wrote counts ${plural(trail.expected, 'record')}, and there ${total === 1 ? 'is' : 'are'} ${total.toLocaleString()} now. Run atp audit verify.`;
  } else if (total < most) {
    state = 'bad'; line = 'Your record got smaller';
    sub = `It had ${plural(most, 'record')} earlier and has ${total.toLocaleString()} now, so some are gone. Run atp audit verify.`;
  } else if (!total) {
    state = 'none'; line = 'Nothing recorded yet'; sub = 'Your record starts with the first decision.';
  } else if (checkFailed) {
    line = "The check didn't finish"; sub = `${cap(checkFailed)}. Try again, or run atp audit verify.`;
  } else if (check && check.unsigned === check.total) {
    state = 'unsigned'; line = 'Not signed';
    sub = `The ${clock(check.at)} check found nothing wrong in ${plural(check.total, 'record')}, but none are signed, so a change could go unnoticed. Run atp identity create to sign new ones.`;
  } else if (check) {
    state = newer > 0 ? 'stale' : 'ok'; line = 'No changes found';
    sub = `Checked at ${clock(check.at)}, covering ${plural(check.total, 'record')}.${unsignedText(check.unsigned)}${newer > 0 ? ` ${plural(newer, 'newer record')} not checked yet.` : ''}`;
  }
  $('firstVisit').hidden = !total && state === 'bad';
  $('health').dataset.state = state;
  if ($('healthLine').textContent !== line) $('healthLine').textContent = line;
  $('healthSub').textContent = sub;
  $('check').hidden = state === 'none' || state === 'shield';
  $('check').disabled = checking || lost;
  $('check').textContent = check ? 'Check again' : 'Check the record';
}

function showCounts(today) {
  for (const [id, key] of [['nAllow', 'allow'], ['nHold', 'require_approval'], ['nDeny', 'deny']]) $(id).textContent = String(today?.[key] ?? 0);
}
function showContact(problem) {
  document.documentElement.classList.toggle('lost', lost);
  $('badge').dataset.state = lost || broken ? 'lost' : 'live';
  $('badgeText').textContent = lost ? 'Lost contact' : broken ? 'Out of date' : 'Live';
  floorTitle(seen.get(selected));
  $('lost').hidden = !lost && !problem && !broken;
  $('todayTitle').textContent = `Today${partial ? ', latest decisions only' : ''}${lost && lastGood ? `, as of ${clock(lastGood)}` : ''}`;
  if (lost) {
    $('lostTitle').textContent = `Lost contact with atp watch${lastGood ? ` at ${clock(lastGood)}` : ''}.`;
    $('lostText').textContent = "This page may be out of date. That doesn't turn any checks off. Look at the terminal window where you ran atp watch. If it stopped, run it again and use the new page it opens.";
  } else if (broken) {
    $('lostTitle').textContent = "This page couldn't show a decision.";
    $('lostText').textContent = 'What you see here may be out of date. Load the page again. To list every decision in the terminal, run atp audit.';
  } else if (problem) {
    $('lostTitle').textContent = "ATP Watch can't read the record right now.";
    $('lostText').textContent = String(problem);
  }
}

// ---- Following the record --------------------------------------------------

const newestId = () => events[events.length - 1]?.id;
function openDecision(id, { play = false } = {}) {
  const ev = seen.get(id);
  if (!ev) return;
  showDecision(ev);
  if (play) playScene(ev); else { run += 1; rest(ev); }
  for (const row of $('events').querySelectorAll('.row')) { const on = row.dataset.id === id; row.setAttribute('aria-current', String(on)); row.tabIndex = on ? 0 : -1; }
}
function addAgents() {
  const have = [...$('who-filter').options].map((o) => o.value);
  for (const name of [...new Set(events.map((ev) => ev.agentName).filter(Boolean))].sort()) if (!have.includes(name)) $('who-filter').append(make('option', { value: name, textContent: name }));
}
async function poll() {
  let body;
  try {
    body = await read('./events.json');
  } catch {
    if (!lost) { lost = true; showContact(); showHealth(); }
    return;
  }
  const back = lost;
  lost = false; lastGood = now();
  const incoming = (Array.isArray(body.events) ? body.events : []).filter((ev) => ev && typeof ev.id === 'string');
  const fresh = incoming.filter((ev) => !seen.has(ev.id));
  let changed = false;
  for (const ev of incoming) {
    const before = seen.get(ev.id);
    if (before && before.outcome !== ev.outcome) { before.outcome = ev.outcome; if (selected === ev.id) changed = true; }
  }
  // A long action can finish after its decision has left the newest 50.
  for (const report of Array.isArray(body.reports) ? body.reports : []) {
    const before = seen.get(report.id);
    if (before && before.outcome !== report.outcome) { before.outcome = report.outcome; if (selected === report.id) changed = true; }
  }
  if (events.length && incoming.length && fresh.length === incoming.length) { events = []; seen.clear(); more = false; limited = false; } // more happened than one answer holds, or another trail: start the list again
  if (!events.length) more = body.more === true;
  for (const ev of fresh) { const copy = { ...ev }; seen.set(ev.id, copy); events.push(copy); }
  if (events.length > KEEP) { for (const ev of events.splice(0, events.length - KEEP)) seen.delete(ev.id); more = true; }
  if (!body.error) {
    trail = body.trail ?? null; most = Math.max(most, trail?.total ?? 0); custody = body.custody ?? null; partial = body.today?.partial === true;
    showCounts(body.today);
    $('source').textContent = body.source ? `The record: ${body.source}` : '';
  }
  showContact(body.error); showHealth();
  if (changed) showDecision(seen.get(selected));
  if (fresh.length) {
    addAgents();
    const newest = seen.get(newestId());
    if (first || following) openDecision(newest.id, { play: !first });
    else { unread += fresh.length; }
    if (!first) {
      $('announce').textContent = `New decision. ${LABEL[kindOf(newest)]}: ${nameOf(newest)}, ${newest.agentName ?? 'unnamed agent'}.`;
      const out = fresh.filter((ev) => !matches(ev)).length;
      if (out) { $('hiddenNew').hidden = false; $('hiddenNew').textContent = `${plural(out, 'new decision')} hidden by your filters.`; }
    }
    showUnread(); showList();
  } else if (first || back || listDay !== dayKey(now())) showList();
  first = false;
}

// ---- Controls --------------------------------------------------------------

function pick(id) {
  following = id === newestId();
  if (following) unread = 0;
  openDecision(id);
  showUnread();
  if (narrow.matches) { $('evidence').focus({ preventScroll: true }); $('evidence').scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }); }
}
$('events').addEventListener('click', (e) => { const row = e.target.closest('.row'); if (row) pick(row.dataset.id); });
$('events').addEventListener('keydown', (e) => {
  const rows = [...$('events').querySelectorAll('.row')];
  const i = rows.indexOf(document.activeElement);
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1 }[e.key];
  if (i < 0 || to === undefined) return;
  e.preventDefault();
  const row = rows[Math.max(0, Math.min(rows.length - 1, to))];
  rows[i].tabIndex = -1; row.tabIndex = 0; row.focus();
});
$('chips').addEventListener('click', (e) => { const chip = e.target.closest('button'); if (chip) { filter = chip.dataset.filter; shown = PAGE; $('hiddenNew').hidden = true; showList(); } });
$('who-filter').addEventListener('change', () => { who = $('who-filter').value; shown = PAGE; $('hiddenNew').hidden = true; showList(); });
$('older').addEventListener('click', async () => {
  const from = Math.min(shown, events.filter(matches).length);
  if (from === events.filter(matches).length && more) {
    loadingOlder = true; showList();
    try {
      const body = await read(`./older.json?before=${events[0].id}`);
      const older = (Array.isArray(body.events) ? body.events : []).filter((ev) => ev && typeof ev.id === 'string' && !seen.has(ev.id)).map((ev) => ({ ...ev }));
      for (const ev of older) seen.set(ev.id, ev);
      events.unshift(...older);
      if (!body.error) { more = body.more === true; limited = body.limited === true; }
      addAgents();
    } catch { /* the next poll reports lost contact */ }
    loadingOlder = false;
  }
  shown = from + PAGE;
  showList({ focus: from });
});
$('newest').addEventListener('click', () => { following = true; unread = 0; showUnread(); openDecision(newestId(), { play: true }); $('evidence').focus({ preventScroll: true }); });
$('back').addEventListener('click', () => { const row = $('events').querySelector('[aria-current=true]') ?? $('timelineTitle'); row.focus({ preventScroll: true }); row.scrollIntoView({ block: 'center' }); });
$('view').addEventListener('click', () => {
  const list = $('layout').classList.toggle('list');
  $('view').setAttribute('aria-pressed', String(list));
  if (!list) { layFloor(); rest(seen.get(selected)); }
});
$('check').addEventListener('click', async () => {
  const here = new Set(seen.keys());
  checking = true; checkFailed = null; showHealth();
  try {
    const result = await read('./check.json');
    if (result.error) checkFailed = String(result.error); else { check = result; covered = here; }
  } catch { checkFailed = 'ATP Watch gave no answer'; }
  checking = false; showHealth();
  if (selected && seen.has(selected)) showDecision(seen.get(selected));
});
async function copyText(button, text) {
  try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; } catch {
    const range = document.createRange(); range.selectNodeContents(button.previousElementSibling);
    getSelection().removeAllRanges(); getSelection().addRange(range); button.textContent = 'Selected';
  }
  setTimeout(() => { button.textContent = 'Copy'; }, 1800);
}
$('copy').addEventListener('click', () => copyText($('copy'), $('cmd').textContent));
for (const button of document.querySelectorAll('[data-copy]')) button.addEventListener('click', () => copyText(button, $(button.dataset.copy).textContent));
$('motion').checked = matchMedia('(prefers-reduced-motion: reduce)').matches;
const motionClass = () => { document.documentElement.classList.toggle('reduced', $('motion').checked); if (reduced() && moving.size) { run += 1; rest(seen.get(selected)); } };
$('motion').addEventListener('change', motionClass);
narrow.addEventListener('change', () => { run += 1; layFloor(); const ev = seen.get(selected); if (ev) { $('agentLabel').textContent = cut(ev.agentName ?? 'Agent'); $('vaultLabel').textContent = cut(nameOf(ev)); fitLabels(); } rest(ev); });

motionClass(); layFloor();
showDecision(null); rest(null); showList(); showHealth(); showContact();
// One decision that can't be drawn must not end the updates, or leave the page saying Live.
const follow = async () => { try { await poll(); } catch { broken = true; showContact(); } setTimeout(follow, 1500); };
follow();
