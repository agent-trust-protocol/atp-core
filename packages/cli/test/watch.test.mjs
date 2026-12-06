import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { watchDemo } from '../src/watch.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

test('watch server serves only bundled loopback assets with restrictive headers', async (t) => {
  const { server, url } = await watchDemo({ open: false });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const get = (path, options = {}) => new Promise((resolve, reject) => {
    const req = request(new URL(path, url), options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
  for (const [path, file, type] of [['/', 'index.html', 'text/html'], ['/watch.css', 'watch.css', 'text/css'], ['/watch.js', 'watch.js', 'text/javascript']]) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.equal(response.body, await readFile(new URL(`../src/watch/${file}`, import.meta.url), 'utf8'));
    assert.ok(response.headers['content-type'].startsWith(type));
    assert.match(response.headers['content-security-policy'], /default-src 'none'/);
    assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal((await get('/', { method: 'HEAD' })).body, '');
  assert.equal((await get('/', { headers: { Host: 'untrusted.invalid' } })).status, 403);
  const post = await get('/', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  for (const path of ['/missing', '/package.json', '/%2e%2e/package.json', '/?unexpected']) {
    assert.equal((await get(path)).status, 404, path);
  }
});

for (const args of [['watch', '--demo', '--no-open'], ['-p', '/watch --demo --no-open']]) {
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
  for (const args of [['watch'], ['watch', '--demo', '--unexpected'], ['-p', '/watch --demo', '--json']]) {
    const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage: atp watch --demo/);
    assert.doesNotMatch(result.stdout, /simulation:/);
  }
});

test('replay controls preserve selection, pause at the end, and honor reduced motion', async () => {
  class Element {
    textContent = '';
    dataset = {};
    children = [];
    handlers = {};
    attributes = {};
    disabled = false;
    checked = false;
    classes = new Set();
    classList = { toggle: (name, force) => {
      const enabled = force ?? !this.classes.has(name);
      if (enabled) this.classes.add(name); else this.classes.delete(name);
      return enabled;
    } };
    addEventListener(name, fn) { this.handlers[name] = fn; }
    append(child) { this.children.push(child); }
    setAttribute(name, value) { this.attributes[name] = value; }
    click() { this.handlers.click(); }
  }
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const timers = new Map();
  let timerId = 0;
  const documentElement = new Element();
  const context = vm.createContext({
    document: { getElementById: element, createElement: () => new Element(), querySelector: () => element('layout'), documentElement },
    matchMedia: () => ({ matches: true }),
    setInterval: fn => { timers.set(++timerId, fn); return timerId; },
    clearInterval: id => timers.delete(id),
  });
  vm.runInContext(await readFile(new URL('../src/watch/watch.js', import.meta.url), 'utf8'), context);
  const tick = () => { for (const fn of [...timers.values()]) fn(); };
  assert.equal(element('outcome').textContent, 'Ready');
  assert.ok(documentElement.classes.has('reduced'));
  element('motion').checked = false;
  element('motion').handlers.change();
  assert.ok(!documentElement.classes.has('reduced'));
  element('step').click();
  assert.equal(element('eventId').textContent, 'DEMO-001');
  element('play').click();
  tick();
  assert.equal(element('outcome').textContent, 'Read allowed');
  element('play').click();
  tick();
  assert.equal(element('outcome').textContent, 'Read allowed');
  element('view').click();
  assert.equal(element('view').attributes['aria-pressed'], 'true');
  assert.equal(element('eventId').textContent, 'DEMO-002');
  element('view').click();
  assert.equal(element('view').attributes['aria-pressed'], 'false');
  element('play').click();
  element('events').children[3].children[0].click();
  assert.equal(element('eventId').textContent, 'DEMO-004');
  assert.equal(timers.size, 0);
  assert.equal(element('events').children[3].children[0].attributes['aria-current'], 'true');
  element('play').click();
  tick();
  assert.equal(element('outcome').textContent, 'Write denied');
  assert.equal(element('step').disabled, true);
  assert.equal(element('play').textContent, 'Replay');
  assert.equal(timers.size, 0);
  element('play').click();
  assert.equal(element('outcome').textContent, 'Ready');
  tick();
  assert.equal(element('eventId').textContent, 'DEMO-001');
  element('reset').click();
  assert.equal(element('outcome').textContent, 'Ready');
  assert.equal(element('step').disabled, false);
  assert.equal(timers.size, 0);
});
