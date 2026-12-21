'use strict';

// Agent Watch: a recorded request-to-decision replay. Each step has a resting
// pose (settle) and a transition into it (play) built from Web Animations, so
// motion is sequenced and eased instead of jumping on a fixed timer. Step,
// Reset and the timeline jump straight to a resting pose; Reduce motion skips
// the transitions.
//
// Live mode (`atp watch`, which serves the page with data-mode="live"): the
// page polls ./events.json for the decisions recorded in the audit trail and
// plays the newest one through the same scene. Everything shown is set with
// textContent, never parsed as markup.

const states = [
  ['Ready', '—', 'Select a recorded step to inspect it.', 'idle'],
  ['Evaluating read', 'Read sample.txt', 'The agent requests access to the sample file.', 'pending'],
  ['Read allowed', 'Read sample.txt', 'The read-only profile permits reads from the demo workspace.', 'allow'],
  ['Read completed', 'Read sample.txt', 'The simulated runtime recorded a successful read.', 'allow'],
  ['Evaluating write', 'Write sample.txt', 'The agent requests a write to the same file.', 'pending'],
  ['Write denied', 'Write sample.txt', 'The read-only profile denies writes. The simulated runtime did not execute the write.', 'deny'],
].map(([title, action, reason, status], index) => ({
  id: index ? `DEMO-${String(index).padStart(3, '0')}` : '—',
  title, action, reason, status,
}));

const $ = (id) => document.getElementById(id);
const LIVE = document.documentElement.dataset.mode === 'live';
const segA = $('segA');
const segB = $('segB');
const gate = $('gate');
const vault = $('vault');
const packet = $('packet');
const EASE = 'cubic-bezier(.65,0,.35,1)';
const HOLD = 650;

for (const seg of [segA, segB]) seg.style.setProperty('--len', String(seg.getTotalLength()));

const point = (path, at) => path.getPointAtLength(path.getTotalLength() * at);
const DESK = point(segA, 0);
const GATE = point(segA, 1);
const VAULT = point(segB, 1);

let cursor = 0;
let playing = false;
let run = 0; // bumps on every jump, so a running sequence knows to stop
const live = new Set();

const reduced = () => $('motion').checked;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function animate(el, frames, options) {
  const a = el.animate(frames, { fill: 'forwards', easing: EASE, ...options });
  live.add(a);
  return a.finished.then(() => true, () => false).finally(() => live.delete(a));
}
function stopAll() {
  for (const a of live) a.cancel();
  live.clear();
}

// Packet movement along a polyline of points, at constant speed: it fades in
// at the first point and, with fadeOut, fades away as it arrives.
function travel(points, duration, kind, { fadeOut = false, easing = EASE } = {}) {
  packet.dataset.kind = kind;
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i].x, p.y - points[i].y));
  const total = lengths.reduce((a, b) => a + b, 0) || 1;
  let along = 0;
  const frames = points.map((p, i) => {
    if (i) along += lengths[i - 1];
    return { transform: `translate(${p.x}px, ${p.y}px)`, opacity: 1, offset: along / total };
  });
  frames[0].opacity = 0;
  frames.splice(1, 0, { transform: frames[0].transform, opacity: 1, offset: Math.min(0.06, frames[1].offset) });
  if (fadeOut) frames[frames.length - 1].opacity = 0;
  return animate(packet, frames, { duration, easing });
}
function draw(seg, tone, duration) {
  seg.dataset.tone = tone;
  seg.classList.remove('on');
  const len = seg.getTotalLength();
  return animate(seg, [{ strokeDashoffset: len }, { strokeDashoffset: 0 }], { duration }).then((done) => { if (done) seg.classList.add('on'); });
}

// Resting pose for each step: what the scene looks like once it has settled.
function settle(index) {
  stopAll();
  const fill = (seg, on, tone) => { seg.classList.toggle('on', on); seg.dataset.tone = tone; };
  const pose = [
    () => { fill(segA, false, 'read'); fill(segB, false, 'read'); gate.dataset.state = 'idle'; vault.dataset.lit = 'false'; },
    () => { fill(segA, true, 'read'); fill(segB, false, 'read'); gate.dataset.state = 'pending'; vault.dataset.lit = 'false'; },
    () => { fill(segA, true, 'allow'); fill(segB, true, 'allow'); gate.dataset.state = 'allow'; vault.dataset.lit = 'false'; },
    () => { fill(segA, true, 'allow'); fill(segB, true, 'allow'); gate.dataset.state = 'allow'; vault.dataset.lit = 'true'; },
    () => { fill(segA, true, 'write'); fill(segB, false, 'read'); gate.dataset.state = 'pending'; vault.dataset.lit = 'false'; },
    () => { fill(segA, true, 'deny'); fill(segB, false, 'read'); gate.dataset.state = 'deny'; vault.dataset.lit = 'false'; },
  ];
  pose[index]();
  show(index);
}

