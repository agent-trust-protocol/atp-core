// Crumb trails: packing signed records, checking them elsewhere, and sending them to Studio.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MAX_TRAIL_BYTES, verifyCrumbs } from '../src/crumbs.mjs';
import { studioUrl } from '../src/studio-link.mjs';

const bin = fileURLToPath(new URL('../bin/atp.mjs', import.meta.url));
const vectors = JSON.parse(readFileSync(new URL('./vectors/crumb-trail.v1.json', import.meta.url), 'utf8'));

export function changed(trail, changes) {
  const copy = structuredClone(trail);
  for (const change of changes) {
    const path = (change.set ?? change.remove).split('.');
    const last = path.pop();
    const at = path.reduce((value, key) => value[key], copy);
    if (change.set) at[last] = structuredClone(change.value);
    else if (Array.isArray(at)) at.splice(Number(last), 1);
    else delete at[last];
  }
  return copy;
}

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'atp-crumbs-'));
  const env = { ...process.env, ATP_HOME: home, NO_COLOR: '1' };
  const run = (args, input) => spawnSync(process.execPath, [bin, ...args], { env, cwd: home, input, encoding: 'utf8', maxBuffer: 16_000_000 });
  let n = 0;
  const decide = (count = 1) => { for (let i = 0; i < count; i += 1) { n += 1; run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { n }, tool_use_id: `t${n}` })); } };
  // Async, so a server in this process can answer it.
  const runAsync = (args, extra = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { env: { ...env, ...extra }, cwd: home });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
  return { home, run, runAsync, decide, trail: join(home, 'audit.jsonl'), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

for (const { name, ok, missing, changes } of vectors.cases) {
  test(`CRUMB-01: ${ok ? 'accepts' : 'refuses'}: ${name}`, async () => {
    const result = await verifyCrumbs(changed(vectors.trail, changes));
    assert.equal(result.ok, ok, result.problems.join('; '));
    if (ok) assert.equal(result.missing, missing);
  });
}

test('CRUMB-02: values that are not a trail are refused, never thrown on', async () => {
  for (const value of [null, 1, 'x', [], {}, { type: 'atp.crumb-trail.v1' }, { ...vectors.trail, records: [null] }, { ...vectors.trail, records: [] }, { ...vectors.trail, receipt: null }, { ...vectors.trail, receipt: {} }]) {
    assert.equal((await verifyCrumbs(value)).ok, false);
  }
  assert.equal((await verifyCrumbs(vectors.trail, { expectDid: 'did:atp:someone-else' })).ok, false);
});

test('CRUMB-03: the crumb is the stored record, byte for byte in meaning, and its ID is the record hash', () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(3);
    const packed = JSON.parse(s.run(['audit', 'crumbs', '--from', '2']).stdout);
    const stored = readFileSync(s.trail, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(packed.records, stored.slice(1));
    assert.deepEqual([packed.from, packed.to, packed.receipt.count], [2, 3, 3]);
    const file = join(s.home, 'out.json');
    writeFileSync(file, JSON.stringify(packed));
    const check = s.run(['audit', 'crumbs', 'verify', file, '--expect-did', packed.did]);
    assert.equal(check.status, 0, check.stdout);
    assert.match(check.stdout, /records 2 to 3 · unchanged/);
    assert.notEqual(s.run(['audit', 'crumbs', '--from', '4']).status, 0);
  } finally { s.cleanup(); }
});

test('CRUMB-04: a damaged, cut or unsigned trail is not packed', () => {
  const s = sandbox();
  try {
    s.decide(1);
    assert.notEqual(s.run(['audit', 'crumbs']).status, 0, 'no identity, so nothing is signed');
  } finally { s.cleanup(); }
  const t = sandbox();
  try {
    t.run(['identity', 'create']);
    t.decide(3);
    const whole = readFileSync(t.trail, 'utf8');
    const lines = whole.trim().split('\n');
    writeFileSync(t.trail, `${lines.slice(0, 2).join('\n')}\n`);
    const cut = t.run(['audit', 'crumbs']);
    assert.notEqual(cut.status, 0);
    assert.match(cut.stdout + cut.stderr, /3 records but the trail ends at 2/);
    writeFileSync(t.trail, whole.replace('"decision":"allow"', '"decision":"deny"'));
    assert.match(t.run(['audit', 'crumbs']).stdout, /content does not match its hash/);
  } finally { t.cleanup(); }
});

test('CRUMB-05: the token is never sent over plain HTTP to another machine, or to a dressed-up address', () => {
  for (const bad of ['http://studio.example.com', 'http://localhost.example.com', 'ftp://localhost', 'https://a:b@studio.example.com', 'https://studio.example.com/?x=1', 'nonsense']) assert.throws(() => studioUrl(bad, '/'));
  assert.equal(studioUrl('https://studio.example.com', '/v1/runtime/crumbs').href, 'https://studio.example.com/v1/runtime/crumbs');
  assert.equal(studioUrl('http://127.0.0.1:3000', '/v1/runtime/crumbs').href, 'http://127.0.0.1:3000/v1/runtime/crumbs');
});

async function receiver(handler, use) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  try { return await use(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); server.closeAllConnections(); }
}

