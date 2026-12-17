// Tests for what the attacker check of 2026-12-13 broke on the combined code
// (E2C-SHIELD-174..179). Each was written to fail first.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { recordDecision, verifyAudit } from '../src/audit.mjs';
import { claudeDecisionRecord } from '../src/hook.mjs';
import { createIdentity } from '../src/identity.mjs';
import { callService, hookContext } from '../src/service/client.mjs';
import { MAX_CONNECTIONS_PER_SOCKET, startService } from '../src/service/server.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const posix = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}
function home() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-atk-')));
  const serviceHome = join(root, 'service-home');
  const proj = join(root, 'proj');
  mkdirSync(serviceHome, { recursive: true }); mkdirSync(proj, { recursive: true });
  writeFileSync(join(serviceHome, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
  const file = join(serviceHome, 'audit.jsonl');
  return { root, serviceHome, proj, file, lines: () => readFileSync(file, 'utf8').split('\n').filter(Boolean), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('E2C-SHIELD-174: one account cannot park connections: a cap per socket and a deadline for the whole request (attack A01)', { skip: !posix }, async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome, CLAUDE_CONFIG_DIR: join(h.root, 'claude') }, async () => {
      await createIdentity({});
      const a = join(h.root, 'a.sock'); const b = join(h.root, 'b.sock');
      const service = await startService({ sockets: [{ path: a, uid: 4101 }, { path: b, uid: 4102 }], socketMode: 0o600, log: () => {}, requestDeadlineMs: 400 });
      const open = [];
      try {
        // Park far more connections than the cap on socket a, each dripping bytes so an idle timeout never fires.
        const closed = [];
        for (let i = 0; i < MAX_CONNECTIONS_PER_SOCKET + 20; i += 1) {
          const c = createConnection({ path: a });
          c.on('error', () => {});
          c.on('close', () => closed.push(i));
          const drip = setInterval(() => { if (!c.destroyed) c.write(' '); }, 50);
          c.on('close', () => clearInterval(drip));
          open.push(c);
        }
        await sleep(150);
        assert.ok(closed.length >= 20, `connections past the cap are closed at once (closed ${closed.length})`);
        // The other account is unaffected while a is saturated.
        const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(h.proj, 'x') }, cwd: h.proj, tool_use_id: 'b1', session_id: 's' };
        const answer = await callService({ socket: b }, 'claude.decide', { payload, context: hookContext(payload) });
        assert.equal(answer.result.exitCode, 0);
        // Dripping does not keep a connection alive past the request deadline.
        await sleep(600);
        assert.equal(closed.length, MAX_CONNECTIONS_PER_SOCKET + 20, 'every parked connection has been closed by the deadline');
        // And socket a works again afterwards.
        const again = await callService({ socket: a }, 'ping', {});
        assert.ok(again.result);
      } finally { for (const c of open) c.destroy(); await service.close(); }
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-175: a record stays small whatever shape the caller sends (attack A02)', { skip: !posix }, async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome, CLAUDE_CONFIG_DIR: join(h.root, 'claude') }, async () => {
      await createIdentity({});
      // Wide and deep: every string is short, so a per-string limit alone does not help.
      const bloat = (depth) => (depth === 0 ? 'x'.repeat(500) : Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, bloat(depth - 1)])));
      const big = bloat(2);
      const record = claudeDecisionRecord({ hook_event_name: big, tool_name: big, session_id: big, tool_use_id: big, agent_id: big }, { profile: 'p' }, { decision: 'deny', category: null, enforcement: 'blocked', reason: 'r' });
      assert.equal(record.tool, null, 'a tool name that is not a string is not stored');
      assert.equal(record.event, null);
      const service = await startService({ socket: join(h.root, 's.sock'), log: () => {} });
      try {
        const payload = { hook_event_name: big, tool_name: big, tool_input: big, cwd: h.proj, tool_use_id: big, session_id: big };
        await callService({ socket: service.socket }, 'claude.decide', { payload, context: hookContext({ cwd: h.proj }) }).catch(() => {});
      } finally { await service.close(); }
      // Whatever the service did with that request, nothing large was stored.
      assert.ok(!statSync(h.file, { throwIfNoEntry: false }) || statSync(h.file).size < 40_000, 'the trail did not grow by the size of the request');
      // And the record writer itself has an overall budget, not only a per-string one.
      const entry = await recordDecision({ kind: 'decision', decision: 'deny', tool: 'Read', detail: bloat(3) });
      const withoutSignatures = JSON.stringify({ ...entry, sig: '', pqSig: '', pqSigner: '', signer: '' }).length;
      assert.ok(withoutSignatures < 12_000, `record body is bounded (${withoutSignatures} characters)`);
      assert.deepEqual((await verifyAudit()).problems, []);
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-176: a stored line must be exactly what the writer produces, so shadowed duplicate keys do not verify (attack A04)', async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome }, async () => {
      await createIdentity({});
      await recordDecision({ kind: 'decision', decision: 'deny', tool: 'Bash' });
      await recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read' });
      assert.deepEqual((await verifyAudit()).problems, []);
      const [first, second] = h.lines();
      // JSON.parse keeps the last of two keys, so a reader who scans the text sees "allow" first while the parsed record still says "deny".
      const shadowed = first.replace('{"v":1,', '{"decision":"allow","v":1,');
      assert.equal(JSON.parse(shadowed).decision, 'deny');
      writeFileSync(h.file, `${shadowed}\n${second}\n`);
      const verify = await verifyAudit();
      assert.ok(verify.problems.some((p) => p.startsWith('line 1:') && p.includes('stored form')), JSON.stringify(verify.problems));
      // Added whitespace is refused for the same reason.
      writeFileSync(h.file, `${first.replace('{"v":1,', '{ "v":1,')}\n${second}\n`);
      assert.ok((await verifyAudit()).problems.some((p) => p.startsWith('line 1:')));
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-177: a malformed line is reported as one problem and never stops the rest of the trail being checked (attack A06)', async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome }, async () => {
      await createIdentity({});
      for (let i = 0; i < 3; i += 1) await recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read', n: i });
      const [one, two, three] = h.lines();
      const broken = JSON.stringify({ ...JSON.parse(three), tool: 'Bash' });
      const deep = `${'['.repeat(5000)}${']'.repeat(5000)}`;
      const odd = JSON.stringify({ ...JSON.parse(two), sig: 7, signer: { a: 1 } });
      const { signer: _dropped, ...noSigner } = JSON.parse(two);
      writeFileSync(h.file, `null\n7\n"text"\n[]\n${deep}\n${one}\n${odd}\n${broken}\n${JSON.stringify(noSigner)}\n`);
      const verify = await verifyAudit();
      for (const line of [1, 2, 3, 4, 5]) assert.ok(verify.problems.some((p) => p.startsWith(`line ${line}:`)), `line ${line} is reported`);
      assert.ok(verify.problems.some((p) => p.startsWith('line 7:')), 'a record with a signature of the wrong type is a problem, not a crash');
      assert.ok(verify.problems.some((p) => p.startsWith('line 8:') && p.includes('hash')), 'the edit after the junk is still found');
      assert.ok(verify.problems.some((p) => p.startsWith('line 9:') && p.includes('no signer')), 'a signature with no signer is a problem, not a crash');
      assert.equal(verify.entries, 9);
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-178: the service does not start with an identity that cannot sign both ways (attack A08)', { skip: !posix }, async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome, CLAUDE_CONFIG_DIR: join(h.root, 'claude') }, async () => {
      await createIdentity({});
      const file = join(h.serviceHome, 'identity.json');
      const identity = JSON.parse(readFileSync(file, 'utf8'));
      delete identity.mlDsa65;
      writeFileSync(file, JSON.stringify(identity), { mode: 0o600 });
      await assert.rejects(startService({ socket: join(h.root, 'never.sock'), log: () => {} }), /ML-DSA-65/);
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-179: audit verify refuses a flag it does not know, so a mistyped check cannot pass silently (attack A10)', () => {
  const h = home();
  try {
    const env = { ...process.env, ATP_HOME: h.serviceHome, NO_COLOR: '1' };
    const run = (...args) => spawnSync(process.execPath, [BIN, 'audit', 'verify', ...args], { env, encoding: 'utf8' });
    appendFileSync(h.file, '');
    assert.equal(run().status, 0);
    // A flag typed without its dashes is an argument nobody asked for, not a check that passed.
    for (const args of [['expect-did', 'did:atp:x'], ['-expect-did', 'did:atp:x'], ['require-pq']]) {
      const result = run(...args);
      assert.notEqual(result.status, 0, `${args.join(' ')} is refused`);
      assert.match(`${result.stdout}${result.stderr}`, /unexpected argument/);
    }
    for (const flag of ['--expect_did', '--require-mldsa87', '--requirepq', '--expect-did=']) {
      const result = run(flag, 'did:atp:x');
      assert.notEqual(result.status, 0, `${flag} is refused`);
      assert.match(`${result.stdout}${result.stderr}`, /unknown|needs a value/i);
    }
  } finally { h.cleanup(); }
});