// Transition into each step from the one before it.
const transitions = [
  null,
  async () => { gate.dataset.state = 'idle'; await Promise.all([travel([DESK, GATE], 900, 'read'), draw(segA, 'read', 900)]); },
  async (alive) => {
    gate.dataset.state = 'allow';
    segA.dataset.tone = 'allow';
    await wait(220);
    if (!alive()) return;
    await Promise.all([travel([GATE, VAULT], 760, 'read', { fadeOut: true }), draw(segB, 'allow', 760)]);
  },
  async () => {
    vault.dataset.lit = 'true';
    await travel([VAULT, GATE, DESK], 1100, 'data', { fadeOut: true });
  },
  async () => {
    vault.dataset.lit = 'false';
    segB.classList.remove('on');
    gate.dataset.state = 'idle';
    await Promise.all([travel([DESK, GATE], 900, 'write'), draw(segA, 'write', 900)]);
  },
  async () => {
    gate.dataset.state = 'deny';
    segA.dataset.tone = 'deny';
    const back = { x: GATE.x + (DESK.x - GATE.x) * 0.35, y: GATE.y + (DESK.y - GATE.y) * 0.35 };
    await Promise.all([
      animate(gate.querySelector('.gate-body'), [{ transform: 'translateX(0)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(-2px)' }, { transform: 'translateX(0)' }], { duration: 320, easing: 'ease-out', fill: 'none' }),
      travel([GATE, back], 520, 'write', { fadeOut: true, easing: 'cubic-bezier(.2,.9,.3,1)' }),
    ]);
  },
];

function show(index) {
  cursor = index;
  const state = states[index];
  $('outcome').textContent = state.title;
  $('outcome').dataset.state = state.status;
  $('action').textContent = state.action;
  $('reason').textContent = state.reason;
  $('eventId').textContent = state.id;
  $('sceneNote').textContent = state.title;
  steps.forEach((button, i) => button.setAttribute('aria-current', String(i + 1 === index)));
  $('step').disabled = index === states.length - 1;
}

// Move to a step. With motion, play its transition first; either way it ends
// on the resting pose, so a jump mid-transition never leaves a half state.
async function go(index, { motion = !reduced() } = {}) {
  const token = ++run;
  stopAll();
  if (motion && index === cursor + 1 && transitions[index]) {
    show(index);
    await transitions[index](() => token === run);
    if (token !== run) return false;
  }
  settle(index);
  return token === run;
}

// A replay session: pausing, jumping or starting again bumps the token, so an
// older session that wakes from a wait stops instead of advancing as well.
let session = 0;
async function play() {
  const mine = ++session;
  playing = true;
  $('play').textContent = 'Pause';
  const last = states.length - 1;
  if (cursor === last) {
    run += 1;
    settle(0);
    await wait(reduced() ? 0 : 300);
    if (mine !== session) return;
  }
  while (cursor < last) {
    const ok = await go(cursor + 1);
    if (!ok || mine !== session) return;
    if (cursor === last) break;
    await wait(reduced() ? 1150 : HOLD);
    if (mine !== session) return;
  }
  pause();
}
function pause() {
  session += 1;
  playing = false;
  $('play').textContent = cursor === states.length - 1 ? 'Replay' : 'Play replay';
}

const steps = LIVE ? [] : states.slice(1).map(({ title }, index) => {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.textContent = title;
  button.addEventListener('click', () => { pause(); run += 1; settle(index + 1); });
  li.append(button);
  $('events').append(li);
  return button;
});

$('play').addEventListener('click', () => { if (playing) { pause(); run += 1; settle(cursor); } else play(); });
$('step').addEventListener('click', () => { pause(); go(Math.min(cursor + 1, states.length - 1)); });
$('reset').addEventListener('click', () => { pause(); run += 1; settle(0); });
$('view').addEventListener('click', () => {
  const list = document.querySelector('.layout').classList.toggle('list');
  $('view').setAttribute('aria-pressed', String(list));
  $('view').textContent = list ? 'Floor view' : 'List view';
});
$('motion').checked = matchMedia('(prefers-reduced-motion: reduce)').matches;
function motionClass() { document.documentElement.classList.toggle('reduced', $('motion').checked); }
$('motion').addEventListener('change', motionClass);
motionClass();

// ---- Live mode -------------------------------------------------------------

const POLL_MS = 1500;
const KEEP = 50;
const VERDICT = { allow: 'Allowed', deny: 'Denied', require_approval: 'Blocked: needs approval' };
const liveButtons = [];
const describe = (ev) => `${VERDICT[ev.decision] ?? ev.decision ?? 'Decision'}: ${ev.action}`;
const toneOf = (ev) => (ev.decision === 'allow' ? 'allow' : 'deny');

