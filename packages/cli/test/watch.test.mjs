import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { watchDemo, watchLive } from '../src/watch.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

test('watch server serves only bundled loopback assets with restrictive headers', async (t) => {
  const { server, url } = await watchDemo({ open: false });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const get = (path, options = {}) => new Promise((resolve, reject) => {
    const req = request(new URL(path, url), options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  for (const [path, file, type] of [['/', 'index.html', 'text/html'], ['/watch.css', 'watch.css', 'text/css'], ['/watch.js', 'watch.js', 'text/javascript'], ['/atp-mark.png', 'atp-mark.png', 'image/png']]) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.ok(response.body.equals(await readFile(new URL(`../src/watch/${file}`, import.meta.url))), path);
    assert.ok(response.headers['content-type'].startsWith(type));
    assert.match(response.headers['content-security-policy'], /default-src 'none'/);
    assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
    // The logo is the page's only image, served from the same loopback origin.
    assert.match(response.headers['content-security-policy'], /img-src 'self';/);
    assert.doesNotMatch(response.headers['content-security-policy'], /https?:|data:|\*/);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal((await get('/', { method: 'HEAD' })).body.length, 0);
  assert.equal((await get('/', { headers: { Host: 'untrusted.invalid' } })).status, 403);
  const post = await get('/', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  for (const path of ['/missing', '/package.json', '/%2e%2e/package.json', '/?unexpected']) {
    assert.equal((await get(path)).status, 404, path);
  }
});

for (const args of [['watch', '--demo', '--no-open'], ['-p', '/watch --demo --no-open'], ['watch', '--no-open', '--demo']]) {
  test(`watch launches through ${args.join(' ')}`, { timeout: 10000 }, async (t) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    t.after(async () => { child.kill(); await closed; });
    let output = '';
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; if (/ATP Agent Watch simulation: http:\/\/127\.0\.0\.1:\d+\//.test(output)) resolve(); });
      child.on('error', reject);
      child.on('exit', code => reject(new Error(`demo exited before startup: ${code}`)));
    });
  });
}

test('watch rejects unsupported flags and JSON instead of launching a server', () => {
  for (const args of [['watch', '--unexpected'], ['watch', '--demo', '--unexpected'], ['watch', '--demo', '--demo'], ['-p', '/watch --demo', '--json'], ['watch', '--json']]) {
    const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage: atp watch \[--demo\] \[--no-open\]/);
    assert.doesNotMatch(result.stdout, /simulation:/);
  }
});

test('replay controls preserve selection, pause at the end, and honor reduced motion', async () => {
  // A small stand-in for the browser: enough DOM, SVG geometry and Web
  // Animations for watch.js, with animations that finish at once and timers
  // that run only when the test ticks them.
  const animations = [];
  class Element {
    textContent = '';
    dataset = {};
    children = [];
    handlers = {};
    attributes = {};
    disabled = false;
    checked = false;
    classes = new Set();
    style = { values: {}, setProperty: (name, value) => { this.style.values[name] = value; } };
    classList = {
      toggle: (name, force) => {
        const enabled = force ?? !this.classes.has(name);
        if (enabled) this.classes.add(name); else this.classes.delete(name);
        return enabled;
      },
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
    };
    addEventListener(name, fn) { this.handlers[name] = fn; }
    append(child) { this.children.push(child); }
    setAttribute(name, value) { this.attributes[name] = value; }
    click() { this.handlers.click(); }
    querySelector() { return element('gate-body'); }
    getTotalLength() { return 230; }
    getPointAtLength(at) { return { x: at, y: 0 }; }
    animate(frames, options) {
      const animation = { frames, options, cancel() {}, finished: Promise.resolve() };
      animations.push(animation);
      return animation;
    }
  }
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const timers = new Map();
  let timerId = 0;
  const documentElement = new Element();
  const context = vm.createContext({
    document: { getElementById: element, createElement: () => new Element(), querySelector: () => element('layout'), documentElement },
    matchMedia: () => ({ matches: true }),
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; },
    Promise,
  });
  vm.runInContext(await readFile(new URL('../src/watch/watch.js', import.meta.url), 'utf8'), context);
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const tick = async () => {
    await settled();
    const due = [...timers.values()];
    timers.clear();
    for (const fn of due) fn();
    await settled();
  };
  const outcome = () => element('outcome').textContent;

  // Starts at rest; the system's reduced-motion setting is picked up.
  assert.equal(outcome(), 'Ready');
  assert.equal(element('gate').dataset.state, 'idle');
  assert.ok(documentElement.classes.has('reduced'));

  // Reduced motion: steps settle straight away and nothing is animated.
  element('step').click();
  await settled();
  assert.equal(element('eventId').textContent, 'DEMO-001');
  assert.equal(element('gate').dataset.state, 'pending');
  assert.equal(animations.length, 0);

  // With motion: a step plays its transition (the request travels and the
  // route draws in) and ends on the step's resting pose.
  element('motion').checked = false;
  element('motion').handlers.change();
  assert.ok(!documentElement.classes.has('reduced'));
  element('step').click();
  await tick(); // the gate's short pause before the request moves on
  assert.equal(element('eventId').textContent, 'DEMO-002');
  assert.equal(element('gate').dataset.state, 'allow');
  assert.ok(element('segB').classes.has('on'));
  assert.ok(animations.some((a) => a.frames.some((f) => 'strokeDashoffset' in f)), 'route draws in');
  assert.ok(animations.some((a) => a.frames.some((f) => String(f.transform).startsWith('translate('))), 'packet travels');

  // Play advances one step per hold; pausing stops it, including a wait in flight.
  element('play').click();
  await settled();
  assert.equal(outcome(), 'Read completed');
  assert.equal(element('vault').dataset.lit, 'true');
  element('play').click();
  assert.equal(element('play').textContent, 'Play replay');
  await tick();
  assert.equal(outcome(), 'Read completed');

  // List view keeps the selection.
  element('view').click();
  assert.equal(element('view').attributes['aria-pressed'], 'true');
  assert.equal(element('eventId').textContent, 'DEMO-003');
  element('view').click();
  assert.equal(element('view').attributes['aria-pressed'], 'false');

  // The timeline jumps to a step and stops playback.
  element('play').click();
  element('events').children[3].children[0].click();
  assert.equal(element('eventId').textContent, 'DEMO-004');
  assert.equal(element('events').children[3].children[0].attributes['aria-current'], 'true');
  await tick();
  assert.equal(element('eventId').textContent, 'DEMO-004');

  // Playing to the end lands on the deny, with the gate reacting, then stops.
  element('play').click();
  await settled();
  assert.equal(outcome(), 'Write denied');
  assert.equal(element('gate').dataset.state, 'deny');
  assert.equal(element('segA').dataset.tone, 'deny');
  assert.ok(animations.some((a) => a.frames.some((f) => String(f.transform).startsWith('translateX('))), 'gate shakes');
  assert.equal(element('step').disabled, true);
  assert.equal(element('play').textContent, 'Replay');
  await tick();
  assert.equal(outcome(), 'Write denied');

  // Replay starts over from Ready.
  element('play').click();
  assert.equal(outcome(), 'Ready');
  await tick();
  assert.equal(element('eventId').textContent, 'DEMO-001');
  element('reset').click();
  assert.equal(outcome(), 'Ready');
  assert.equal(element('gate').dataset.state, 'idle');
  assert.equal(element('step').disabled, false);
  await tick();
  assert.equal(outcome(), 'Ready');
});

