'use strict';

// Agent Watch: a recorded request-to-decision replay. Each step has a resting
// pose (settle) and a transition into it (play) built from Web Animations, so
// motion is sequenced and eased instead of jumping on a fixed timer. Step,
// Reset and the timeline jump straight to a resting pose; Reduce motion skips
// the transitions.
// This is `atp watch --demo`. The live page is live.html.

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
const live = new Set(); // running animations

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

const steps = states.slice(1).map(({ title }, index) => {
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

settle(0);