function showEvent(ev) {
  $('outcome').textContent = describe(ev);
  $('outcome').dataset.state = toneOf(ev);
  $('agentId').textContent = ev.agent ?? ev.agentName ?? '—';
  $('action').textContent = ev.category && ev.category !== ev.action ? `${ev.action} (${ev.category})` : ev.action;
  $('policy').textContent = ev.profile ? `${ev.profile}${ev.custody === 'service' ? ' · decided by ATP Shield' : ' · decided locally'}` : '—';
  $('reason').textContent = ev.reason ?? '—';
  $('eventId').textContent = ev.time ? `${ev.id} · ${ev.time}` : ev.id;
  $('sceneNote').textContent = describe(ev);
  $('agentLabel').textContent = String(ev.agentName ?? 'Agent').slice(0, 14);
  $('vaultLabel').textContent = String(ev.action).slice(0, 18);
  $('sceneTitle').textContent = ev.profile ? `LIVE / ${ev.profile.toUpperCase()}` : 'LIVE';
  for (const button of liveButtons) button.setAttribute('aria-current', String(button.dataset.id === ev.id));
}

// The resting pose for a decision: allowed requests reach the action, denied ones stop at the gate.
function restLive(ev) {
  stopAll();
  const allow = toneOf(ev) === 'allow';
  segA.classList.add('on');
  segA.dataset.tone = allow ? 'allow' : 'deny';
  segB.classList.toggle('on', allow);
  segB.dataset.tone = 'allow';
  gate.dataset.state = allow ? 'allow' : 'deny';
  vault.dataset.lit = String(allow);
  showEvent(ev);
}

async function playLive(ev) {
  const token = ++run;
  stopAll();
  showEvent(ev);
  if (!reduced()) {
    const allow = toneOf(ev) === 'allow';
    vault.dataset.lit = 'false';
    segB.classList.remove('on');
    gate.dataset.state = 'idle';
    await Promise.all([travel([DESK, GATE], 900, allow ? 'read' : 'write'), draw(segA, allow ? 'read' : 'write', 900)]);
    if (token !== run) return;
    if (allow) {
      gate.dataset.state = 'allow';
      segA.dataset.tone = 'allow';
      await Promise.all([travel([GATE, VAULT], 760, 'read', { fadeOut: true }), draw(segB, 'allow', 760)]);
    } else {
      await transitions[5](() => token === run);
    }
    if (token !== run) return;
  }
  restLive(ev);
}

function addEvent(ev) {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.textContent = `${describe(ev)}${ev.agentName ? ` · ${ev.agentName}` : ''}`;
  button.dataset.id = ev.id;
  button.addEventListener('click', () => { run += 1; restLive(ev); });
  li.append(button);
  $('events').append(li);
  liveButtons.push(button);
  if (liveButtons.length > KEEP) {
    liveButtons.shift();
    $('events').firstElementChild.remove();
  }
}

function startLive() {
  $('badge').textContent = '● LIVE';
  for (const id of ['play', 'step', 'reset']) $(id).hidden = true;
  $('timelineEyebrow').textContent = 'AUDIT TRAIL';
  $('timelineTitle').textContent = 'Recorded decisions';
  $('tagline').textContent = 'Decisions as they are recorded.';
  $('outcome').textContent = 'Waiting for the first decision';
  $('outcome').dataset.state = 'idle';
  $('agentId').textContent = '—';
  $('policy').textContent = '—';
  $('reason').textContent = 'Ask the guard from your agent (atp guard hook agent), or use a guarded Claude Code or Hermes session.';
  $('sceneNote').textContent = 'Waiting for the first decision';
  $('sceneTitle').textContent = 'LIVE';
  $('agentLabel').textContent = 'Agent';
  $('vaultLabel').textContent = 'Action';
  gate.dataset.state = 'idle';
  const seen = new Set();
  let first = true;
  const poll = async () => {
    try {
      const response = await fetch('./events.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      $('tagline').textContent = body.source ? `Decisions recorded in ${body.source}.` : 'Decisions as they are recorded.';
      if (body.error) $('sceneNote').textContent = body.error;
      const fresh = (Array.isArray(body.events) ? body.events : []).filter((ev) => ev && typeof ev.id === 'string' && !seen.has(ev.id));
      for (const ev of fresh) { seen.add(ev.id); addEvent(ev); }
      const newest = fresh[fresh.length - 1];
      if (newest) {
        if (first) { run += 1; restLive(newest); } else await playLive(newest);
      }
      first = false;
    } catch (error) {
      $('sceneNote').textContent = `Lost contact with atp watch (${error.message}). Is it still running?`;
    }
    setTimeout(poll, POLL_MS);
  };
  poll();
}

if (LIVE) startLive(); else settle(0);
