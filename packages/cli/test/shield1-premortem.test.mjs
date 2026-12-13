// Tests for problems the premortem of 2026-12-13 found by running the code
// (E2C-SHIELD-160..163): records that did not say what was asked, a service
// that decided without a signing key, and verification that could not read a
// large trail.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, recordDecision, verifyAudit } from '../src/audit.mjs';
import { claudeDecisionRecord } from '../src/hook.mjs';
import { createIdentity } from '../src/identity.mjs';
import { callService, hookContext } from '../src/service/client.mjs';
import { startService } from '../src/service/server.mjs';

const posix = process.platform !== 'win32';

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

function home() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-pm-')));
  const serviceHome = join(root, 'service-home');
  const proj = join(root, 'proj');
  mkdirSync(serviceHome, { recursive: true }); mkdirSync(proj, { recursive: true });
  writeFileSync(join(serviceHome, 'settings.json'), JSON.stringify({ profile: 'dev-mode' }));
  return { root, serviceHome, proj, trail: () => readFileSync(join(serviceHome, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('E2C-SHIELD-160: a decision record carries a hash of the exact tool input, so it says what was asked', { skip: !posix }, async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome, CLAUDE_CONFIG_DIR: join(h.root, 'claude') }, async () => {
      await createIdentity({});
      const service = await startService({ socket: join(h.root, 's.sock'), log: () => {} });
      const ask = (id, input) => {
        const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input, cwd: h.proj, tool_use_id: id, session_id: 's' };
        return callService({ socket: service.socket }, 'claude.decide', { payload, context: hookContext(payload) });
      };
      try {
        await ask('one', { command: 'rm -rf build', description: 'clean' });
        await ask('two', { description: 'clean', command: 'rm -rf build' });
        await ask('three', { command: 'rm -rf /' });
      } finally { await service.close(); }
      const [one, two, three] = h.trail();
      const expected = `sha256:${createHash('sha256').update('{"command":"rm -rf build","description":"clean"}').digest('hex')}`;
      assert.equal(one.inputHash, expected, 'the hash is over the canonical JSON of the input');
      assert.equal(two.inputHash, expected, 'key order does not change it');
      assert.notEqual(three.inputHash, expected, 'a different command has a different hash');
      assert.ok(!JSON.stringify(one).includes('rm -rf'), 'the input itself is not stored');
      assert.equal(digestOf({ command: 'rm -rf build', description: 'clean' }), expected, 'a reader can recompute it');
      assert.deepEqual((await verifyAudit()).problems, []);
    });
    assert.equal(claudeDecisionRecord({ hook_event_name: 'PreToolUse', tool_name: 'X' }, { profile: 'p' }, { decision: 'deny' }).inputHash, null, 'no input, no hash');
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-161: the service does not start, and does not decide, without a signing identity', { skip: !posix }, async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome, CLAUDE_CONFIG_DIR: join(h.root, 'claude') }, async () => {
      await assert.rejects(startService({ socket: join(h.root, 'never.sock'), log: () => {} }), /signing identity/);
      await createIdentity({});
      const service = await startService({ socket: join(h.root, 's.sock'), log: () => {} });
      try {
        const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, cwd: h.proj, tool_use_id: 'a', session_id: 's' };
        const first = await callService({ socket: service.socket }, 'claude.decide', { payload, context: hookContext(payload) });
        assert.equal(first.result.exitCode, 0);
        // The key disappears while the service runs: it must stop giving decisions rather than write unsigned ones.
        unlinkSync(join(h.serviceHome, 'identity.json'));
        await assert.rejects(callService({ socket: service.socket }, 'claude.decide', { payload: { ...payload, tool_use_id: 'b' }, context: hookContext(payload) }));
      } finally { await service.close(); }
      const entries = h.trail();
      assert.equal(entries.length, 1, 'nothing unsigned was written');
      assert.ok(entries[0].sig && entries[0].pqSig);
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-162: verification rejects an unsigned record that claims the service wrote it', async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome }, async () => {
      // As an older build wrote it when the service had no key: custody "service", no signature.
      const body = { v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Bash', custody: 'service', prev: 'genesis' };
      const canonical = (v) => (v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
      const hash = createHash('sha256').update(canonical(body)).digest('hex');
      appendFileSync(join(h.serviceHome, 'audit.jsonl'), `${JSON.stringify({ ...body, hash })}\n`);
      const verify = await verifyAudit();
      assert.equal(verify.ok, false);
      assert.ok(verify.problems.some((p) => p.includes('line 1') && p.includes('unsigned')));
      assert.notEqual(verify.keyCustody, 'service', 'custody is not reported from an unsigned record');
      await assert.rejects(recordDecision({ kind: 'decision', decision: 'allow', tool: 'Bash', custody: 'service' }), /unsigned|identity/);
    });
  } finally { h.cleanup(); }
});

test('E2C-SHIELD-163: verification reads the trail as a stream and handles one larger than a single string can hold in pieces', async () => {
  const h = home();
  try {
    await withEnv({ ATP_HOME: h.serviceHome }, async () => {
      await createIdentity({});
      for (let i = 0; i < 40; i += 1) await recordDecision({ kind: i % 4 === 3 ? 'outcome' : 'decision', decision: 'allow', tool: 'Read', n: i });
      const audit = await import('../src/audit.mjs');
      const full = await audit.verifyAudit();
      assert.deepEqual(full.problems, []);
      assert.equal(full.entries, 40);
      assert.equal(full.outcomes, 10);
      assert.equal(full.pqSigned, 40);
      // With a read block far smaller than one record, every record still spans many reads and the result is identical.
      const tiny = await audit.verifyAudit({ blockBytes: 97 });
      assert.deepEqual({ ...tiny, problems: [] }, { ...full, problems: [] });
      assert.deepEqual(tiny.problems, []);
      assert.ok(audit.maxBufferedForVerify() < 64 * 1024, 'memory held at once is about one record, not the whole trail');
      // A change in the middle is still found, at the right line.
      const file = join(h.serviceHome, 'audit.jsonl');
      const lines = readFileSync(file, 'utf8').split('\n');
      lines[20] = lines[20].replace('"tool":"Read"', '"tool":"Bash"');
      writeFileSync(file, lines.join('\n'));
      const broken = await audit.verifyAudit({ blockBytes: 97 });
      assert.ok(broken.problems.some((p) => p.startsWith('line 21:')));
    });
  } finally { h.cleanup(); }
});
