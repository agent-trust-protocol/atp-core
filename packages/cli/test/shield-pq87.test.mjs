// ML-DSA-87 as a switch-on third signature on the audit trail (E2C-SHIELD-150..164).
//
// An identity signs with Ed25519 and ML-DSA-65 unless `atp identity add-key
// ml-dsa-87` has been run. After that every record carries a third signature,
// ML-DSA-87, under a key the identity's two DID-named keys vouch for in a key
// statement. The statement is stored in full once and referred to by hash.
//
// The helpers below rebuild hashes, statements and fingerprints on their own,
// without importing the code under test, so a test cannot pass because the
// writer and the verifier share a mistake.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, sign as edSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CryptoUtils, DidAtp } from 'atp-sdk';
import { declarationText } from '../src/service/install.mjs';
import { readServiceConfig, readServiceDeclaration, serviceLayout } from '../src/service/layout.mjs';

const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64 = (text) => new Uint8Array(Buffer.from(text, 'base64url'));
const TRIPLE = 'Ed25519+ML-DSA-65+ML-DSA-87';
const HYBRID = 'Ed25519+ML-DSA-65';

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const sha256hex = (text) => createHash('sha256').update(text).digest('hex');
const fingerprint = (publicKeyB64) => createHash('sha256').update(unb64(publicKeyB64)).digest('base64url');
const statementHash = (statement) => sha256hex(canonical(statement));

/** The record hash: everything except the hash itself, the signatures, the signer keys and the DID. */
function recordHash(entry) {
  const { hash, sig, signer, did, pqSig, pqSigner, pq87Sig, ...body } = entry;
  return sha256hex(canonical(body));
}

/** Recompute a record's hash and sign it again with the given identity file's keys (and an ML-DSA-87 secret key, when given). */
async function resign(entry, id, key87 = id.mlDsa87?.secretKey) {
  entry.hash = recordHash(entry);
  entry.did = id.did;
  entry.signer = id.ed25519.publicKey;
  entry.sig = b64(await CryptoUtils.signEd25519(entry.hash, unb64(id.ed25519.secretKey)));
  entry.pqSigner = id.mlDsa65.publicKey;
  entry.pqSig = b64(CryptoUtils.signMlDsa65(entry.hash, unb64(id.mlDsa65.secretKey)));
  if (key87) entry.pq87Sig = b64(CryptoUtils.signMlDsa87(entry.hash, unb64(key87)));
  else delete entry.pq87Sig;
  return entry;
}

/** A key statement for `publicKey`, signed with whatever secret keys are passed. */
async function makeStatement({ did, publicKey, edSecret, pqSecret, alg = 'ML-DSA-87' }) {
  const body = { type: 'atp-key-statement', v: 1, did, alg, publicKey, created: new Date().toISOString() };
  const input = `atp-key-statement:v1:${sha256hex(canonical(body))}`;
  const statement = { ...body };
  if (edSecret) statement.sig = b64(await CryptoUtils.signEd25519(input, unb64(edSecret)));
  if (pqSecret) statement.pqSig = b64(CryptoUtils.signMlDsa65(input, unb64(pqSecret)));
  return statement;
}

async function otherIdentity(name = 'other') {
  const { did, keyPair } = await DidAtp.generate('localhost', [name]);
  const identity = {
    did,
    ed25519: { publicKey: b64(keyPair.ed25519.publicKey), secretKey: b64(keyPair.ed25519.secretKey) },
    mlDsa65: { publicKey: b64(keyPair.mlDsa65.publicKey), secretKey: b64(keyPair.mlDsa65.secretKey) },
  };
  KNOWN_IDENTITIES.push(identity);
  return identity;
}

