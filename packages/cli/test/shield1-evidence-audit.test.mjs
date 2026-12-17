// Proposed killing tests for mutation survivors (batch 2: installer, audit, identity, guard).
// Validated in a private copy under /tmp; NOT added to the worktree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { CryptoUtils, DidAtp } from 'atp-sdk';
import { recordDecision, verifyAudit } from '../src/audit.mjs';
import { decideClaude, managedSettingsFile } from '../src/guard-claude.mjs';
import { createIdentity } from '../src/identity.mjs';
import { composeSettings } from '../src/settings.mjs';
import { groupCompanions, planInstall, unitText } from '../src/service/install.mjs';
import { serviceLayout } from '../src/service/layout.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'atp-kill-')));
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64 = (text) => new Uint8Array(Buffer.from(text, 'base64url'));

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return Promise.resolve().then(fn).finally(restore);
}

/** A private ATP home with an identity; `fn` gets helpers to read and rewrite the trail. */
async function home(fn) {
  const root = tmp();
  const dir = join(root, 'atp');
  const file = join(dir, 'audit.jsonl');
  try {
    await withEnv({ ATP_HOME: dir }, async () => {
      await createIdentity({});
      const identity = () => JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'));
      const read = () => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const write = (entries) => writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
      await fn({ root, dir, file, identity, read, write });
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// Independent of the code under test, like the helpers in shield-pq.test.mjs.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const bodyHash = (body) => createHash('sha256').update(canonical(body)).digest('hex');
const good = (id) => ({ kind: 'decision', decision: 'allow', tool: 'Read', toolUseId: id });

// ---- I05, I06, I10/I11/I14: the installer (P4, A2, P3) ----------------------------------------

test('KILL-I05: the installer plan refuses a Node binary a non-administrator can change', () => {
  const dir = tmp();
  try {
    const node = join(dir, 'node');
    writeFileSync(node, '');
    chmodSync(node, 0o757);                               // world-writable: refused whoever owns it
    const plan = planInstall({ node, uid: 0, users: ['root'], profile: 'safe-default' });
    assert.ok(plan.problems.some((p) => /can be changed by a non-administrator/.test(p) && p.includes(node)), plan.problems.join('\n'));
    const missing = planInstall({ node: join(dir, 'absent'), uid: 0, users: ['root'], profile: 'safe-default' });
    assert.ok(missing.problems.some((p) => /cannot inspect Node/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('KILL-I06: an account whose primary group has other members is refused', (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  // Needs a real account that shares its primary group; there is no way to inject accounts into planInstall.
  const byGid = new Map();
  for (const line of spawnSync('getent', ['passwd'], { encoding: 'utf8' }).stdout.split('\n')) {
    const [login, , uid, gid] = line.split(':');
    if (login && Number(uid) !== 0 && login !== 'atpd') byGid.set(gid, [...(byGid.get(gid) ?? []), login]);
  }
  const shared = [...byGid.values()].find((logins) => logins.length > 1);
  if (!shared) return t.skip('no two accounts on this machine share a primary group; planInstall needs an injectable account lookup to test this everywhere');
  assert.ok(groupCompanions({ name: 'nobody-by-this-name', gid: 0 }).includes('root'), 'the lookup itself sees same-gid accounts');
  const plan = planInstall({ uid: 0, users: [shared[0]], profile: 'safe-default' });
  assert.ok(plan.problems.some((p) => p.includes('primary group is shared with') && p.includes(shared[1])), plan.problems.join('\n'));
  assert.deepEqual(plan.accounts, [], 'and the account is not enrolled');
});

test('KILL-I10/I11/I14: the unit file is exactly the reviewed text, line for line', () => {
  assert.equal(unitText({ node: '/usr/bin/node', layout: serviceLayout('linux') }), [
    '[Unit]',
    'Description=ATP service (policy decisions, signing and audit for guarded agents)',
    'After=systemd-tmpfiles-setup.service',
    '',
    '[Service]',
    'Type=simple',
    'User=atpd',
    'Group=atpd',
    'Environment=ATP_HOME=/var/lib/atp',
    'ExecStart=/usr/bin/node /opt/atp/cli/bin/atp.mjs service run',
    'Restart=always',
    'RestartSec=1',
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectKernelTunables=yes',
    'ProtectControlGroups=yes',
    'RestrictSUIDSGID=yes',
    'ReadWritePaths=/var/lib/atp /run/atp',
    'UMask=0077',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n'));
});

// ---- A12, A13, A14: what one caller can make a record hold (F03, P3) -------------------------

test('KILL-A12/A13/A14: lists, objects and nesting in a record are capped, not only strings', async () => {
  await home(async () => {
    const wide = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, i]));
    const long = Array.from({ length: 1000 }, (_, i) => i);
    let deep = 'bottom'; for (let i = 0; i < 12; i += 1) deep = { d: deep };
    const entry = await recordDecision({ kind: 'decision', decision: 'deny', tool: long, event: wide, reason: deep });
    assert.equal(entry.tool.length, 64, 'arrays are cut to 64 items');
    assert.equal(Object.keys(entry.event).length, 64, 'objects are cut to 64 keys');
    let depth = 0; let at = entry.reason; while (at && typeof at === 'object') { at = at.d; depth += 1; }
    assert.equal(at, '[truncated: too deep]');
    assert.ok(depth <= 8, `nesting stops (stopped at ${depth})`);
    assert.deepEqual((await verifyAudit()).problems, []);
  });
});

// ---- A17: the Ed25519 half of "verification needs both" (Q2) ---------------------------------

test('KILL-A17: a record whose Ed25519 signature is wrong fails even though its ML-DSA-65 signature is valid', async () => {
  await home(async ({ read, write }) => {
    await recordDecision(good('a')); await recordDecision(good('b'));
    const entries = read();
    const other = await DidAtp.generate('localhost', ['other']);
    // A real Ed25519 signature over the right hash, by a key that is not the record's signer.
    entries[1].sig = b64(await CryptoUtils.signEd25519(entries[1].hash, other.keyPair.ed25519.secretKey));
    write(entries);
    assert.equal(CryptoUtils.verifyMlDsa65(entries[1].hash, unb64(entries[1].pqSig), unb64(entries[1].pqSigner)), true, 'the ML-DSA-65 half is untouched');
    const verify = await verifyAudit();
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.startsWith('line 2:') && p.includes('invalid signature')), String(verify.problems));
    assert.equal(verify.signed, 1);
    assert.equal(verify.pqSigned, 1, 'a record with a bad Ed25519 signature is not counted as post-quantum signed either');
  });
});

// ---- A28: a signature the hashed record does not declare (Q1) --------------------------------

test('KILL-A28: an ML-DSA-65 signature on a record that does not declare it is rejected', async () => {
  await home(async ({ identity, write }) => {
    const id = identity();
    const body = { v: 1, ts: new Date().toISOString(), kind: 'decision', decision: 'allow', tool: 'Read', prev: 'genesis' };   // no sigAlg
    const hash = bodyHash(body);
    const entry = { ...body, hash, did: id.did, signer: id.ed25519.publicKey, sig: b64(await CryptoUtils.signEd25519(hash, unb64(id.ed25519.secretKey))),
      pqSigner: id.mlDsa65.publicKey, pqSig: b64(CryptoUtils.signMlDsa65(hash, unb64(id.mlDsa65.secretKey))) };
    write([entry]);
    const verify = await verifyAudit();
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.startsWith('line 1:') && p.includes('does not declare')), String(verify.problems));
    assert.equal(verify.pqSigned, 0);
  });
});

// ---- A42: the end of the trail (A3, "detected by verification") ------------------------------

test('KILL-A42: a torn or unterminated last line is read and reported, not dropped', async () => {
  await home(async ({ file, read }) => {
    await recordDecision(good('a')); await recordDecision(good('b'));
    const entries = read();
    appendFileSync(file, '{"v":1,"ts":"2026-12-13T00:00:00.000Z","kind":"decis');     // a write cut short, nothing after it
    let verify = await verifyAudit();
    assert.equal(verify.entries, 3);
    assert.deepEqual(verify.problems, ['line 3: not valid JSON']);
    // A whole last record that merely lacks its newline is still checked: edit it and the edit is found.
    writeFileSync(file, `${JSON.stringify(entries[0])}\n${JSON.stringify({ ...entries[1], decision: 'deny' })}`);
    verify = await verifyAudit();
    assert.equal(verify.entries, 2);
    assert.ok(verify.problems.some((p) => p.startsWith('line 2:') && p.includes('does not match its hash')), String(verify.problems));
  });
});