for (const args of [['watch', '--no-open'], ['-p', '/watch --no-open']]) {
  test(`live watch launches through ${args.join(' ')}`, { timeout: 10000 }, async (t) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    t.after(async () => { child.kill(); await closed; });
    let output = '';
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; if (/ATP Agent Watch \(live\): http:\/\/127\.0\.0\.1:\d+\//.test(output)) resolve(); });
      child.on('error', reject);
      child.on('exit', code => reject(new Error(`live watch exited before startup: ${code}`)));
    });
  });
}

test('live watch serves its own page and a read-only feed, to its own page only', async (t) => {
  const events = [{ id: 'abc', action: 'rm -rf build', decision: 'deny' }];
  const asked = [];
  const feed = {
    events: async () => ({ source: 'test trail', events }),
    older: async (id) => { asked.push(id); return { events: [], more: false }; },
    check: async () => { asked.push('check'); return { ok: true }; },
  };
  const { server, url } = await watchLive({ open: false, feed });
  const demo = await watchDemo({ open: false });
  t.after(() => Promise.all([server, demo.server].map(s => new Promise(resolve => s.close(resolve)))));
  const get = (base, path, options = {}) => new Promise((resolve, reject) => {
    const req = request(new URL(path, base), options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  const answer = await get(url, '/events.json');
  assert.equal(answer.status, 200);
  assert.ok(answer.headers['content-type'].startsWith('application/json'));
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(answer.body), { source: 'test trail', events });
  assert.equal((await get(url, '/older.json?before=abc')).status, 200);
  assert.equal((await get(url, '/check.json')).status, 200);
  assert.deepEqual(asked, ['abc', 'check']);

  // The live page: only its own files, nothing inline, nothing from another origin.
  const page = await get(url, '/');
  assert.equal(page.body, await readFile(new URL('../src/watch/live.html', import.meta.url), 'utf8'));
  assert.doesNotMatch(page.body, /\sstyle=|\son\w+=|<style|<script(?! src="\.\/)|https?:/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self';/);
  assert.doesNotMatch(page.headers['content-security-policy'], /https?:|data:|\*|unsafe/);
  for (const path of ['/live.css', '/words.js', '/live.js', '/atp-mark.png']) assert.equal((await get(url, path)).status, 200, path);

  // Another site's page is refused before any work is done, and nothing but reading is offered.
  for (const site of ['cross-site', 'same-site']) assert.equal((await get(url, '/check.json', { headers: { 'Sec-Fetch-Site': site } })).status, 403, site);
  assert.equal((await get(url, '/check.json', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  assert.equal((await get(url, '/check.json', { headers: { Host: 'untrusted.invalid' } })).status, 403);
  assert.equal((await get(url, '/check.json', { method: 'POST' })).status, 405);
  assert.equal(asked.length, 3);
  for (const path of ['/older.json', '/older.json?before=', '/older.json?before=../x', '/check.json?x', '/watch.js', '/index.html']) assert.equal((await get(url, path)).status, 404, path);

  // The demo stays offline: no feed and no connect-src.
  for (const path of ['/events.json', '/check.json', '/older.json?before=abc', '/live.js']) assert.equal((await get(demo.url, path)).status, 404, path);
  assert.doesNotMatch((await get(demo.url, '/')).headers['content-security-policy'], /connect-src/);
});