test('CRUMB-06: send starts where the receiver says, sends everything new, and then only shows its newest record', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(3);
    const { did } = JSON.parse(s.run(['audit', 'crumbs']).stdout);
    let next = 2;
    const got = [];
    await receiver((req, res, body) => {
      assert.equal(req.headers.authorization, 'Bearer secret');
      if (req.method === 'POST') { const trail = JSON.parse(body); got.push(...trail.records.map((r) => r.seq)); next = Math.max(next, trail.to + 1); }
      res.end(JSON.stringify({ did, nextSeq: next }));
    }, async (to) => {
      const first = await s.runAsync(['audit', 'crumbs', 'send', '--to', to], { ATP_STUDIO_TOKEN: 'secret' });
      assert.equal(first.status, 0, first.out);
      assert.deepEqual(got, [2, 3]);
      const second = await s.runAsync(['audit', 'crumbs', 'send', '--to', to], { ATP_STUDIO_TOKEN: 'secret' });
      assert.match(second.out, /already holds every record/);
      assert.deepEqual(got, [2, 3, 3], 'the newest record is shown again so the receiver can compare');
      assert.notEqual((await s.runAsync(['audit', 'crumbs', 'send', '--to', to], { ATP_STUDIO_TOKEN: '' })).status, 0);
    });
  } finally { s.cleanup(); }
});

test('CRUMB-07: send stops at a redirect, at the wrong identity, and at a receiver that does not move on', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(1);
    const { did } = JSON.parse(s.run(['audit', 'crumbs']).stdout);
    const send = (to) => s.runAsync(['audit', 'crumbs', 'send', '--to', to], { ATP_STUDIO_TOKEN: 'secret' });
    let elsewhere = 0;
    await receiver((_q, r) => { elsewhere += 1; r.end('{}'); }, (target) => receiver((_q, r) => { r.writeHead(307, { location: target }); r.end(); }, async (to) => {
      assert.notEqual((await send(to)).status, 0);
      assert.equal(elsewhere, 0, 'the redirect was not followed');
    }));
    await receiver((_q, r) => r.end(JSON.stringify({ did: 'did:atp:other', nextSeq: 1 })), async (to) => assert.match((await send(to)).out, /this token is for/));
    await receiver((_q, r) => r.end(JSON.stringify({ did, nextSeq: 1 })), async (to) => assert.match((await send(to)).out, /did not confirm/));
  } finally { s.cleanup(); }
});

test('CRUMB-08: a trail that was wiped and started again is shown to the receiver, not reported as up to date', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    s.decide(3);
    const { did } = JSON.parse(s.run(['audit', 'crumbs']).stdout);
    rmSync(s.trail);
    rmSync(join(s.home, 'audit.head.json'));
    s.decide(1);
    await receiver((req, res, body) => {
      if (req.method === 'GET') return res.end(JSON.stringify({ did, nextSeq: 4 }));
      assert.equal(JSON.parse(body).from, 1);
      res.statusCode = 409;
      return res.end(JSON.stringify({ detail: 'two different histories' }));
    }, async (to) => {
      const result = await s.runAsync(['audit', 'crumbs', 'send', '--to', to], { ATP_STUDIO_TOKEN: 'secret' });
      assert.notEqual(result.status, 0);
      assert.match(result.out, /two different histories/);
    });
  } finally { s.cleanup(); }
});

test('CRUMB-09: records too large for one trail are sent over several, and all arrive', async () => {
  const s = sandbox();
  try {
    s.run(['identity', 'create']);
    // Each character here takes six bytes once escaped: the largest a field can be.
    const big = '\u0001'.repeat(600);
    for (let i = 0; i < 100; i += 1) {
      s.run(['guard', 'hook', 'claude-code'], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: big, tool_input: {}, tool_use_id: big, session_id: big, agent_id: big }));
    }
    const whole = readFileSync(s.trail, 'utf8');
    assert.equal(whole.trim().split('\n').length, 100);
    assert.ok(Buffer.byteLength(whole) > MAX_TRAIL_BYTES, 'the records together are larger than one trail may be');
    const one = s.run(['audit', 'crumbs']);
    assert.ok(Buffer.byteLength(one.stdout) < 2_500_000);
    assert.ok(JSON.parse(one.stdout).records.length < 100);
    const { did } = JSON.parse(one.stdout);
    let next = 1;
    const got = [];
    let posts = 0;
    await receiver((req, res, body) => {
      if (req.method === 'POST') {
        // What ATP Studio does with a body over its limit.
        if (Buffer.byteLength(body) > 2_500_000) { res.statusCode = 413; res.end('{}'); return; }
        posts += 1;
        const trail = JSON.parse(body);
        got.push(...trail.records.map((r) => r.seq));
        next = trail.to + 1;
      }
      res.end(JSON.stringify({ did, nextSeq: next }));
    }, async (to) => {
      const sent = await s.runAsync(['audit', 'crumbs', 'send', '--to', to], { ATP_STUDIO_TOKEN: 'secret' });
      assert.equal(sent.status, 0, sent.out);
      assert.match(sent.out, /sent 100 records/);
    });
    assert.deepEqual(got, Array.from({ length: 100 }, (_, i) => i + 1));
    assert.ok(posts > 1);
  } finally { s.cleanup(); }
});
