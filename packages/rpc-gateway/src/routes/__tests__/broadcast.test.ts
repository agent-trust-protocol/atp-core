import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { BROADCAST_SCOPE, GATEWAY_AUDIENCE, createBroadcastRouter } from '../broadcast';

const SECRET = 'gateway-test-secret-aaaaaaaaaaaaaaaaaaaaa';

it('attack: push a fake event to every subscribed client without signing in', async () => {
  const broadcast = jest.fn();
  const app = express();
  app.use(express.json());
  app.use(createBroadcastRouter({ broadcast }, { jwtSecret: SECRET }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const post = (bearer?: string) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ event: 'policy-changed', data: { allow: true } }),
    }).then((r) => r.status);
  try {
    expect(await post()).toBe(401);
    expect(broadcast).not.toHaveBeenCalled();
    const token = jwt.sign({ scopes: [BROADCAST_SCOPE] }, SECRET, { algorithm: 'HS256', subject: 'svc', audience: GATEWAY_AUDIENCE, expiresIn: 60 });
    expect(await post(token)).toBe(200);
    expect(broadcast).toHaveBeenCalledWith('policy-changed', { allow: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
