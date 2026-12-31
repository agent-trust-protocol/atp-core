import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decide } from '../src/policy.mjs';
import { openRecord, verifyEntries } from '../src/record.mjs';
import { tempDir } from './helpers.mjs';

const sample = (decision = 'require_approval') => ({ kind: 'decision', action: 'refund.over_limit', decision });

test('the policy allows only refunds within the limit, during a call', () => {
  assert.equal(decide('refund.within_limit', 'on_call').decision, 'allow');
  assert.equal(decide('refund.over_limit', 'on_call').decision, 'require_approval');
  assert.equal(decide('refund.exceeds_order', 'on_call').decision, 'deny');
  assert.equal(decide('refund.typo', 'on_call').decision, 'deny');
  assert.equal(decide('refund.within_limit', 'ended').decision, 'deny');
  assert.equal(decide('shell', 'on_call').decision, 'deny');
});

test('a record verifies, and still does after reopening', async (t) => {
  const dir = tempDir(t);
  const record = await openRecord(dir);
  await record.append(sample());
  await record.append(sample('allow'));
  assert.equal((await record.verify()).ok, true);
  const again = await openRecord(dir);
  assert.equal(again.did, record.did);
  assert.equal(again.entries().length, 2);
  await again.append(sample());
  assert.equal((await again.verify()).ok, true);
});

test('an edited, removed, reordered or re-signed entry fails', async (t) => {
  const record = await openRecord(tempDir(t));
  for (let i = 0; i < 3; i++) await record.append(sample());
  const check = (entries) => verifyEntries(entries, record.publicKeys, record.did);
  const edited = record.entries();
  edited[1].decision = 'allow';
  assert.equal((await check(edited)).ok, false);
  const [a, b, c] = record.entries();
  assert.equal((await check([a, c])).ok, false);
  assert.equal((await check([b, a, c])).ok, false);
  const other = await openRecord(tempDir(t));
  await other.append(sample());
  assert.equal((await check(other.entries())).ok, false);
  for (const signature of ['ed25519', 'mlDsa65']) {
    const stripped = record.entries();
    delete stripped[0].signatures[signature];
    assert.equal((await check(stripped)).ok, false);
  }
});

test('an altered record on disk stops the desk from opening', async (t) => {
  const dir = tempDir(t);
  const record = await openRecord(dir);
  await record.append(sample());
  const file = join(dir, 'record.jsonl');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"require_approval"', '"allow"'));
  await assert.rejects(openRecord(dir), /does not verify/);
});
