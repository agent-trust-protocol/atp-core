import type { AddressInfo } from 'net';
import express from 'express';
import { createMonitoringRouter } from '../monitoring';

const TOKEN = 'monitoring-test-token-aaaaaaaaaaaaaaaaaaa';

it('resolving an alert needs the admin token on the real route; reading does not', async () => {
  const resolveAlert = jest.fn((_req: any, res: any) => res.json({ ok: true }));
  const controller = { resolveAlert, getAlerts: (_req: any, res: any) => res.json([]) } as any;
  const server = express().use(createMonitoringRouter(controller, TOKEN)).listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resolve = (headers = {}) => fetch(`${base}/alerts/a1/resolve`, { method: 'POST', headers }).then((r) => r.status);
  try {
    expect(await resolve()).toBe(401);
    expect(resolveAlert).not.toHaveBeenCalled();
    expect(await resolve({ authorization: `Bearer ${TOKEN}` })).toBe(200);
    expect((await fetch(`${base}/alerts`)).status).toBe(200);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
