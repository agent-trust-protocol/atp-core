import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const NAMES = ['ATP_IDENTITY_URL', 'ATP_CREDENTIALS_URL', 'ATP_PERMISSIONS_URL', 'ATP_GATEWAY_URL', 'ATP_AUDIT_URL'];
let routes = {};
const server = createServer((req, res) => {
  const [status, body] = routes[req.url] ?? [404, {}];
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
after(() => server.close());
const up = `http://127.0.0.1:${server.address().port}`;
const point = (url) => { for (const n of NAMES) process.env[n] = url; };
const { MetricsCollector } = await import('../.test-dist/services/metrics-collector.js');
const { AlertingService } = await import('../.test-dist/services/alerting-service.js');

test('with every service down, nothing is reported but this process', async () => {
  point('http://127.0.0.1:1');
  const m = await new MetricsCollector().collectMetrics();
  const { memoryUsage, cpuUsage, ...performance } = m.performance;
  for (const group of [performance, m.security, m.business]) {
    for (const [name, value] of Object.entries(group)) assert.equal(value, null, name);
  }
  assert.ok(m.services.every((s) => s.status === 'offline' && s.uptime === null));
});

test('a service that refuses this client gives no figure, and real figures are passed through', async () => {
  point(up);
  routes = { '/health': [200, { status: 'healthy' }], '/identity': [401, { success: false }], '/audit/stats': [401, { success: false }] };
  let m = await new MetricsCollector().collectMetrics();
  assert.deepEqual([m.business.registeredAgents, m.business.auditEvents], [null, null]);
  assert.ok(m.services.every((s) => s.status === 'online'));
  assert.equal(typeof m.performance.avgResponseTime, 'number');

  routes['/identity'] = [200, { success: true, data: [{}, {}] }];
  routes['/audit/stats'] = [200, { success: true, stats: { totalEvents: 0 } }];
  m = await new MetricsCollector().collectMetrics();
  assert.deepEqual([m.business.registeredAgents, m.business.auditEvents], [2, 0]); // 0 stays 0
  const again = await new MetricsCollector().collectMetrics();
  assert.deepEqual(again.business, m.business); // nothing random
});

test('a service that answers 200 but reports itself unhealthy, or does not say, is degraded', async () => {
  point(up);
  for (const body of [{ status: 'unhealthy' }, {}]) {
    routes = { '/health': [200, body] };
    const m = await new MetricsCollector().collectMetrics();
    assert.ok(m.services.every((s) => s.status === 'degraded'));
  }
});

test('by default monitoring does not listen where it looks for another service', async () => {
  for (const n of [...NAMES, 'ATP_MONITORING_PORT']) delete process.env[n];
  const { config } = await import('../.test-dist/config.js');
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(new URL(url).port); throw new Error('offline'); };
  try { await new MetricsCollector().collectMetrics(); } finally { globalThis.fetch = realFetch; }
  assert.ok(asked.includes('3005'));
  assert.ok(!asked.includes(String(config.ATP_MONITORING_PORT)));
});

test('an unmeasured value raises no alert; a measured one and a service outage do', async () => {
  const alerting = new AlertingService();
  const base = { timestamp: new Date().toISOString(), services: [], performance: {}, business: {} };
  await alerting.checkMetrics({ ...base, security: { compromisedAgents: null } });
  assert.equal((await alerting.getAlerts({})).length, 0);
  await alerting.checkMetrics({ ...base, security: { compromisedAgents: 1 }, services: [{ name: 'X', status: 'offline' }] });
  assert.equal((await alerting.getAlerts({})).length, 2);
});
