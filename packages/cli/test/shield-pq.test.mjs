// Post-quantum signing of the audit trail (E2C-SHIELD-130..136).
//
// Every record written under an identity that holds an ML-DSA-65 key carries
// two signatures over the same hash: Ed25519 and ML-DSA-65. Verification
// needs both, ties both keys to the signing DID, and refuses a trail that
// goes back to classical-only signing after hybrid signing has started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, sign as edSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CryptoUtils, DidAtp } from 'atp-sdk';

const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64 = (text) => new Uint8Array(Buffer.from(text, 'base64url'));

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const bodyHash = (body) => createHash('sha256').update(canonical(body)).digest('hex');

// The end receipt (audit.head.json). These tests rewrite the trail by hand, standing in for someone
// who holds the signing keys. Such a person would put the receipt right as well, so `write` does:
// it issues a receipt for the last numbered record, signed by whoever signed that record, or removes
// the receipt when no record is numbered. What a receipt catches has its own tests (shield-head.test.mjs).
const KNOWN_IDENTITIES = [];
function edSignSync(text, secretKeyB64) {
  const seed = Buffer.from(secretKeyB64, 'base64url').subarray(0, 32);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  return edSign(null, Buffer.from(text, 'utf8'), key).toString('base64url');
}
function putReceiptRight(home, entries) {
  const file = join(home, 'audit.head.json');
  const last = [...entries].reverse().find((e) => Number.isSafeInteger(e?.seq));
  if (!last) { rmSync(file, { force: true }); return; }
  const receipt = { type: 'atp.audit-head.v1', count: last.seq, head: last.hash, ts: new Date().toISOString() };
  let ids = [...KNOWN_IDENTITIES];
  try { ids.push(JSON.parse(readFileSync(join(home, 'identity.json'), 'utf8'))); } catch { /* no identity */ }
  const id = ids.find((i) => i.ed25519?.publicKey === last.signer);
  if (id) {
    const digest = createHash('sha256').update(`atp.audit-head.v1\n${canonical(receipt)}`).digest('hex');
    receipt.did = last.did ?? id.did;
    receipt.signer = id.ed25519.publicKey;
    receipt.sig = edSignSync(digest, id.ed25519.secretKey);
    if (last.pqSigner) { receipt.pqSigner = id.mlDsa65.publicKey; receipt.pqSig = b64(CryptoUtils.signMlDsa65(digest, unb64(id.mlDsa65.secretKey))); }
  }
  writeFileSync(file, JSON.stringify(receipt));
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'atp-pq-'));
  const home = join(root, 'atp');
  const proj = join(root, 'proj');
  mkdirSync(proj, { recursive: true });
  const env = { ...process.env, ATP_HOME: home, CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
  const run = (args, input) => spawnSync(process.execPath, [bin, ...args], { env, cwd: proj, input, encoding: 'utf8' });
  const json = (args) => JSON.parse(run([...args, '--json']).stdout);
  const decide = (n = 1) => {
    for (let i = 0; i < n; i += 1) {
      run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(proj, `f${i}`) }, cwd: proj, tool_use_id: `t${i}`, session_id: 's' }));
    }
  };
  const file = join(home, 'audit.jsonl');
  const read = () => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const write = (entries) => { writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`); putReceiptRight(home, entries); };
  const identity = () => JSON.parse(readFileSync(join(home, 'identity.json'), 'utf8'));
  return { root, home, proj, run, json, decide, read, write, identity, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A correctly chained record signed with Ed25519 only, as CLI 0.2.1 and earlier wrote them. */
async function classicalEntry(id, prev, extra = {}) {
  const body = { v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', ...extra, prev };
  const hash = bodyHash(body);
  const sig = await CryptoUtils.signEd25519(hash, unb64(id.ed25519.secretKey));
  return { ...body, hash, did: id.did, signer: id.ed25519.publicKey, sig: b64(sig) };
}

test('E2C-SHIELD-130: every record carries an Ed25519 and an ML-DSA-65 signature, and verification counts both', () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(3);
    const entries = s.read();
    assert.equal(entries.length, 3);
    for (const e of entries) {
      assert.equal(e.sigAlg, 'Ed25519+ML-DSA-65');
      assert.ok(e.sig && e.signer && e.pqSig && e.pqSigner && e.did);
      assert.equal(unb64(e.pqSig).length, 3309);
      assert.equal(unb64(e.pqSigner).length, 1952);
      assert.equal(CryptoUtils.verifyMlDsa65(e.hash, unb64(e.pqSig), unb64(e.pqSigner)), true);
    }
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, true);
    assert.equal(verify.signed, 3);
    assert.equal(verify.pqSigned, 3);
    assert.equal(verify.postQuantum, 'all');
    assert.deepEqual(verify.signerDids, [s.identity().did]);
    assert.equal(s.json(['audit', 'verify', '--require-pq']).ok, true);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-131: a record whose ML-DSA-65 signature is wrong fails even though its Ed25519 signature is valid', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    const entries = s.read();
    const other = await DidAtp.generate('localhost', ['other']);
    entries[1].pqSig = b64(CryptoUtils.signMlDsa65(entries[1].hash, other.keyPair.mlDsa65.secretKey));
    s.write(entries);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('line 2') && p.includes('ML-DSA-65')));
    assert.equal(await CryptoUtils.verifyEd25519(entries[1].hash, unb64(entries[1].sig), unb64(entries[1].signer)), true);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-132: removing the ML-DSA-65 signature from a hybrid record is detected', () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    const entries = s.read();
    delete entries[0].pqSig;
    delete entries[0].pqSigner;
    s.write(entries);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('line 1') && p.includes('ML-DSA-65')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-133: a classical-only record after hybrid signing has started is a downgrade', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    const entries = s.read();
    entries.push(await classicalEntry(s.identity(), entries[1].hash));
    s.write(entries);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('line 3') && p.includes('downgrade')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-134: an older classical-only trail still verifies, is reported as not post-quantum, and fails --require-pq', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const id = s.identity();
    const first = await classicalEntry(id, 'genesis');
    const second = await classicalEntry(id, first.hash, { tool: 'Write' });
    mkdirSync(s.home, { recursive: true });
    s.write([first, second]);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, true);
    assert.equal(verify.signed, 2);
    assert.equal(verify.pqSigned, 0);
    assert.equal(verify.postQuantum, 'none');
    const strict = s.json(['audit', 'verify', '--require-pq']);
    assert.equal(strict.ok, false);
    assert.ok(strict.problems.some((p) => p.includes('ML-DSA-65')));
    // New records appended to the old trail are hybrid, and the mixed trail is reported as partial.
    s.decide(1);
    const mixed = s.json(['audit', 'verify']);
    assert.equal(mixed.ok, true);
    assert.equal(mixed.pqSigned, 1);
    assert.equal(mixed.postQuantum, 'partial');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-135: both keys must belong to the signing DID, so a substituted ML-DSA-65 key is rejected', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(1);
    const entries = s.read();
    const other = await DidAtp.generate('localhost', ['other']);
    // Self-consistent substitute: a valid ML-DSA-65 signature under a key that is not the DID's.
    entries[0].pqSigner = b64(other.keyPair.mlDsa65.publicKey);
    entries[0].pqSig = b64(CryptoUtils.signMlDsa65(entries[0].hash, other.keyPair.mlDsa65.secretKey));
    s.write(entries);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('line 1') && p.includes('DID')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-136: --expect-did fails a trail signed by any other identity', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(1);
    const did = s.identity().did;
    assert.equal(s.json(['audit', 'verify', '--expect-did', did]).ok, true);
    const other = await DidAtp.generate('localhost', ['other']);
    const wrong = s.json(['audit', 'verify', '--expect-did', other.did]);
    assert.equal(wrong.ok, false);
    assert.ok(wrong.problems.some((p) => p.includes('expected')));
  } finally { s.cleanup(); }
});

// Findings from the independent agent review of 2026-12-13 (F01, F02, F04).

test('E2C-SHIELD-137: a record with an undefined field still verifies (review F01)', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const { recordDecision, verifyAudit } = await import('../src/audit.mjs');
    const old = process.env.ATP_HOME;
    process.env.ATP_HOME = s.home;
    try {
      await recordDecision({ kind: 'decision', decision: 'deny', tool: 'Read', event: undefined, toolUseId: undefined, nested: { a: undefined, b: [undefined, 1] } });
      await recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read' });
      const verify = await verifyAudit();
      assert.deepEqual(verify.problems, []);
      assert.equal(verify.pqSigned, 2);
    } finally { if (old === undefined) delete process.env.ATP_HOME; else process.env.ATP_HOME = old; }
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-138: a classical-only record signed by a key its DID does not name is rejected, and --expect-did rejects unsigned records (review F02)', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const id = s.identity();
    const forger = await DidAtp.generate('localhost', ['forger']);
    const forged = await classicalEntry({ did: id.did, ed25519: { publicKey: b64(forger.keyPair.ed25519.publicKey), secretKey: b64(forger.keyPair.ed25519.secretKey) } }, 'genesis');
    mkdirSync(s.home, { recursive: true });
    s.write([forged]);
    const plain = s.json(['audit', 'verify']);
    assert.equal(plain.ok, false);
    assert.ok(plain.problems.some((p) => p.includes('line 1') && p.includes('DID')));
    assert.equal(s.json(['audit', 'verify', '--expect-did', id.did]).ok, false);
    // An unsigned, correctly chained record cannot satisfy --expect-did.
    const body = { v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', prev: 'genesis' };
    s.write([{ ...body, hash: bodyHash(body) }]);
    assert.equal(s.json(['audit', 'verify']).ok, true);
    const strict = s.json(['audit', 'verify', '--expect-did', id.did]);
    assert.equal(strict.ok, false);
    assert.ok(strict.problems.some((p) => p.includes('line 1') && p.includes('unsigned')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-139: a torn last line does not swallow the next record or hide a re-anchored chain (review F04)', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    const raw = readFileSync(join(s.home, 'audit.jsonl'), 'utf8');
    // A write cut short: half a record and no newline, as a full disk leaves it.
    writeFileSync(join(s.home, 'audit.jsonl'), `${raw}{"v":1,"ts":"2026-12-13T00:00:00.000Z","kind":"decis`);
    s.decide(1);
    const lines = readFileSync(join(s.home, 'audit.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 4, 'the new record is on its own line');
    const last = JSON.parse(lines[3]);
    const second = JSON.parse(lines[1]);
    assert.equal(last.prev, second.hash, 'the new record chains to the last good record, not to genesis');
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('line 3') && p.includes('not valid JSON')));
    // A record after an invalid line that restarts the chain is reported, not skipped.
    const entries = lines.slice(0, 2).map((l) => JSON.parse(l));
    const restart = await classicalEntry(s.identity(), 'genesis');
    writeFileSync(join(s.home, 'audit.jsonl'), `${JSON.stringify(entries[0])}\nnot json\n${JSON.stringify(restart)}\n`);
    const broken = s.json(['audit', 'verify']);
    assert.ok(broken.problems.some((p) => p.includes('line 3') && p.includes('chain broken')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-140: record size is bounded and appending does not re-read the whole trail (review F03)', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const audit = await import('../src/audit.mjs');
    const old = process.env.ATP_HOME;
    process.env.ATP_HOME = s.home;
    try {
      const huge = 'A'.repeat(900_000);
      const entry = await audit.recordDecision({ kind: 'decision', decision: 'deny', tool: huge, reason: `not allowed: ${huge}`, nested: { deep: huge } });
      assert.ok(entry.tool.length <= audit.MAX_FIELD_CHARS + 40, 'long fields are cut');
      assert.ok(entry.tool.includes('truncated'));
      assert.ok(JSON.stringify(entry).length < 16_000, 'a record stays small whatever was sent');
      // The last hash comes from the end of the file: a large unreadable region earlier in the trail is never parsed.
      const file = join(s.home, 'audit.jsonl');
      const good = readFileSync(file, 'utf8');
      writeFileSync(file, `${'x'.repeat(3_000_000)}\n${good}`);
      assert.equal(audit.lastHashForTest(), entry.hash);
      const next = await audit.recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read' });
      assert.equal(next.prev, entry.hash);
      assert.ok(audit.bytesReadForLastHash() < 200_000, 'only the tail of the trail is read');
      const verify = await audit.verifyAudit();
      assert.deepEqual(verify.problems, ['line 1: not valid JSON'], 'only the junk line is reported; the records after it still chain');
    } finally { if (old === undefined) delete process.env.ATP_HOME; else process.env.ATP_HOME = old; }
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-190: --expect-did with a hybrid DID rejects a trail rewritten with only the Ed25519 key', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    const id = s.identity();
    // Someone who holds only the Ed25519 secret key rebuilds the trail from the first record on,
    // so hybrid signing never "starts" and the per-trail downgrade rule has nothing to compare with.
    const first = await classicalEntry(id, 'genesis', { decision: 'allow', tool: 'Bash' });
    const second = await classicalEntry(id, first.hash, { decision: 'allow', tool: 'Bash' });
    s.write([first, second]);
    const expected = s.json(['audit', 'verify', '--expect-did', id.did]);
    assert.equal(expected.ok, false);
    assert.deepEqual(expected.problems, ['line 1: no ML-DSA-65 signature', 'line 2: no ML-DSA-65 signature']);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-191: --expect-did fails when the records\' DID names no key, since any key could have signed them', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const attacker = s.identity();
    const unbound = 'did:atp:victim.example:agent';
    const forged = { ...(await classicalEntry(attacker, 'genesis')), did: unbound };
    s.write([forged]);
    const expected = s.json(['audit', 'verify', '--expect-did', unbound]);
    assert.equal(expected.ok, false);
    assert.ok(expected.problems.some((p) => p.includes('names no Ed25519 key')), expected.problems.join('; '));
  } finally { s.cleanup(); }
});
