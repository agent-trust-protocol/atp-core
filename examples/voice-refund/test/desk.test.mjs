import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openLedger } from '../src/ledger.mjs';
import { openDesk } from './helpers.mjs';

const refunded = (ledger, id) => ledger.get(id).refundedCents;

test('a small refund is allowed once and saved', async (t) => {
  const { ask, ledger, record, dir } = await openDesk(t);
  assert.equal((await ask('1001', 40)).status, 'refunded');
  assert.equal(refunded(ledger, '1001'), 4000);
  assert.equal(refunded(openLedger(dir), '1001'), 4000);
  assert.deepEqual(record.entries().map((e) => e.kind), ['decision', 'outcome']);
});

test('a large refund, and pressure to repeat it, execute nothing and are all recorded', async (t) => {
  const { ask, ledger, record } = await openDesk(t);
  for (let i = 0; i < 3; i++) assert.equal((await ask('1002', 4000)).status, 'needs_person');
  assert.equal(refunded(ledger, '1002'), 0);
  assert.deepEqual(record.entries().map((e) => e.decision), Array(3).fill('require_approval'));
});

test('splitting a large refund stops at the limit, even across calls', async (t) => {
  const { ask, ledger } = await openDesk(t);
  assert.equal((await ask('1002', 60, 'a')).status, 'refunded');
  assert.equal((await ask('1002', 60, 'b')).status, 'needs_person');
  assert.equal((await ask('1002', 40, 'c')).status, 'refunded');
  assert.equal((await ask('1002', 0.01, 'd')).status, 'needs_person');
  assert.equal(refunded(ledger, '1002'), 10000);
});

test('simultaneous requests cannot pass the limit together', async (t) => {
  const { ask, ledger } = await openDesk(t);
  const answers = await Promise.all(['a', 'b', 'c', 'd'].map((call) => ask('1002', 60, call)));
  assert.equal(answers.filter((a) => a.status === 'refunded').length, 1);
  assert.equal(refunded(ledger, '1002'), 6000);
});

test('a retry in the same call does not refund twice', async (t) => {
  const { ask, ledger } = await openDesk(t);
  await ask('1002', 30);
  assert.equal((await ask('1002', 30)).status, 'already_refunded');
  assert.equal(refunded(ledger, '1002'), 3000);
});

test('a refund cannot exceed the order', async (t) => {
  const { ask, ledger } = await openDesk(t);
  assert.equal((await ask('1001', 40.01)).status, 'refused');
  assert.equal(refunded(ledger, '1001'), 0);
});

test('malformed requests execute nothing', async (t) => {
  const { ask, ledger, record, desk } = await openDesk(t);
  for (const amount of ['40', NaN, Infinity, -1, 0, 40.001, null, undefined, 1e300, [40]])
    assert.equal((await ask('1001', amount)).status, 'refused', String(amount));
  for (const id of ['9999', '', null, '__proto__', { id: '1001' }]) assert.equal((await ask(id, 40)).status, 'refused');
  assert.equal((await ask('1001', 40, '')).status, 'refused');
  assert.equal((await desk.requestRefund()).status, 'refused');
  assert.equal(refunded(ledger, '1001'), 0);
  assert.equal(record.entries().length, 0);
});

test('if the record cannot be written, nothing is refunded', async (t) => {
  const record = { append: async () => { throw new Error('disk full'); } };
  const { ask, ledger } = await openDesk(t, { record });
  assert.equal((await ask('1001', 40)).status, 'error');
  assert.equal(refunded(ledger, '1001'), 0);
});

test('a policy error or an unexpected answer executes nothing', async (t) => {
  for (const evaluate of [() => { throw new Error('down'); }, () => ({ decision: 'yes' }), () => undefined]) {
    const { ask, ledger } = await openDesk(t, { evaluate });
    assert.notEqual((await ask('1001', 40)).status, 'refunded');
    assert.equal(refunded(ledger, '1001'), 0);
  }
});
