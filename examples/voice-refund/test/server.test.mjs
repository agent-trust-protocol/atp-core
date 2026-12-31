import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startServers } from '../src/server.mjs';
import { tempDir } from './helpers.mjs';

const secret = 'test-secret-test-secret';
async function start(t) {
  const servers = await startServers({ dir: tempDir(t), secret, toolPort: 0, pagePort: 0 });
  t.after(() => servers.close());
  const tool = (path, body, headers = {}) => fetch(`${servers.toolUrl}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-demo-secret': secret, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const state = async () => (await fetch(`${servers.pageUrl}/api/state`)).json();
  return { ...servers, tool, state };
}
const refund = { call_id: 'c1', order_id: '1001', amount: 40 };

test('a refund through the tool shows up on the page', async (t) => {
  const { tool, state } = await start(t);
  assert.deepEqual((await state()).entries, []);
  assert.equal((await (await tool('/tools/lookup-order', { order_id: '1001' })).json()).total, 40);
  assert.equal((await (await tool('/tools/request-refund', refund)).json()).status, 'refunded');
  const after = await state();
  assert.equal(after.verified, true);
  assert.equal(after.entries[0].decision, 'allow');
  assert.equal(after.orders[0].refundedCents, 4000);
});

test('a wrong or missing secret, bad JSON or a huge body does nothing', async (t) => {
  const { tool, state } = await start(t);
  assert.equal((await tool('/tools/request-refund', refund, { 'x-demo-secret': 'wrong' })).status, 401);
  assert.equal((await tool('/tools/request-refund', refund, { 'x-demo-secret': '' })).status, 401);
  assert.equal((await tool('/tools/request-refund', '{')).status, 400);
  assert.equal((await tool('/tools/request-refund', 'null')).status, 400);
  assert.equal((await tool('/tools/request-refund', JSON.stringify({ x: 'a'.repeat(20000) }))).status, 413);
  assert.deepEqual((await state()).entries, []);
});

test('the tool port does not serve the page or its data', async (t) => {
  const { toolUrl } = await start(t);
  for (const path of ['/', '/api/state', '/api/edit-check'])
    assert.equal((await fetch(toolUrl + path)).status, 404);
});

test('the page refuses other host names and cannot change anything', async (t) => {
  const { pageUrl } = await start(t);
  const status = await new Promise((resolve, reject) => {
    request(`${pageUrl}/api/state`, { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(status, 403);
  assert.equal((await fetch(`${pageUrl}/api/state`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(pageUrl)).status, 200);
});

test('the edit check fails verification on a copy and leaves the record alone', async (t) => {
  const { tool, pageUrl, state } = await start(t);
  const check = async () => (await fetch(`${pageUrl}/api/edit-check`)).json();
  assert.equal((await check()).available, false);
  await tool('/tools/request-refund', { call_id: 'c1', order_id: '1002', amount: 4000 });
  const result = await check();
  assert.equal(result.from, 'require_approval');
  assert.equal(result.caught, true);
  assert.equal((await state()).verified, true);
});

test('a short secret is refused at start-up', async (t) => {
  await assert.rejects(startServers({ dir: tempDir(t), secret: 'short', toolPort: 0, pagePort: 0 }), /16 characters/);
});
