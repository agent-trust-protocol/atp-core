// Post-quantum signing of the audit trail (E2C-SHIELD-130..136).
//
// Every record written under an identity that holds an ML-DSA-65 key carries
// two signatures over the same hash: Ed25519 and ML-DSA-65. Verification
// needs both, ties both keys to the signing DID, and refuses a trail that
// goes back to classical-only signing after hybrid signing has started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  const write = (entries) => writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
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
