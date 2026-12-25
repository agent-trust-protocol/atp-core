// Service hardening after the independent review of 2026-12-13 (E2C-SHIELD-141..149).
//
// Two things were still open:
//   - a record must be in the trail whole or not at all. A write cut short (a
//     full disk, a file-size limit) used to leave half a record behind;
//   - an enrolled account could send the service requests as fast as it liked.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AuditAppendError, recordDecision, verifyAudit } from '../src/audit.mjs';
import { runClaudeHook } from '../src/hook.mjs';
import { callService, hookContext } from '../src/service/client.mjs';
import { DEFAULT_RATE_LIMIT, startService } from '../src/service/server.mjs';
import { createIdentity } from '../src/identity.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const posix = process.platform !== 'win32';
const sink = () => { const chunks = []; return { write: (c) => { chunks.push(String(c)); return true; }, text: () => chunks.join('') }; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

/** A private ATP home holding a trail of `n` good records; `fn` runs with ATP_HOME pointing at it. */
async function trail(n, fn) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-hard-')));
  const home = join(root, 'atp');
  const file = join(home, 'audit.jsonl');
  try {
    await withEnv({ ATP_HOME: home }, async () => {
      const good = [];
      for (let i = 0; i < n; i += 1) good.push(await recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read', toolUseId: `good-${i}` }));
      await fn({ file, good, raw: () => readFileSync(file), lines: () => readFileSync(file, 'utf8').split('\n').filter(Boolean) });
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const record = (id) => ({ kind: 'decision', decision: 'allow', tool: 'Read', toolUseId: id });
/** A write that really stores only the first `fraction` of the line, as a filling disk does. */
const storesOnly = (fraction) => (fd, buffer, offset, length) => writeSync(fd, buffer, offset, Math.max(1, Math.floor(length * fraction)));
const failing = (code) => { const error = new Error(`${code}: simulated`); error.code = code; return error; };

test('E2C-SHIELD-141: a write that stores only part of a record leaves the trail exactly as it was, and the caller is told', async () => {
  await trail(2, async ({ file, good, raw, lines }) => {
    const before = raw();
    for (const fraction of [0.5, 0.01, 0.99]) {
      await assert.rejects(recordDecision(record('short'), { write: storesOnly(fraction) }), (error) => {
        assert.ok(error instanceof AuditAppendError);
        assert.equal(error.rolledBack, true);
        assert.match(error.message, /short write/);
        assert.match(error.message, /the record was not written/);
        return true;
      });
      assert.ok(raw().equals(before), `after a ${fraction} write the file is byte for byte what it was`);
    }
    assert.ok(!readFileSync(file, 'utf8').includes('short'), 'no part of the failed record is in the trail');
    // The trail carries on from the last good record as if the failed append had never been tried.
    const next = await recordDecision(record('after'));
    assert.equal(next.prev, good[1].hash);
    assert.equal(lines().length, 3);
    const verify = await verifyAudit();
    assert.deepEqual(verify.problems, []);
    assert.equal(verify.entries, 3);
  });
});

test('E2C-SHIELD-142: a write that fails part-way, or a flush that fails, takes the record back out', async () => {
  await trail(2, async ({ good, raw }) => {
    const before = raw();
    // The disk fills: some bytes are stored, then the write reports the error.
    const fullDisk = (fd, buffer, offset, length) => { writeSync(fd, buffer, offset, Math.floor(length / 3)); throw failing('ENOSPC'); };
    await assert.rejects(recordDecision(record('enospc'), { write: fullDisk }), (error) => error instanceof AuditAppendError && error.rolledBack === true && /ENOSPC/.test(error.message) && error.cause.code === 'ENOSPC');
    assert.ok(raw().equals(before), 'the stored part was removed');
    // Nothing stored at all: nothing to remove, still a failure.
    await assert.rejects(recordDecision(record('nothing'), { write: () => { throw failing('EIO'); } }), (error) => error.rolledBack === true);
    assert.ok(raw().equals(before));
    // The whole line was stored but could not be flushed to the device: the caller is told the
    // record failed, so it must not stay behind as if it had succeeded.
    let flushes = 0;
    await assert.rejects(recordDecision(record('unflushed'), { fsync: () => { flushes += 1; throw failing('EIO'); } }), (error) => error instanceof AuditAppendError && error.rolledBack === true && /flush failed/.test(error.message));
    assert.equal(flushes, 1);
    assert.ok(raw().equals(before), 'the unflushed record was removed');
    // A record that succeeds is flushed before recordDecision returns.
    const order = [];
    const next = await recordDecision(record('flushed'), {
      write: (...args) => { order.push('write'); return writeSync(...args); },
      fsync: () => { order.push('fsync'); },
    });
    assert.deepEqual(order, ['write', 'fsync'], 'one write of the whole line, then one flush');
    assert.equal(next.prev, good[1].hash);
    assert.deepEqual((await verifyAudit()).problems, []);
  });
});

test('E2C-SHIELD-143: when the partial record cannot be removed either, the torn line is closed by the next record and reported', async () => {
  await trail(2, async ({ good, raw, lines }) => {
    const before = raw();
    await assert.rejects(recordDecision(record('stuck'), { write: storesOnly(0.5), truncate: () => { throw failing('EPERM'); } }), (error) => {
      assert.ok(error instanceof AuditAppendError);
      assert.equal(error.rolledBack, false, 'the error says the trail was not restored');
      assert.match(error.message, /could not be removed/);
      return true;
    });
    assert.ok(raw().length > before.length, 'the partial line is still there');
    assert.notEqual(raw().at(-1), 0x0a);
    const next = await recordDecision(record('after'));
    const all = lines();
    assert.equal(all.length, 4, 'the new record is on its own line');
    assert.equal(JSON.parse(all[3]).hash, next.hash);
    assert.equal(next.prev, good[1].hash, 'and chains to the last whole record');
    assert.deepEqual((await verifyAudit()).problems, ['line 3: not valid JSON']);
  });
});

test('E2C-SHIELD-144: undoing a failed append never removes bytes this append did not write', async () => {
  await trail(2, async ({ raw, lines }) => {
    const before = raw();
    const foreign = `${JSON.stringify({ note: 'written by another process that took over a stale lock' })}\n`;
    // Something else appended while this append was failing: the file no longer ends with our bytes.
    const raced = (fd) => { writeSync(fd, foreign); throw failing('EIO'); };
    await assert.rejects(recordDecision(record('raced'), { write: raced }), (error) => error instanceof AuditAppendError && error.rolledBack === false);
    assert.equal(raw().toString('utf8'), `${before.toString('utf8')}${foreign}`, 'the other writer\'s line was left alone');
    assert.equal(lines().length, 3);
  });
});

/** A real service process whose files may not grow past `blocks` units of the shell's file-size limit. */
async function limitedService(blocks) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-hard-')));
  const serviceHome = join(root, 'service-home');
  const proj = join(root, 'proj');
  for (const dir of [serviceHome, proj, join(root, 'user-atp'), join(root, 'user-claude')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(serviceHome, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
  const env = { ...process.env, ATP_HOME: serviceHome, NO_COLOR: '1' };
  assert.equal(spawnSync(process.execPath, [BIN, 'identity', 'create'], { env, stdio: 'ignore' }).status, 0);
  const socket = join(root, 'atpd.sock');
  // The limit is set by the shell and inherited by the service; nothing here needs root.
  const child = spawn('/bin/sh', ['-c', 'ulimit -f "$0" && exec "$@"', String(blocks), process.execPath, BIN, 'service', 'run', '--socket', socket], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    child.stderr.on('data', (chunk) => { err += chunk; if (err.includes('listening on')) resolve(); });
    child.on('exit', (code) => reject(new Error(`service exited ${code}: ${err}`)));
  });
  const stop = () => new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) return resolve(); child.removeAllListeners('exit'); child.on('exit', resolve); child.kill('SIGTERM'); });
  return { root, serviceHome, proj, socket, env, alive: () => child.exitCode === null && child.signalCode === null, log: () => err, cleanup: async () => { await stop(); rmSync(root, { recursive: true, force: true }); } };
}

test('E2C-SHIELD-145: a real service that runs out of room mid-record blocks the call and leaves only whole records', { skip: process.platform !== 'linux' || !existsSync('/bin/sh') }, async () => {
  const w = await limitedService(64);
  const saved = { ATP_HOME: process.env.ATP_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.ATP_HOME = join(w.root, 'user-atp');
  process.env.CLAUDE_CONFIG_DIR = join(w.root, 'user-claude');
  try {
    const file = join(w.serviceHome, 'audit.jsonl');
    const ask = async (i) => {
      const stdout = sink(); const stderr = sink();
      const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(w.proj, `f${i}`) }, cwd: w.proj, session_id: 's', tool_use_id: `t${i}` };
      const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify(payload), serviceConfig: { socket: w.socket } });
      return { code, err: stderr.text() };
    };
    let given = 0;
    let blocked = null;
    for (let i = 0; i < 200 && !blocked; i += 1) {
      const r = await ask(i);
      if (r.code === 0) given += 1; else blocked = r;
    }
    assert.ok(given >= 1, 'some decisions fit under the limit');
    assert.ok(blocked, 'the limit was reached');
    assert.equal(blocked.code, 2, 'the call whose record did not fit is blocked');
    assert.match(blocked.err, /service unavailable \(service refused: internal error\)/);
    assert.match(w.log(), /audit write failed \(short write/, 'the service really met a short write, not some other failure');
    // It stays that way: more calls are blocked, and none of them leaves anything behind.
    const sizeAfterFirstBlock = readFileSync(file).length;
    for (let i = 0; i < 3; i += 1) assert.equal((await ask(1000 + i)).code, 2);
    assert.ok(w.alive(), 'the service is still running');
    const raw = readFileSync(file, 'utf8');
    assert.equal(Buffer.byteLength(raw), sizeAfterFirstBlock);
    assert.ok(raw.endsWith('\n'), 'the trail ends at the end of a record');
    const entries = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));  // every line is a whole record
    assert.equal(entries.length, given, 'one record for each decision given, none for the blocked ones');
    assert.ok(entries.every((e) => e.kind === 'decision' && e.pqSig));
    const verify = JSON.parse(spawnSync(process.execPath, [BIN, 'audit', 'verify', '--json'], { env: w.env, encoding: 'utf8' }).stdout);
    assert.deepEqual(verify.problems, []);
    assert.equal(verify.entries, given);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await w.cleanup();
  }
});

