// Proposed killing tests for mutation survivors (batch 1: client, layout, server).
// Proposed by the evidence check of 2026-12-13 and added after being re-run.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runClaudeHook } from '../src/hook.mjs';
import { createIdentity } from '../src/identity.mjs';
import { callService, hookContext, SERVICE_PROTOCOL, SERVICE_TIMEOUT_MS } from '../src/service/client.mjs';
import { readServiceConfig, ServiceConfigError } from '../src/service/layout.mjs';
import { CONNECTION_TIMEOUT_MS, handleRequest, MAX_REQUEST_BYTES, startService } from '../src/service/server.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'atp-kill-')));
const sink = () => { const chunks = []; return { write: (c) => { chunks.push(String(c)); return true; }, text: () => chunks.join('') }; };
const turn = () => new Promise((resolve) => setImmediate(resolve));

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

/** A listener that accepts connections and does whatever `onConn` says. */
function listener(dir, onConn) {
  const socket = join(dir, 'atpd.sock');
  const conns = [];
  const server = createServer((conn) => { conns.push(conn); conn.on('error', () => {}); onConn(conn); });
  return new Promise((resolve) => server.listen(socket, () => resolve({ socket, close: () => new Promise((r) => { for (const c of conns) c.destroy(); server.close(r); }) })));
}

