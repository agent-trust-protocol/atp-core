// Proposed killing tests for mutation survivors (batch 2, second part: trail file, identity, key statement, guard).
// Validated in a private copy under /tmp; NOT added to the worktree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CryptoUtils, DidAtp } from 'atp-sdk';
import { recordDecision } from '../src/audit.mjs';
import { decideClaude } from '../src/guard-claude.mjs';
import { createIdentity, didNamesClassicalKey, didNamesKeys } from '../src/identity.mjs';
import { keyStatementProblem, verifyMlDsa87Signature } from '../src/key-statement.mjs';
import { composeSettings } from '../src/settings.mjs';

const BIN = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'atp-kill-')));
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64 = (text) => new Uint8Array(Buffer.from(text, 'base64url'));

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const sha256hex = (text) => createHash('sha256').update(text).digest('hex');

async function identity(name) {
  const { did, keyPair } = await DidAtp.generate('localhost', [name]);
  return { did, ed: { pub: b64(keyPair.ed25519.publicKey), sec: keyPair.ed25519.secretKey }, pq: { pub: b64(keyPair.mlDsa65.publicKey), sec: keyPair.mlDsa65.secretKey } };
}
/** A key statement with any body at all, correctly signed by both of `id`'s keys in the documented way. */
async function statement(id, overrides = {}) {
  const pair = CryptoUtils.generateMlDsa87KeyPair();
  const body = { type: 'atp-key-statement', v: 1, did: id.did, alg: 'ML-DSA-87', publicKey: b64(pair.publicKey), created: new Date().toISOString(), ...overrides };
  const input = `atp-key-statement:v1:${sha256hex(canonical(body))}`;
  return { ...body, sig: b64(await CryptoUtils.signEd25519(input, id.ed.sec)), pqSig: b64(CryptoUtils.signMlDsa65(input, id.pq.sec)) };
}

// ---- A48: who can read the trail (P1-adjacent, A3) --------------------------------------------

test('KILL-A48: the audit trail is created readable and writable by its owner only', async () => {
  const root = tmp();
  const old = process.umask(0o022);
  try {
    await withEnv({ ATP_HOME: join(root, 'atp') }, async () => {
      await recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read' });
      assert.equal(statSync(join(root, 'atp', 'audit.jsonl')).mode & 0o777, 0o600);
      assert.equal(statSync(join(root, 'atp')).mode & 0o777, 0o700);
    });
  } finally { process.umask(old); rmSync(root, { recursive: true, force: true }); }
});

// ---- ID01, ID03: tying keys to the DID (Q4) ---------------------------------------------------

test('KILL-ID01/ID03: didNamesKeys needs BOTH fingerprints to match, and an unusable key is "not named", never "cannot tell"', async () => {
  const mine = await identity('mine'); const other = await identity('other');
  assert.equal(didNamesKeys(mine.did, mine.ed.pub, mine.pq.pub), true);
  assert.equal(didNamesKeys(mine.did, other.ed.pub, mine.pq.pub), false, 'a substituted Ed25519 key');
  assert.equal(didNamesKeys(mine.did, mine.ed.pub, other.pq.pub), false, 'a substituted ML-DSA-65 key');
  assert.equal(didNamesClassicalKey(mine.did, mine.ed.pub), true);
  assert.equal(didNamesClassicalKey(mine.did, other.ed.pub), false);
  assert.equal(didNamesClassicalKey(mine.did, undefined), false, 'a missing key is not named by the DID');
  assert.equal(didNamesClassicalKey('did:atp:localhost:old-format', mine.ed.pub), null, 'documented: no e1_ fingerprint to compare');
});

// ---- K01, K03, K05, K09: every check on a key statement (the ML-DSA-87 link) ------------------

test('KILL-K01/K03/K05: a key statement of another type, version or identity, or with no usable creation time, is refused even when both DID keys signed it', async () => {
  const mine = await identity('mine'); const other = await identity('other');
  const keys = { did: mine.did, signer: mine.ed.pub, pqSigner: mine.pq.pub };
  assert.equal(await keyStatementProblem(await statement(mine), keys), null, 'control: the same construction, unchanged, is valid');
  assert.equal(await keyStatementProblem(await statement(mine, { type: 'atp-revocation' }), keys), 'not a version 1 key statement');
  assert.equal(await keyStatementProblem(await statement(mine, { v: 2 }), keys), 'not a version 1 key statement');
  assert.equal(await keyStatementProblem(await statement(mine, { did: other.did }), keys), 'made for another identity');
  assert.equal(await keyStatementProblem(await statement(mine, { created: 'soon' }), keys), 'has no creation time');
  assert.equal(await keyStatementProblem(await statement(mine, { created: 0 }), keys), 'has no creation time');
});

test('KILL-K09 (expected equivalent): ML-DSA-65 material is refused as ML-DSA-87 by length, before the verifier sees it', async () => {
  const mine = await identity('mine');
  const sig65 = b64(CryptoUtils.signMlDsa65('text', mine.pq.sec));
  assert.equal(verifyMlDsa87Signature('text', mine.pq.pub, sig65), false);
});

// ---- G09, G10, G12: protected paths (S1, P2 as policy) ----------------------------------------

test('KILL-G09/G10/G12: Grep above ATP home, the managed-settings directory and settings.local.json in a custom config dir are protected', async () => {
  const root = tmp();
  try {
    const atpHome = join(root, 'state', 'atp'); const claudeConfigDir = join(root, 'cfg'); const proj = join(root, 'proj');
    const managed = join(root, 'managed', 'managed-settings.json');
    for (const dir of [atpHome, claudeConfigDir, proj, dirname(managed)]) mkdirSync(dir, { recursive: true });
    await withEnv({ ATP_CLAUDE_MANAGED_SETTINGS: managed }, async () => {
      const settings = composeSettings({ file: 'trusted', value: { profile: 'dev-mode' } }, undefined);       // allows reads and writes
      const ctx = { home: root, atpHome, claudeConfigDir, protectedRoots: [], real: (p) => p };
      const decide = (tool_name, tool_input, cwd = proj) => decideClaude({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd }, settings, ctx);
      const denied = (result, reason) => { assert.equal(result.decision, 'deny'); assert.ok(result.reason.includes(reason), `${result.reason} should mention ${reason}`); };
      assert.equal(decide('Grep', { pattern: 'x', path: proj }).decision, 'allow', 'control');
      // G09: a recursive content search rooted above ATP home would read the signing key.
      denied(decide('Grep', { pattern: 'secretKey', path: join(root, 'state') }), 'protected_path_atp_home');
      denied(decide('Grep', { pattern: 'secretKey', path: root }), 'protected_path_atp_home');
      denied(decide('Grep', { pattern: 'secretKey' }, root), 'protected_path_atp_home');                      // no path: the search starts at cwd
      // G10: the administrator's Claude Code settings, and anything beside them.
      assert.equal(decide('Write', { file_path: join(proj, 'a.txt'), content: 'x' }).decision, 'allow', 'control');
      denied(decide('Write', { file_path: managed, content: '{}' }), 'protected_path_claude_settings');
      denied(decide('Edit', { file_path: join(dirname(managed), 'other.json'), old_string: 'a', new_string: 'b' }), 'protected_path_claude_settings');
      // G12: the user's config dir is not called ".claude" here, so only the exact-path rule protects these.
      denied(decide('Write', { file_path: join(claudeConfigDir, 'settings.json'), content: '{}' }), 'protected_path_claude_settings');
      denied(decide('Write', { file_path: join(claudeConfigDir, 'settings.local.json'), content: '{}' }), 'protected_path_claude_settings');
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