/** A service in this process with one socket per made-up account. `fn` gets ask/hook/entries helpers. */
async function limitedSockets(rateLimit, fn, clock) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-hard-')));
  const serviceHome = join(root, 'service-home');
  const proj = join(root, 'proj');
  mkdirSync(serviceHome, { recursive: true }); mkdirSync(proj, { recursive: true });
  writeFileSync(join(serviceHome, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
  const a = join(root, 'a.sock'); const b = join(root, 'b.sock');
  const logged = [];
  try {
    await withEnv({ ATP_HOME: serviceHome, CLAUDE_CONFIG_DIR: join(root, 'claude') }, async () => {
      await createIdentity({}); // the service refuses to start without a signing identity
      const service = await startService({ sockets: [{ path: a, uid: 4101 }, { path: b, uid: 4102 }], socketMode: 0o600, log: (line) => logged.push(line), ...(clock ? { clock } : {}), ...(rateLimit === undefined ? {} : { rateLimit }) });
      let n = 0;
      const payload = () => { n += 1; return { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(proj, `f${n}`) }, cwd: proj, tool_use_id: `t${n}`, session_id: 's' }; };
      // Resolves 'ok' for a decision, or the error text for a refusal.
      const ask = (socket) => { const p = payload(); return callService({ socket }, 'claude.decide', { payload: p, context: hookContext(p) }).then(() => 'ok', (error) => error.message); };
      const hook = async (socket) => {
        const stdout = sink(); const stderr = sink();
        const code = await runClaudeHook({ stdout, stderr, input: JSON.stringify(payload()), serviceConfig: { socket } });
        return { code, out: stdout.text(), err: stderr.text() };
      };
      const file = join(serviceHome, 'audit.jsonl');
      const entries = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
      let closed = false;
      const close = async () => { if (!closed) { closed = true; await service.close(); } };
      try { await fn({ a, b, ask, hook, entries, close, logged }); } finally { await close(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const many = async (count, ask) => { const results = []; for (let i = 0; i < count; i += 1) results.push(await ask()); return results; };
const REFUSED = 'service refused: rate limited';

test('E2C-SHIELD-146: requests over a socket\'s limit are refused with a proper answer, the hook blocks, and no decision is recorded for them', { skip: !posix }, async () => {
  // Refill is so slow here that the allowance is, for the length of the test, just the burst.
  await limitedSockets({ burst: 3, refillPerSecond: 0.001, windowMs: 60_000 }, async ({ a, ask, hook, entries }) => {
    assert.deepEqual(await many(3, () => ask(a)), ['ok', 'ok', 'ok']);
    assert.deepEqual(await many(5, () => ask(a)), Array(5).fill(REFUSED), 'a well-formed error answer, not a dropped connection');
    // The same on the wire, and for a request that is not even a decision.
    assert.equal(await callService({ socket: a }, 'ping', {}).then(() => 'ok', (error) => error.message), REFUSED);
    const blocked = await hook(a);
    assert.equal(blocked.code, 2, 'the hook blocks the tool call');
    assert.equal(blocked.out, '', 'and emits no decision');
    assert.match(blocked.err, /service unavailable \(service refused: rate limited\); blocking/);
    const kinds = entries().map((e) => e.kind);
    assert.deepEqual(kinds, ['decision', 'decision', 'decision'], 'seven refusals added nothing to the trail while the window is open');
  });
});

test('E2C-SHIELD-147: a limited account gets one record per window with the number refused, and other accounts are not affected', { skip: !posix }, async () => {
  await limitedSockets({ burst: 3, refillPerSecond: 0.001, windowMs: 250 }, async ({ a, b, ask, entries, logged }) => {
    assert.deepEqual(await many(10, () => ask(a)), [...Array(3).fill('ok'), ...Array(7).fill(REFUSED)]);
    // Account b has its own allowance, untouched by what a did.
    assert.deepEqual(await many(3, () => ask(b)), ['ok', 'ok', 'ok']);
    await sleep(600);
    let limited = entries().filter((e) => e.kind === 'rate-limited');
    assert.equal(limited.length, 1, 'seven refusals, one record');
    assert.equal(limited[0].count, 7);
    assert.equal(limited[0].requester, 'uid:4101');
    assert.equal(limited[0].requesterBasis, 'socket-permissions');
    assert.equal(limited[0].custody, 'service');
    assert.deepEqual([limited[0].burst, limited[0].refillPerSecond, limited[0].windowMs], [3, 0.001, 250]);
    assert.equal(entries().filter((e) => e.kind === 'decision').length, 6);
    // A later window gets its own record with its own count.
    assert.deepEqual(await many(2, () => ask(a)), [REFUSED, REFUSED]);
    assert.equal(await ask(b), REFUSED, 'b is limited by its own use, not earlier');
    await sleep(600);
    limited = entries().filter((e) => e.kind === 'rate-limited');
    assert.deepEqual(limited.map((e) => [e.requester, e.count]).sort(), [['uid:4101', 2], ['uid:4101', 7], ['uid:4102', 1]].sort());
    assert.equal(logged.filter((line) => line.includes('rate limit reached')).length, 3, 'the operator log has one line per window, not one per request');
    assert.deepEqual((await verifyAudit()).problems, [], 'the records are part of the one hash chain');
  });
});

test('E2C-SHIELD-148: the allowance comes back with time, the defaults are roomy, and refusals still pending are recorded when the service stops', { skip: !posix }, async () => {
  assert.deepEqual({ ...DEFAULT_RATE_LIMIT }, { burst: 60, refillPerSecond: 20, windowMs: 60_000 });
  // Defaults: a burst of sixty requests at once from one account all get answers.
  await limitedSockets(undefined, async ({ a, entries }) => {
    const answers = await Promise.all(Array.from({ length: 60 }, () => callService({ socket: a }, 'ping', {}).then(() => 'ok', (error) => error.message)));
    assert.deepEqual(answers, Array(60).fill('ok'));
    assert.equal(entries().length, 0);
  });
  // A clock the test moves by hand: the outcome must not depend on how fast the machine answers.
  let fakeNow = 1_000;
  await limitedSockets({ burst: 2, refillPerSecond: 20, windowMs: 60_000 }, async ({ a, ask, entries, close }) => {
    assert.deepEqual(await Promise.all([ask(a), ask(a), ask(a), ask(a)]).then((r) => r.sort()), ['ok', 'ok', REFUSED, REFUSED]);
    fakeNow += 300;                                                      // 20 a second for 0.3 s is six, but the allowance never goes above the burst
    assert.deepEqual(await Promise.all([ask(a), ask(a), ask(a)]).then((r) => r.sort()), ['ok', 'ok', REFUSED]);
    assert.equal(entries().filter((e) => e.kind === 'rate-limited').length, 0, 'the window (a minute) has not ended');
    await close();
    const limited = entries().filter((e) => e.kind === 'rate-limited');
    assert.equal(limited.length, 1);
    assert.equal(limited[0].count, 3);
  }, () => fakeNow);
});

test('E2C-SHIELD-149: a rate limit that makes no sense is refused when the service starts', async () => {
  for (const rateLimit of [{ burst: 0 }, { burst: 1.5 }, { burst: -1 }, { refillPerSecond: 0 }, { refillPerSecond: Infinity }, { refillPerSecond: 'fast' }, { windowMs: 0 }, 'off', false, null]) {
    await assert.rejects(startService({ socket: join(tmpdir(), 'atp-never-listens.sock'), rateLimit, log: () => {} }), /rateLimit/, JSON.stringify(rateLimit));
  }
  assert.ok(!existsSync(join(tmpdir(), 'atp-never-listens.sock')));
});
