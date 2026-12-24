// The end of the audit trail: numbered records and the signed end receipt (audit.head.json).
// What a receipt catches, and, stated as tests, what it does not catch without a copy kept elsewhere.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));

function sandbox({ identity = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'atp-head-'));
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
  const trail = join(home, 'audit.jsonl');
  const head = join(home, 'audit.head.json');
  const lines = () => readFileSync(trail, 'utf8').trim().split('\n');
  const keep = (n) => writeFileSync(trail, n ? `${lines().slice(0, n).join('\n')}\n` : '');
  const receipt = () => JSON.parse(readFileSync(head, 'utf8'));
  const verify = (...flags) => json(['audit', 'verify', ...flags]);
  if (identity) run(['identity', 'create']);
  return { root, home, env, run, json, decide, trail, head, lines, keep, receipt, verify, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const has = (result, ...words) => result.problems.some((p) => words.every((w) => p.includes(w)));

test('HEAD-01: records are numbered, and the signed receipt names the last one', () => {
  const s = sandbox();
  try {
    s.decide(3);
    assert.deepEqual(s.lines().map((l) => JSON.parse(l).seq), [1, 2, 3]);
    const last = JSON.parse(s.lines()[2]);
    const receipt = s.receipt();
    assert.equal(receipt.type, 'atp.audit-head.v1');
    assert.equal(receipt.count, 3);
    assert.equal(receipt.head, last.hash);
    assert.equal(receipt.signer, last.signer);
    assert.ok(receipt.sig && receipt.pqSig, 'signed with both of the identity\'s keys');
    const verify = s.verify();
    assert.equal(verify.ok, true, String(verify.problems));
    assert.deepEqual(verify.head, { status: 'matches', count: 3, signed: true, behind: 0 });
    assert.match(s.run(['audit', 'verify']).stdout, /end receipt: signed, matches record 3/);
    assert.match(s.run(['audit', 'head']).stdout, /record 3/);
    assert.equal(s.json(['audit', 'head']).count, 3);
  } finally { s.cleanup(); }
});

test('HEAD-02: records cut off the end are reported, with how many', () => {
  const s = sandbox();
  try {
    s.decide(4);
    s.keep(3);
    let verify = s.verify();
    assert.equal(verify.ok, false);
    assert.ok(has(verify, 'ends at record 3', '1 record is missing from the end'), String(verify.problems));
    assert.equal(verify.head.status, 'ahead');
    assert.equal(s.run(['audit', 'verify']).status, 1);
    s.keep(1);
    verify = s.verify();
    assert.ok(has(verify, '3 records are missing from the end'), String(verify.problems));
    s.keep(0);
    verify = s.verify();
    assert.equal(verify.ok, false, 'an emptied trail does not pass as a new one');
    assert.ok(has(verify, 'missing from the end'), String(verify.problems));
  } finally { s.cleanup(); }
});

test('HEAD-03: cutting the end and deleting the receipt is reported, because the records that remain are numbered', () => {
  const s = sandbox();
  try {
    s.decide(3);
    s.keep(2);
    rmSync(s.head);
    const verify = s.verify();
    assert.equal(verify.ok, false);
    assert.equal(verify.head.status, 'missing');
    assert.ok(has(verify, 'no end receipt'), String(verify.problems));
  } finally { s.cleanup(); }
});

test('HEAD-04: a receipt that was edited, or signed by someone else, is not relied on', () => {
  const s = sandbox();
  const other = sandbox();
  try {
    s.decide(3);
    other.decide(2);
    // Lowering the count by hand to match a cut trail breaks the receipt's signature.
    const edited = { ...s.receipt(), count: 2, head: JSON.parse(s.lines()[1]).hash };
    s.keep(2);
    writeFileSync(s.head, JSON.stringify(edited));
    let verify = s.verify();
    assert.equal(verify.ok, false);
    assert.ok(has(verify, 'cannot be relied on', 'signature is invalid'), String(verify.problems));
    // A receipt validly signed by another identity says nothing about this trail.
    copyFileSync(other.head, s.head);
    verify = s.verify();
    assert.equal(verify.ok, false);
    assert.ok(has(verify, 'not signed with the keys'), String(verify.problems));
    // Not a receipt at all.
    writeFileSync(s.head, '{broken');
    assert.ok(has(s.verify(), 'cannot be read'));
    writeFileSync(s.head, JSON.stringify({ type: 'something-else', count: 2 }));
    assert.ok(has(s.verify(), 'is not an atp.audit-head.v1 receipt'));
  } finally { s.cleanup(); other.cleanup(); }
});

test('HEAD-05: a receipt one record behind is what a crash leaves, and the next record repairs it; further behind is reported', () => {
  const s = sandbox();
  try {
    s.decide(2);
    const atTwo = readFileSync(s.head);
    s.decide(1);
    writeFileSync(s.head, atTwo); // as if the process stopped after storing record 3 and before its receipt
    let verify = s.verify();
    assert.equal(verify.ok, true, String(verify.problems));
    assert.deepEqual(verify.head, { status: 'matches', count: 2, signed: true, behind: 1 });
    assert.match(s.run(['audit', 'verify']).stdout, /one record behind/);
    s.decide(1);
    assert.deepEqual(s.verify().head, { status: 'matches', count: 4, signed: true, behind: 0 });
    writeFileSync(s.head, atTwo);
    verify = s.verify();
    assert.equal(verify.ok, false);
    assert.equal(verify.head.status, 'behind');
    assert.ok(has(verify, '2 records behind'), String(verify.problems));
  } finally { s.cleanup(); }
});

test('HEAD-06: a record removed from the middle breaks the numbering as well as the chain', () => {
  const s = sandbox();
  try {
    s.decide(4);
    const lines = s.lines();
    writeFileSync(s.trail, `${[lines[0], lines[2], lines[3]].join('\n')}\n`);
    const verify = s.verify();
    assert.equal(verify.ok, false);
    assert.ok(has(verify, 'line 2', 'position 3 does not follow 1'), String(verify.problems));
    assert.ok(has(verify, 'line 2', 'chain broken'));
  } finally { s.cleanup(); }
});

test('HEAD-07: LIMIT: an older trail put back with the older receipt passes here, and is caught by a receipt kept elsewhere', () => {
  const s = sandbox();
  try {
    s.decide(2);
    const oldTrail = readFileSync(s.trail);
    const oldReceipt = readFileSync(s.head);
    s.decide(3);
    const elsewhere = join(s.root, 'kept-elsewhere.json');
    writeFileSync(elsewhere, s.run(['audit', 'head', '--json']).stdout); // exactly what the command prints
    assert.equal(s.verify('--witness', elsewhere).ok, true, 'the current trail holds the witnessed record');
    // Someone with this account's files rolls both back together.
    writeFileSync(s.trail, oldTrail);
    writeFileSync(s.head, oldReceipt);
    const local = s.verify();
    assert.equal(local.ok, true, 'not visible from this machine alone: this is the stated limit of a local receipt');
    const witnessed = s.verify('--witness', elsewhere);
    assert.equal(witnessed.ok, false);
    assert.ok(has(witnessed, 'the witnessed receipt', '5 records', '3 records are missing from the end'), String(witnessed.problems));
    // A witnessed receipt is usually older than the trail: later records are not a problem.
    s.decide(1);
    const older = join(s.root, 'older.json');
    writeFileSync(older, oldReceipt);
    assert.equal(s.verify('--witness', older).ok, true);
    assert.notEqual(s.run(['audit', 'verify', '--witness', join(s.root, 'absent.json')]).status, 0);
    assert.notEqual(s.run(['audit', 'verify', '--witness']).status, 0);
  } finally { s.cleanup(); }
});

test('HEAD-08: a trail written before records were numbered still verifies, and its next record starts the numbering at the right place', () => {
  const s = sandbox();
  try {
    s.decide(3);
    // Rebuild an old-style trail: the same chain without position numbers or a receipt (unsigned, so no keys are needed).
    rmSync(s.home, { recursive: true });
    const plain = sandbox({ identity: false });
    try {
      plain.decide(2);
      let prev = 'genesis';
      const old = plain.lines().map((l) => {
        const { seq, hash, ...body } = JSON.parse(l);
        body.prev = prev;
        const rehashed = { ...body, hash: createHash('sha256').update(canonical(body)).digest('hex') };
        prev = rehashed.hash;
        return JSON.stringify(rehashed);
      });
      writeFileSync(plain.trail, `${old.join('\n')}\n`);
      rmSync(plain.head);
      let verify = plain.verify();
      assert.equal(verify.ok, true, String(verify.problems));
      assert.equal(verify.head.status, 'none');
      assert.match(plain.run(['audit', 'verify']).stdout, /end receipt: none/);
      plain.decide(1);
      assert.equal(JSON.parse(plain.lines()[2]).seq, 3, 'the first numbered record counts the records before it');
      verify = plain.verify();
      assert.equal(verify.ok, true, String(verify.problems));
      assert.deepEqual(verify.head, { status: 'matches', count: 3, signed: false, behind: 0 });
      // LIMIT: cut back to before numbering began, with the receipt deleted, it looks like an old trail again.
      plain.keep(2);
      rmSync(plain.head);
      assert.equal(plain.verify().ok, true, 'the stated limit: only a receipt kept elsewhere shows this cut');
    } finally { plain.cleanup(); }
  } finally { s.cleanup(); }
});

test('HEAD-09: when the receipt cannot be written the caller is told, and the trail is left one record ahead', async () => {
  const s = sandbox();
  const saved = process.env.ATP_HOME;
  process.env.ATP_HOME = s.home;
  try {
    const audit = await import('../src/audit.mjs');
    await audit.recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read' });
    await assert.rejects(
      audit.recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read' }, { head: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } }),
      /end receipt could not be/,
    );
    const verify = await audit.verifyAudit();
    assert.equal(verify.ok, true, String(verify.problems));
    assert.equal(verify.head.behind, 1);
    // A caller cannot choose a record's position.
    const entry = await audit.recordDecision({ kind: 'decision', decision: 'allow', tool: 'Read', seq: 99 });
    assert.equal(entry.seq, 3);
    assert.equal((await audit.verifyAudit()).head.behind, 0);
  } finally {
    if (saved === undefined) delete process.env.ATP_HOME; else process.env.ATP_HOME = saved;
    s.cleanup();
  }
});

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