function newKey87() {
  const pair = CryptoUtils.generateMlDsa87KeyPair();
  return { publicKey: b64(pair.publicKey), secretKey: b64(pair.secretKey) };
}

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
  const root = mkdtempSync(join(tmpdir(), 'atp-pq87-'));
  const home = join(root, 'atp');
  const proj = join(root, 'proj');
  mkdirSync(proj, { recursive: true });
  const env = { ...process.env, ATP_HOME: home, CLAUDE_CONFIG_DIR: join(root, 'claude'), NO_COLOR: '1' };
  const run = (args, input) => spawnSync(process.execPath, [bin, ...args], { env, cwd: proj, input, encoding: 'utf8' });
  const json = (args) => JSON.parse(run([...args, '--json']).stdout);
  let calls = 0;
  const decide = (n = 1) => {
    for (let i = 0; i < n; i += 1) {
      calls += 1;
      run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(proj, `f${calls}`) }, cwd: proj, tool_use_id: `t${calls}`, session_id: 's' }));
    }
  };
  const file = join(home, 'audit.jsonl');
  const lines = () => readFileSync(file, 'utf8').trim().split('\n');
  const read = () => lines().map((l) => JSON.parse(l));
  const write = (entries) => { mkdirSync(home, { recursive: true }); writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`); putReceiptRight(home, entries); };
  const identityFile = join(home, 'identity.json');
  const identity = () => JSON.parse(readFileSync(identityFile, 'utf8'));
  return { root, home, proj, run, json, decide, lines, read, write, identity, identityFile, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** An identity with an ML-DSA-87 key and `n` three-signature records. */
function tripleSandbox(n = 2) {
  const s = sandbox();
  s.run(['identity', 'create']);
  const added = s.run(['identity', 'add-key', 'ml-dsa-87']);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  if (n) s.decide(n);
  return s;
}

const hasProblem = (verify, line, ...words) => verify.problems.some((p) => p.includes(`line ${line}:`) && words.every((w) => p.includes(w)));

test('E2C-SHIELD-150: an identity that has not switched ML-DSA-87 on is unchanged: two signatures, no new fields', () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    assert.equal(s.identity().mlDsa87, undefined);
    for (const e of s.read()) {
      assert.equal(e.sigAlg, HYBRID);
      assert.ok(e.sig && e.pqSig);
      for (const field of ['pq87Sig', 'pq87Stmt', 'keyStatement', 'pq87Signer']) assert.equal(e[field], undefined, field);
    }
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, true);
    assert.equal(verify.pqSigned, 2);
    assert.equal(verify.pq87Signed, 0);
    assert.equal(verify.postQuantum, 'all');
    assert.equal(s.json(['audit', 'verify', '--require-pq']).ok, true);
    assert.equal(s.json(['identity', 'show']).mlDsa87Fingerprint, null);
    assert.ok(!s.run(['audit', 'verify']).stdout.includes('ML-DSA-87'));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-151: add-key stores an ML-DSA-87 key and a key statement signed by both DID keys, leaves the DID alone, and never prints the secret key', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const before = s.identity();
    const added = s.run(['identity', 'add-key', 'ml-dsa-87', '--json']);
    assert.equal(added.status, 0, added.stderr);
    const id = s.identity();
    assert.equal(id.did, before.did, 'the did:atp identifier does not change');
    assert.deepEqual(id.ed25519, before.ed25519);
    assert.deepEqual(id.mlDsa65, before.mlDsa65);
    assert.equal(unb64(id.mlDsa87.publicKey).length, 2592);
    assert.equal(unb64(id.mlDsa87.secretKey).length, 4896);
    assert.equal(statSync(s.identityFile).mode & 0o777, 0o600);
    assert.ok(!added.stdout.includes(id.mlDsa87.secretKey), 'the secret key is not printed');
    // The statement names the DID, the algorithm, the key and a creation time, and both DID keys signed it.
    const st = id.mlDsa87.statement;
    assert.deepEqual(Object.keys(st).sort(), ['alg', 'created', 'did', 'pqSig', 'publicKey', 'sig', 'type', 'v']);
    assert.equal(st.did, id.did);
    assert.equal(st.alg, 'ML-DSA-87');
    assert.equal(st.publicKey, id.mlDsa87.publicKey);
    assert.ok(!Number.isNaN(Date.parse(st.created)));
    const { sig, pqSig, ...body } = st;
    const input = `atp-key-statement:v1:${sha256hex(canonical(body))}`;
    assert.equal(await CryptoUtils.verifyEd25519(input, unb64(sig), unb64(id.ed25519.publicKey)), true);
    assert.equal(CryptoUtils.verifyMlDsa65(input, unb64(pqSig), unb64(id.mlDsa65.publicKey)), true);
    // `atp identity` prints the fingerprint an administrator pins: SHA-256 of the public key, base64url.
    const shown = s.json(['identity', 'show']);
    assert.equal(shown.mlDsa87Fingerprint, fingerprint(id.mlDsa87.publicKey));
    assert.equal(JSON.parse(added.stdout).mlDsa87Fingerprint, shown.mlDsa87Fingerprint);
    assert.ok(s.run(['identity']).stdout.includes(shown.mlDsa87Fingerprint));
    assert.ok(!s.run(['identity']).stdout.includes(id.mlDsa87.secretKey));
    // A second key is refused: the first one stays.
    const again = s.run(['identity', 'add-key', 'ml-dsa-87']);
    assert.notEqual(again.status, 0);
    assert.equal(s.identity().mlDsa87.publicKey, id.mlDsa87.publicKey);
    // Only this algorithm can be added.
    assert.notEqual(s.run(['identity', 'add-key', 'ml-dsa-65']).status, 0);
    assert.notEqual(s.run(['identity', 'add-key']).status, 0);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-152: after add-key every record carries three valid signatures and verification reports it', async () => {
  const s = tripleSandbox(3);
  try {
    const id = s.identity();
    const entries = s.read();
    assert.equal(entries.length, 3);
    const ref = statementHash(id.mlDsa87.statement);
    for (const e of entries) {
      assert.equal(e.sigAlg, TRIPLE);
      assert.equal(e.did, id.did);
      assert.equal(e.hash, recordHash(e), 'the declared algorithms and the statement reference are inside the hashed record');
      assert.equal(await CryptoUtils.verifyEd25519(e.hash, unb64(e.sig), unb64(e.signer)), true);
      assert.equal(CryptoUtils.verifyMlDsa65(e.hash, unb64(e.pqSig), unb64(e.pqSigner)), true);
      assert.equal(unb64(e.pq87Sig).length, 4627);
      assert.equal(CryptoUtils.verifyMlDsa87(e.hash, unb64(e.pq87Sig), unb64(id.mlDsa87.publicKey)), true);
      assert.equal(e.pq87Stmt, ref);
    }
    const verify = s.json(['audit', 'verify']);
    assert.deepEqual(verify.problems, []);
    assert.equal(verify.signed, 3);
    assert.equal(verify.pqSigned, 3);
    assert.equal(verify.pq87Signed, 3);
    assert.equal(verify.mlDsa87, 'all');
    assert.deepEqual(verify.pq87Fingerprints, [fingerprint(id.mlDsa87.publicKey)]);
    assert.ok(s.run(['audit', 'verify']).stdout.includes('ML-DSA-87: all records'));
    // The existing flags keep working, and the new ones accept this trail.
    assert.equal(s.json(['audit', 'verify', '--require-pq']).ok, true);
    assert.equal(s.json(['audit', 'verify', '--expect-did', id.did]).ok, true);
    assert.equal(s.json(['audit', 'verify', '--require-ml-dsa-87']).ok, true);
    assert.equal(s.json(['audit', 'verify', '--expect-ml-dsa-87', fingerprint(id.mlDsa87.publicKey)]).ok, true);
    assert.equal(s.json(['audit', 'verify', '--expect-did', (await otherIdentity()).did]).ok, false);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-153: the key statement is stored in full once and referred to by hash; a reference with no statement before it fails', async () => {
  const s = tripleSandbox(3);
  try {
    const id = s.identity();
    const entries = s.read();
    assert.deepEqual(entries[0].keyStatement, id.mlDsa87.statement, 'the first three-signature record carries the statement');
    assert.equal(entries[1].keyStatement, undefined);
    assert.equal(entries[2].keyStatement, undefined);
    const sizes = s.lines().map((l) => Buffer.byteLength(l));
    assert.ok(sizes[1] < 15_000 && sizes[2] < 15_000, `a record that refers to the statement stays under 15 KB (${sizes})`);
    assert.ok(sizes[0] - sizes[1] > 7_000, 'the statement is several kilobytes, which is why it is not repeated');
    // Take the only full copy away (and re-sign, as the key holder could): the references no longer resolve.
    delete entries[0].keyStatement;
    await resign(entries[0], id);
    entries[1].prev = entries[0].hash; await resign(entries[1], id);
    entries[2].prev = entries[1].hash; await resign(entries[2], id);
    s.write(entries);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 1, 'key statement'));
    assert.ok(hasProblem(verify, 3, 'key statement'));
    assert.equal(verify.pq87Signed, 0);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-154: the first three-signature record after any other record carries the statement again, so the trail stays verifiable on its own', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2); // two-signature records
    s.run(['identity', 'add-key', 'ml-dsa-87']);
    s.decide(2);
    let entries = s.read();
    assert.deepEqual(entries.map((e) => e.sigAlg), [HYBRID, HYBRID, TRIPLE, TRIPLE]);
    assert.deepEqual(entries.map((e) => e.keyStatement !== undefined), [false, false, true, false]);
    // Upgrading is allowed: the mixed trail verifies and is reported as partly ML-DSA-87.
    const mixed = s.json(['audit', 'verify']);
    assert.deepEqual(mixed.problems, []);
    assert.equal(mixed.pqSigned, 4);
    assert.equal(mixed.pq87Signed, 2);
    assert.equal(mixed.mlDsa87, 'partial');
    // A write cut short leaves a torn line; the next record cannot rely on what it held.
    const raw = readFileSync(join(s.home, 'audit.jsonl'), 'utf8');
    writeFileSync(join(s.home, 'audit.jsonl'), raw.split('\n').slice(0, 2).join('\n') + '\n{"v":1,"sigAlg":"Ed25519+ML-DSA-65+ML-DSA-87","pq87St');
    s.decide(1);
    entries = s.lines().slice(-1).map((l) => JSON.parse(l));
    assert.ok(entries[0].keyStatement, 'the record after a torn line carries the statement');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-155: a wrong or missing ML-DSA-87 signature fails while the Ed25519 and ML-DSA-65 signatures are valid', async () => {
  const s = tripleSandbox(2);
  try {
    const id = s.identity();
    const original = s.read();
    // Wrong: a real ML-DSA-87 signature over the right hash, under a key that is not the stated one.
    let entries = structuredClone(original);
    entries[1].pq87Sig = b64(CryptoUtils.signMlDsa87(entries[1].hash, unb64(newKey87().secretKey)));
    s.write(entries);
    let verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 2, 'invalid ML-DSA-87 signature'));
    assert.equal(verify.problems.length, 1, 'nothing else is wrong with the record');
    assert.equal(await CryptoUtils.verifyEd25519(entries[1].hash, unb64(entries[1].sig), unb64(entries[1].signer)), true);
    assert.equal(CryptoUtils.verifyMlDsa65(entries[1].hash, unb64(entries[1].pqSig), unb64(entries[1].pqSigner)), true);
    assert.equal(verify.pq87Signed, 1);
    // Wrong: the right key's signature over a different record.
    entries = structuredClone(original);
    entries[1].pq87Sig = original[0].pq87Sig;
    s.write(entries);
    assert.ok(hasProblem(s.json(['audit', 'verify']), 2, 'invalid ML-DSA-87 signature'));
    // Missing: the record's sigAlg names ML-DSA-87 but the third signature is gone.
    entries = structuredClone(original);
    delete entries[1].pq87Sig;
    s.write(entries);
    verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 2, 'ML-DSA-87', 'missing'));
    assert.equal(verify.problems.length, 1);
    // Missing: the reference to the key statement is gone (re-signed by the key holder, so only that is wrong).
    entries = structuredClone(original);
    delete entries[1].pq87Stmt;
    await resign(entries[1], id);
    s.write(entries);
    assert.ok(hasProblem(s.json(['audit', 'verify']), 2, 'ML-DSA-87', 'missing'));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-156: a substituted ML-DSA-87 key with a self-made statement not signed by the DID\'s keys fails', async () => {
  const s = tripleSandbox(1);
  try {
    const id = s.identity();
    const forger = await otherIdentity('forger');
    const key = newKey87();
    const entries = s.read();
    // The forger vouches for its own key with its own Ed25519 and ML-DSA-65 keys, claiming the victim's DID.
    // Everything else about the record is made valid, so only the statement's signatures are wrong.
    const statement = await makeStatement({ did: id.did, publicKey: key.publicKey, edSecret: forger.ed25519.secretKey, pqSecret: forger.mlDsa65.secretKey });
    entries[0].keyStatement = statement;
    entries[0].pq87Stmt = statementHash(statement);
    await resign(entries[0], id, key.secretKey);
    assert.equal(CryptoUtils.verifyMlDsa87(entries[0].hash, unb64(entries[0].pq87Sig), unb64(key.publicKey)), true, 'the substitute signature itself is valid');
    s.write(entries);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 1, 'key statement'));
    assert.equal(verify.pq87Signed, 0);
    assert.deepEqual(verify.pq87Fingerprints, []);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-157: a statement signed by only one of the two DID keys fails', async () => {
  const s = tripleSandbox(1);
  try {
    const id = s.identity();
    const forger = await otherIdentity('forger');
    const original = s.read();
    const good = { did: id.did, edSecret: id.ed25519.secretKey, pqSecret: id.mlDsa65.secretKey };
    const cases = [
      ['Ed25519 only, ML-DSA-65 signature by another key', { ...good, pqSecret: forger.mlDsa65.secretKey }, 'ML-DSA-65'],
      ['Ed25519 only, ML-DSA-65 signature absent', { ...good, pqSecret: null }, 'ML-DSA-65'],
      ['ML-DSA-65 only, Ed25519 signature by another key', { ...good, edSecret: forger.ed25519.secretKey }, 'Ed25519'],
      ['ML-DSA-65 only, Ed25519 signature absent', { ...good, edSecret: null }, 'Ed25519'],
    ];
    for (const [name, signers, missing] of cases) {
      const key = newKey87();
      const entries = structuredClone(original);
      const statement = await makeStatement({ ...signers, publicKey: key.publicKey });
      entries[0].keyStatement = statement;
      entries[0].pq87Stmt = statementHash(statement);
      await resign(entries[0], id, key.secretKey);
      s.write(entries);
      const verify = s.json(['audit', 'verify']);
      assert.equal(verify.ok, false, name);
      assert.ok(hasProblem(verify, 1, 'key statement', missing), `${name}: ${verify.problems}`);
      assert.equal(verify.pq87Signed, 0, name);
    }
    // Control: the same construction with both DID keys signing is accepted, so the cases above fail for the reason claimed.
    const key = newKey87();
    const entries = structuredClone(original);
    const statement = await makeStatement({ ...good, publicKey: key.publicKey });
    entries[0].keyStatement = statement;
    entries[0].pq87Stmt = statementHash(statement);
    await resign(entries[0], id, key.secretKey);
    s.write(entries);
    assert.deepEqual(s.json(['audit', 'verify']).problems, []);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-158: a statement must be for the record\'s own identity, name ML-DSA-87, match its reference, and have nothing added', async () => {
  const s = tripleSandbox(1);
  try {
    const id = s.identity();
    const original = s.read();
    const good = { did: id.did, edSecret: id.ed25519.secretKey, pqSecret: id.mlDsa65.secretKey };
    const install = async (statement, key, ref = statementHash(statement)) => {
      const entries = structuredClone(original);
      entries[0].keyStatement = statement;
      entries[0].pq87Stmt = ref;
      await resign(entries[0], id, key.secretKey);
      s.write(entries);
      return s.json(['audit', 'verify']);
    };
    // Another identity's statement, validly signed by that identity's own keys, does not vouch for this DID's records.
    const other = await otherIdentity();
    let key = newKey87();
    let verify = await install(await makeStatement({ did: other.did, publicKey: key.publicKey, edSecret: other.ed25519.secretKey, pqSecret: other.mlDsa65.secretKey }), key);
    assert.ok(hasProblem(verify, 1, 'key statement'), String(verify.problems));
    // A statement this identity's own keys signed, but naming another identity.
    key = newKey87();
    verify = await install(await makeStatement({ ...good, did: other.did, publicKey: key.publicKey }), key);
    assert.ok(hasProblem(verify, 1, 'key statement', 'another identity'), String(verify.problems));
    // Another identity's valid statement, earlier in the same trail, cannot be borrowed by reference.
    const otherKey = newKey87();
    const otherStatement = await makeStatement({ did: other.did, publicKey: otherKey.publicKey, edSecret: other.ed25519.secretKey, pqSecret: other.mlDsa65.secretKey });
    const theirs = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: TRIPLE, pq87Stmt: statementHash(otherStatement), keyStatement: otherStatement, prev: 'genesis' }, other, otherKey.secretKey);
    const borrowed = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: TRIPLE, pq87Stmt: statementHash(otherStatement), prev: theirs.hash }, id, otherKey.secretKey);
    s.write([theirs, borrowed]);
    verify = s.json(['audit', 'verify']);
    assert.ok(hasProblem(verify, 2, 'key statement', 'another identity'), String(verify.problems));
    assert.equal(verify.problems.length, 1, 'the other identity\'s own record is fine');
    assert.equal(verify.pq87Signed, 1);
    // A statement both DID keys signed, but for another algorithm name.
    key = newKey87();
    verify = await install(await makeStatement({ ...good, publicKey: key.publicKey, alg: 'ML-DSA-65' }), key);
    assert.ok(hasProblem(verify, 1, 'key statement'), String(verify.problems));
    // The embedded statement is not the one the hashed record refers to.
    key = newKey87();
    verify = await install(await makeStatement({ ...good, publicKey: key.publicKey }), key, statementHash(id.mlDsa87.statement));
    assert.ok(hasProblem(verify, 1, 'key statement'), String(verify.problems));
    // An extra field: the statement has a fixed shape.
    key = newKey87();
    verify = await install({ ...(await makeStatement({ ...good, publicKey: key.publicKey })), note: 'x' }, key);
    assert.ok(hasProblem(verify, 1, 'key statement'), String(verify.problems));
    // The signed text is tied to its purpose: a DID-key signature over the bare statement hash (the form record signatures take) is not accepted.
    key = newKey87();
    const body = { type: 'atp-key-statement', v: 1, did: id.did, alg: 'ML-DSA-87', publicKey: key.publicKey, created: new Date().toISOString() };
    const bare = sha256hex(canonical(body));
    verify = await install({ ...body, sig: b64(await CryptoUtils.signEd25519(bare, unb64(id.ed25519.secretKey))), pqSig: b64(CryptoUtils.signMlDsa65(bare, unb64(id.mlDsa65.secretKey))) }, key);
    assert.ok(hasProblem(verify, 1, 'key statement'), String(verify.problems));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-159: ML-DSA-65 material is never accepted as ML-DSA-87, or the reverse', async () => {
  const s = tripleSandbox(1);
  try {
    const id = s.identity();
    const original = s.read();
    // An ML-DSA-65 signature (by the DID's own key, over the right hash) in the ML-DSA-87 slot.
    let entries = structuredClone(original);
    entries[0].pq87Sig = entries[0].pqSig;
    s.write(entries);
    let verify = s.json(['audit', 'verify']);
    assert.ok(hasProblem(verify, 1, 'invalid ML-DSA-87 signature'), String(verify.problems));
    // The DID's ML-DSA-65 key presented as an ML-DSA-87 key, in a statement both DID keys really signed.
    entries = structuredClone(original);
    const statement = await makeStatement({ did: id.did, publicKey: id.mlDsa65.publicKey, edSecret: id.ed25519.secretKey, pqSecret: id.mlDsa65.secretKey });
    entries[0].keyStatement = statement;
    entries[0].pq87Stmt = statementHash(statement);
    await resign(entries[0], id, null);
    entries[0].pq87Sig = entries[0].pqSig; // a valid ML-DSA-65 signature under that very key
    s.write(entries);
    verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 1, 'key statement', 'ML-DSA-87 public key'), String(verify.problems));
    assert.equal(verify.pq87Signed, 0);
    // The reverse: ML-DSA-87 material in the ML-DSA-65 slot.
    entries = structuredClone(original);
    entries[0].pqSigner = id.mlDsa87.publicKey;
    entries[0].pqSig = entries[0].pq87Sig;
    s.write(entries);
    verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 1, 'ML-DSA-65'), String(verify.problems));
    assert.equal(verify.pqSigned, 0);
    assert.equal(verify.pq87Signed, 0);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-160: once an identity has three-signature records, a later record of its with two is a downgrade', async () => {
  const s = tripleSandbox(2);
  try {
    const id = s.identity();
    const entries = s.read();
    // A perfectly valid two-signature record from the same identity, correctly chained.
    const two = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: HYBRID, prev: entries[1].hash, seq: 3 }, id, null);
    s.write([...entries, two]);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 3, 'downgrade', 'ML-DSA-87'), String(verify.problems));
    assert.equal(verify.problems.length, 1);
    assert.equal(verify.pq87Signed, 2);
    // Another identity that never had an ML-DSA-87 key may still append two-signature records;
    // only --require-ml-dsa-87, --expect-ml-dsa-87 or --expect-did tell that apart.
    const other = await otherIdentity();
    const foreign = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: HYBRID, prev: entries[1].hash, seq: 3 }, other, null);
    s.write([...entries, foreign]);
    assert.equal(s.json(['audit', 'verify']).ok, true);
    assert.equal(s.json(['audit', 'verify', '--require-ml-dsa-87']).ok, false);
    assert.equal(s.json(['audit', 'verify', '--expect-did', id.did]).ok, false);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-161: a second ML-DSA-87 key for an identity that already signed with one is rejected, even with a statement both DID keys signed', async () => {
  const s = tripleSandbox(2);
  try {
    const id = s.identity();
    const entries = s.read();
    const key = newKey87();
    const statement = await makeStatement({ did: id.did, publicKey: key.publicKey, edSecret: id.ed25519.secretKey, pqSecret: id.mlDsa65.secretKey });
    const third = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: TRIPLE, pq87Stmt: statementHash(statement), keyStatement: statement, prev: entries[1].hash, seq: 3 }, id, key.secretKey);
    s.write([...entries, third]);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 3, 'second ML-DSA-87 key'), String(verify.problems));
    assert.equal(verify.problems.length, 1);
    assert.equal(verify.pq87Signed, 2);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-162: ML-DSA-87 material on a record that does not declare it is rejected', async () => {
  const s = tripleSandbox(0);
  try {
    const id = s.identity();
    // A two-signature record (declared as such, inside the hash) with a valid third signature attached.
    const entry = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: HYBRID, prev: 'genesis' }, id, id.mlDsa87.secretKey);
    s.write([entry]);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false);
    assert.ok(hasProblem(verify, 1, 'ML-DSA-87', 'does not declare'), String(verify.problems));
    assert.equal(verify.pq87Signed, 0);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-163: --require-ml-dsa-87 fails unless every record carries a valid ML-DSA-87 signature', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(2);
    // A two-signature trail: fine without the flag, also with --require-pq, not with --require-ml-dsa-87.
    assert.equal(s.json(['audit', 'verify']).ok, true);
    assert.equal(s.json(['audit', 'verify', '--require-pq']).ok, true);
    let strict = s.json(['audit', 'verify', '--require-ml-dsa-87']);
    assert.equal(strict.ok, false);
    assert.ok(hasProblem(strict, 1, 'no ML-DSA-87 signature') && hasProblem(strict, 2, 'no ML-DSA-87 signature'));
    assert.equal(s.run(['audit', 'verify', '--require-ml-dsa-87']).status, 1);
    // A trail that became three-signature part-way: still fails, for the earlier records only.
    s.run(['identity', 'add-key', 'ml-dsa-87']);
    s.decide(1);
    strict = s.json(['audit', 'verify', '--require-ml-dsa-87']);
    assert.equal(strict.ok, false);
    assert.equal(strict.problems.length, 2);
    assert.ok(!strict.problems.some((p) => p.includes('line 3:')));
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-164: --expect-ml-dsa-87 fails unless every record is signed by the ML-DSA-87 key with that fingerprint', async () => {
  const s = tripleSandbox(2);
  try {
    const id = s.identity();
    const mine = fingerprint(id.mlDsa87.publicKey);
    assert.equal(s.json(['audit', 'verify', '--expect-ml-dsa-87', mine]).ok, true);
    const wrong = s.json(['audit', 'verify', '--expect-ml-dsa-87', fingerprint(newKey87().publicKey)]);
    assert.equal(wrong.ok, false);
    assert.ok(hasProblem(wrong, 1, 'expected') && hasProblem(wrong, 2, 'expected'), String(wrong.problems));
    assert.equal(s.run(['audit', 'verify', '--expect-ml-dsa-87', fingerprint(newKey87().publicKey)]).status, 1);
    // What an attacker who can forge Ed25519 and ML-DSA-65 signatures for this DID can do: rewrite the
    // whole trail under an ML-DSA-87 key of their own, with a statement those two keys "sign". Without
    // the pin that verifies; with the pin it does not. (The test stands in for the forgery with the real keys.)
    const key = newKey87();
    const statement = await makeStatement({ did: id.did, publicKey: key.publicKey, edSecret: id.ed25519.secretKey, pqSecret: id.mlDsa65.secretKey });
    const forged = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Bash', sigAlg: TRIPLE, pq87Stmt: statementHash(statement), keyStatement: statement, prev: 'genesis' }, id, key.secretKey);
    s.write([forged]);
    assert.equal(s.json(['audit', 'verify']).ok, true, 'unpinned, the rewritten trail is accepted: the chain is no stronger than ML-DSA-65');
    assert.equal(s.json(['audit', 'verify', '--require-ml-dsa-87', '--expect-did', id.did]).ok, true);
    const pinned = s.json(['audit', 'verify', '--expect-ml-dsa-87', mine]);
    assert.equal(pinned.ok, false);
    assert.ok(hasProblem(pinned, 1, 'expected'));
    // A two-signature record cannot satisfy the pin, and neither can an unsigned one.
    const two = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: HYBRID, prev: 'genesis' }, await otherIdentity(), null);
    s.write([two]);
    assert.equal(s.json(['audit', 'verify']).ok, true);
    assert.equal(s.json(['audit', 'verify', '--expect-ml-dsa-87', mine]).ok, false);
    // The value must look like a fingerprint; a typo is an error, not a pass or a silent mismatch.
    const typo = s.run(['audit', 'verify', '--expect-ml-dsa-87', 'not-a-fingerprint']);
    assert.notEqual(typo.status, 0);
    assert.ok((typo.stdout + typo.stderr).includes('fingerprint'));
    assert.notEqual(s.run(['audit', 'verify', '--expect-ml-dsa-87']).status, 0);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-165: classical-only and two-signature trails written before this change still verify without the new flags', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const id = s.identity();
    // Classical-only, as CLI 0.2.1 and earlier wrote them.
    const classical = async (prev) => {
      const body = { v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', prev };
      const hash = sha256hex(canonical(body));
      return { ...body, hash, did: id.did, signer: id.ed25519.publicKey, sig: b64(await CryptoUtils.signEd25519(hash, unb64(id.ed25519.secretKey))) };
    };
    const first = await classical('genesis');
    s.write([first, await classical(first.hash)]);
    let verify = s.json(['audit', 'verify']);
    assert.deepEqual(verify.problems, []);
    assert.equal(verify.signed, 2);
    assert.equal(verify.pq87Signed, 0);
    assert.equal(verify.mlDsa87, 'none');
    // Two-signature records after them, then three-signature records after add-key: one trail, three generations.
    s.decide(2);
    verify = s.json(['audit', 'verify']);
    assert.deepEqual(verify.problems, []);
    assert.equal(verify.pqSigned, 2);
    assert.equal(verify.postQuantum, 'partial');
    s.run(['identity', 'add-key', 'ml-dsa-87']);
    s.decide(2);
    verify = s.json(['audit', 'verify']);
    assert.deepEqual(verify.problems, []);
    assert.equal(verify.entries, 6);
    assert.equal(verify.signed, 6);
    assert.equal(verify.pqSigned, 4);
    assert.equal(verify.pq87Signed, 2);
    assert.equal(verify.mlDsa87, 'partial');
    // Expecting a DID that names an ML-DSA-65 key expects that signature on every record (as --require-pq does),
    // so the two classical-only records from before hybrid signing are reported, and nothing else is.
    const expected = s.json(['audit', 'verify', '--expect-did', id.did]);
    assert.equal(expected.ok, false);
    assert.deepEqual(expected.problems, ['line 1: no ML-DSA-65 signature', 'line 2: no ML-DSA-65 signature']);
    assert.equal(s.json(['audit', 'verify', '--require-pq']).ok, false);
    assert.equal(s.json(['audit', 'verify', '--require-ml-dsa-87']).ok, false);
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-166: an identity without an ML-DSA-65 key cannot add an ML-DSA-87 key', () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    const id = s.identity();
    delete id.mlDsa65; // as created before the hybrid key pair existed
    writeFileSync(s.identityFile, JSON.stringify(id), { mode: 0o600 });
    const added = s.run(['identity', 'add-key', 'ml-dsa-87']);
    assert.notEqual(added.status, 0);
    assert.equal(s.identity().mlDsa87, undefined);
    assert.notEqual(sandbox().run(['identity', 'add-key', 'ml-dsa-87']).status, 0, 'no identity at all');
  } finally { s.cleanup(); }
});

test('E2C-SHIELD-167: the administrator\'s declaration may pin the audit key; the reader validates and exposes it and the installer does not invent it', () => {
  const root = mkdtempSync(join(tmpdir(), 'atp-pq87-decl-'));
  try {
    const file = join(root, 'service.json');
    const trustedUid = process.getuid();
    const users = { 1001: { name: 'alice', socket: '/run/atp/u1001/atpd.sock' } };
    const fp = fingerprint(newKey87().publicKey);
    const put = (value) => writeFileSync(file, JSON.stringify(value), { mode: 0o644 });
    // Absent: nothing changes.
    put({ version: 1, users });
    assert.equal(readServiceDeclaration({ file, trustedUid }).auditKey, null);
    assert.deepEqual(readServiceConfig({ file, trustedUid, uid: 1001 }), { socket: '/run/atp/u1001/atpd.sock', file }, 'what the hook reads is unchanged');
    // Present and well formed: exposed by the declaration reader; the hook still gets its socket.
    put({ version: 1, users, auditKey: { alg: 'ML-DSA-87', fingerprint: fp } });
    assert.deepEqual(readServiceDeclaration({ file, trustedUid }).auditKey, { alg: 'ML-DSA-87', fingerprint: fp });
    assert.equal(readServiceConfig({ file, trustedUid, uid: 1001 }).socket, '/run/atp/u1001/atpd.sock');
    // Present and malformed: the declaration is refused, never read as "no pin".
    for (const bad of [{ alg: 'ML-DSA-65', fingerprint: fp }, { alg: 'ML-DSA-87' }, { alg: 'ML-DSA-87', fingerprint: fp.slice(1) }, { alg: 'ML-DSA-87', fingerprint: `${fp.slice(0, 42)}=` }, { alg: 'ML-DSA-87', fingerprint: fp, extra: 1 }, 'ML-DSA-87', [], null]) {
      put({ version: 1, users, auditKey: bad });
      assert.throws(() => readServiceDeclaration({ file, trustedUid }), /auditKey/, JSON.stringify(bad));
      assert.throws(() => readServiceConfig({ file, trustedUid, uid: 1001 }), /auditKey/, JSON.stringify(bad));
    }
    // The installer writes no auditKey of its own; it only carries over one an administrator put there.
    const layout = serviceLayout('linux');
    const accounts = [{ name: 'alice', uid: 1001, gid: 1001 }];
    assert.equal(JSON.parse(declarationText({ accounts, layout })).auditKey, undefined);
    assert.deepEqual(JSON.parse(declarationText({ accounts, layout, auditKey: { alg: 'ML-DSA-87', fingerprint: fp } })).auditKey, { alg: 'ML-DSA-87', fingerprint: fp });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('E2C-SHIELD-168: the downgrade and second-key rules follow the identity\'s keys, not the spelling of its DID (attack A03)', async () => {
  const s = tripleSandbox(2);
  try {
    const id = s.identity();
    const entries = s.read();
    // Same keys, DID re-spelled in its name part: the fingerprints at the end still match, so the record's keys still "belong" to it.
    const parts = id.did.split(':');
    parts[parts.length - 3] = `${parts[parts.length - 3]}x`;
    const respelled = { ...id, did: parts.join(':') };
    assert.notEqual(respelled.did, id.did);
    const two = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: HYBRID, prev: entries[1].hash }, respelled, null);
    s.write([...entries, two]);
    const verify = s.json(['audit', 'verify']);
    assert.equal(verify.ok, false, 'a two-signature record from the same keys is still a downgrade');
    assert.ok(hasProblem(verify, 3, 'downgrade'), String(verify.problems));
    // The second-key rule too: a new ML-DSA-87 key, vouched for by the same two keys under the re-spelled DID.
    const key = newKey87();
    const statement = await makeStatement({ did: respelled.did, publicKey: key.publicKey, edSecret: id.ed25519.secretKey, pqSecret: id.mlDsa65.secretKey });
    const third = await resign({ v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', sigAlg: TRIPLE, pq87Stmt: statementHash(statement), keyStatement: statement, prev: entries[1].hash }, respelled, key.secretKey);
    s.write([...entries, third]);
    const second = s.json(['audit', 'verify']);
    assert.equal(second.ok, false, 'a second ML-DSA-87 key from the same signer keys is still refused');
    assert.ok(hasProblem(second, 3, 'second ML-DSA-87 key'), String(second.problems));
  } finally { s.cleanup(); }
});