/** A service in this process with its own home. */
async function service(fn, options = {}) {
  const root = tmp();
  const home = join(root, 'service-home');
  const proj = join(root, 'proj');
  mkdirSync(home); mkdirSync(proj);
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
  try {
    await withEnv({ ATP_HOME: home, CLAUDE_CONFIG_DIR: join(root, 'claude') }, async () => {
      await createIdentity({});
      const socket = join(root, 's.sock');
      const svc = await startService({ socket, log: () => {}, ...options });
      const trail = () => (existsSync(join(home, 'audit.jsonl')) ? readFileSync(join(home, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
      let closed = false;
      const close = async () => { if (!closed) { closed = true; await svc.close(); } };
      try { await fn({ root, home, proj, socket, trail, close }); } finally { await close(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// ---- C01 + C05: the time bound itself (S4 "slow") ---------------------------------------------

test('KILL-C01/C05: a silent service is cut off at the default 5 s, and at exactly the timeout asked for', async (t) => {
  assert.equal(SERVICE_TIMEOUT_MS, 5000, 'the documented bound');
  const dir = tmp();
  const svc = await listener(dir, () => {});           // accepts, never answers
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const [options, ms] of [[undefined, 5000], [{ timeoutMs: 150 }, 150]]) {
      const settled = callService({ socket: svc.socket }, 'claude.decide', {}, options).then(() => 'resolved', (error) => error.message);
      await turn(); await turn();
      t.mock.timers.tick(ms - 1);
      assert.equal(await Promise.race([settled, turn().then(() => 'pending')]), 'pending', `not before ${ms} ms`);
      t.mock.timers.tick(1);
      assert.equal(await Promise.race([settled, turn().then(() => 'pending')]), 'timed out', `at ${ms} ms`);
    }
  } finally { t.mock.timers.reset(); await svc.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ---- C04: a huge answer (S4 "huge answers") --------------------------------------------------

test('KILL-C04: an answer that never ends is refused as too large, not buffered until the timeout', async () => {
  const dir = tmp();
  const svc = await listener(dir, (conn) => { conn.on('data', () => { conn.write('x'.repeat(2 * 1024 * 1024)); }); });   // 2 MB, no newline, stays open
  try {
    const stdout = sink(); const stderr = sink();
    await assert.rejects(callService({ socket: svc.socket }, 'claude.decide', {}, { timeoutMs: 60_000 }), /response too large/);
    const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, cwd: dir }), serviceConfig: { socket: svc.socket } });
    assert.equal(code, 2);
    assert.equal(stdout.text(), '');
    assert.match(stderr.text(), /response too large/);
  } finally { await svc.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ---- L02b, L04, L08, L10: trusting the declaration (S5) ---------------------------------------

test('KILL-L02b: a declaration writable by others (but not by group) is refused', () => {
  const dir = tmp();
  try {
    const uid = process.getuid();
    const file = join(dir, 'service.json');
    writeFileSync(file, JSON.stringify({ version: 1, users: { [uid]: { name: 'me', socket: '/run/atp/atpd.sock' } } }));
    for (const mode of [0o646, 0o642, 0o664, 0o660, 0o666]) {
      chmodSync(file, mode);
      assert.throws(() => readServiceConfig({ file, trustedUid: uid }), /writable by group or others/, mode.toString(8));
    }
    chmodSync(file, 0o644);
    assert.equal(readServiceConfig({ file, trustedUid: uid }).socket, '/run/atp/atpd.sock');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('KILL-L04: a declaration that cannot be examined blocks; only "does not exist" means local mode', async () => {
  const dir = tmp();
  try {
    const uid = process.getuid();
    // ELOOP needs no special rights, so this works as root too (a chmod 000 directory would not).
    symlinkSync('loop', join(dir, 'loop'));
    const file = join(dir, 'loop', 'service.json');
    assert.throws(() => readServiceConfig({ file, trustedUid: uid }), (error) => error instanceof ServiceConfigError && /ELOOP/.test(error.message));
    const stdout = sink(); const stderr = sink();
    const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(dir, 'x') }, cwd: dir }), serviceConfig: () => readServiceConfig({ file, trustedUid: uid }) });
    assert.equal(code, 2);
    assert.equal(stdout.text(), '');
    // Control: a path that simply is not there is local mode.
    assert.equal(readServiceConfig({ file: join(dir, 'absent', 'service.json'), trustedUid: uid }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('KILL-L08: user keys that are not plain decimal account ids are refused', () => {
  const dir = tmp();
  try {
    const uid = process.getuid();
    const file = join(dir, 'service.json');
    // Number('1e3') is 1000 and Number('0x3e8') is 1000: without the check these enrol uid 1000.
    for (const key of ['1e3', '0x3e8', ' 1000', '01000', '1000.0', '-1', 'alice', '']) {
      writeFileSync(file, JSON.stringify({ version: 1, users: { [key]: { name: 'x', socket: '/run/atp/u1000/atpd.sock' } } }), { mode: 0o644 });
      assert.throws(() => readServiceConfig({ file, trustedUid: uid, uid: 1000 }), /numeric account ids/, JSON.stringify(key));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('KILL-L10: with no test overrides the declaration must be owned by uid 0, not by whoever runs the hook', { skip: process.getuid() === 0 ? 'as root the two are the same account; run the suite once as an ordinary user' : false }, () => {
  const dir = tmp();
  try {
    const file = join(dir, 'service.json');
    writeFileSync(file, JSON.stringify({ version: 1, users: { [process.getuid()]: { name: 'me', socket: '/run/atp/atpd.sock' } } }), { mode: 0o644 });
    assert.throws(() => readServiceConfig({ file }), /not owned by the administrator account/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- A4 (does NOT kill SV05; see report): every abandoned decision has its own undelivered record ----

test('PIN-A4: a decision the hook hung up on is followed by an undelivered record for the same call', async () => {
  await service(async ({ proj, socket, trail, close }) => {
    const payload = (id) => ({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(proj, id) }, cwd: proj, tool_use_id: id, session_id: 's' });
    const abandon = (id) => new Promise((resolve) => {
      const p = payload(id);
      const conn = createConnection({ path: socket });
      conn.on('error', () => {});
      conn.on('connect', () => conn.write(`${JSON.stringify({ protocol: SERVICE_PROTOCOL, method: 'claude.decide', params: { payload: p, context: hookContext(p) } })}\n`, () => { conn.destroy(); resolve(); }));
    });
    await abandon('gone-1');
    const p = payload('live');
    await callService({ socket }, 'claude.decide', { payload: p, context: hookContext(p) });
    await abandon('gone-2');
    await close();                                              // waits for the queue to drain
    const entries = trail();
    for (const id of ['gone-1', 'gone-2']) {
      const mine = entries.filter((e) => e.toolUseId === id).map((e) => e.kind);
      assert.ok(mine.length === 0 || (mine.length === 2 && mine[0] === 'decision' && mine[1] === 'undelivered'), `${id}: ${mine}`);
      const at = entries.findIndex((e) => e.toolUseId === id && e.kind === 'decision');
      if (at !== -1) assert.equal(entries[at + 1].kind, 'undelivered', 'the very next record');
    }
    assert.deepEqual(entries.filter((e) => e.toolUseId === 'live').map((e) => e.kind), ['decision'], 'a delivered decision has no undelivered record');
    assert.ok(entries.filter((e) => e.kind === 'undelivered').every((e) => e.custody === 'service' && e.requester === 'unverified' && e.sig));
  });
});

// ---- SV13, SV14: bounds on what a connection may hold (P3) -----------------------------------

test('KILL-SV13: a request over the size limit gets "request too large" at once', async () => {
  await service(async ({ socket, trail }) => {
    const raw = await new Promise((resolve) => {
      const conn = createConnection({ path: socket }); let got = '';
      conn.setEncoding('utf8'); conn.on('error', () => {});
      conn.on('connect', () => conn.write('x'.repeat(MAX_REQUEST_BYTES + 1)));   // no newline: never a complete request
      conn.on('data', (d) => { got += d; }); conn.on('close', () => resolve(got));
      setTimeout(() => { conn.destroy(); }, 2000).unref();
    });
    assert.equal(JSON.parse(raw).error, 'request too large');
    assert.equal(trail().length, 0);
  });
});

test('KILL-SV14: a connection that sends nothing complete is dropped after CONNECTION_TIMEOUT_MS', { timeout: 15_000 }, async () => {
  assert.equal(CONNECTION_TIMEOUT_MS, 5000);
  await service(async ({ socket }) => {
    const started = Date.now();
    const closedAfter = await new Promise((resolve) => {
      const conn = createConnection({ path: socket });
      conn.on('error', () => {});
      conn.on('connect', () => conn.write('{"protocol":1,'));                    // half a line, then silence
      conn.on('close', () => resolve(Date.now() - started));
      setTimeout(() => { conn.destroy(); }, 9000).unref();
    });
    assert.ok(closedAfter >= 4500 && closedAfter < 8500, `the service hung up after ${closedAfter} ms`);
  });
});

// ---- SV16, SV17: the socket file (P3, A2) -----------------------------------------------------

test('KILL-SV16: the service refuses to start over a path that is not a socket, and leaves the file alone', async () => {
  const root = tmp();
  const home = join(root, 'home'); mkdirSync(home);
  try {
    await withEnv({ ATP_HOME: home }, async () => {
      await createIdentity({});
      const victim = join(root, 'precious.txt');
      writeFileSync(victim, 'do not delete');
      let started; let refusal = 'the service started';
      try { started = await startService({ socket: victim, log: () => {} }); } catch (error) { refusal = error.message; } finally { await started?.close(); }
      assert.match(refusal, /exists and is not a socket/);
      assert.equal(readFileSync(victim, 'utf8'), 'do not delete');
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('KILL-SV17: the socket gets exactly the mode asked for (default 0660), whatever the umask', async () => {
  const old = process.umask(0o022);
  try {
    await service(async ({ socket }) => { assert.equal(statSync(socket).mode & 0o777, 0o660); });
    await service(async ({ socket }) => { assert.equal(statSync(socket).mode & 0o777, 0o600); }, { socketMode: 0o600 });
  } finally { process.umask(old); }
});

// ---- SV19, SV22: what the service refuses (S1, S4) --------------------------------------------

test('KILL-SV19: a project layer the hook could not read blocks the decision; it is not treated as absent', async () => {
  await service(async ({ proj, socket, trail }) => {
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(proj, 'a') }, cwd: proj, tool_use_id: 't', session_id: 's' };
    const context = hookContext(payload);
    assert.equal((await callService({ socket }, 'claude.decide', { payload, context })).result.exitCode, 0, 'control: decided when the layer is simply absent');
    context.project = { file: join(proj, '.atp', 'settings.json'), error: 'EACCES' };
    await assert.rejects(callService({ socket }, 'claude.decide', { payload, context }), /service refused: .*unreadable \(EACCES\)/);
    assert.equal(trail().length, 1, 'no decision was recorded for the refused request');
  });
  // End to end: a directory where the file should be (works as root, unlike chmod 000).
  await service(async ({ proj, socket }) => {
    mkdirSync(join(proj, '.atp', 'settings.json'), { recursive: true });
    const stdout = sink(); const stderr = sink();
    const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(proj, 'a') }, cwd: proj }), serviceConfig: { socket } });
    assert.equal(code, 2);
    assert.match(stderr.text(), /unreadable/);
  });
});

test('KILL-SV22: a request in another protocol version gets an error, never a decision', async () => {
  const seen = [];
  for (const protocol of [undefined, 0, 2, '1']) {
    const reply = await handleRequest({ protocol, method: 'ping' }, '/nonexistent', (error) => seen.push(error));
    assert.deepEqual(reply, { protocol: SERVICE_PROTOCOL, error: 'unsupported protocol' }, String(protocol));
  }
  assert.deepEqual(seen, []);
});
