import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { serviceWriteGuard, verifyServiceToken } from '../service-auth';

/** Attack cases for the guard in front of every route that changes state. */

const SECRET = 'unit-test-secret-aaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_SECRET = 'another-service-secret-bbbbbbbbbbbbbbbbbb';
const AUDIENCE = 'atp:unit-test';
const SCOPE = 'unit:write';

const guard = (jwtSecret: string | undefined) =>
  serviceWriteGuard({ jwtSecret, secretName: 'UNIT_SECRET', audience: AUDIENCE, requiredScopes: [SCOPE] });

const sign = (claims: Record<string, unknown> = {}, secret = SECRET, options: jwt.SignOptions = {}) =>
  jwt.sign(
    // The round trip drops claims set to undefined.
    JSON.parse(JSON.stringify({ sub: 'operator', aud: AUDIENCE, scopes: [SCOPE], exp: Math.floor(Date.now() / 1000) + 60, ...claims })),
    secret,
    { algorithm: 'HS256', ...options }
  );

async function call(jwtSecret: string | undefined, authorization?: string) {
  const app = express();
  const reached = jest.fn();
  app.post('/write', guard(jwtSecret), (req, res) => {
    reached(req.serviceAuth?.sub);
    res.json({ success: true });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/write`, {
      method: 'POST',
      headers: authorization ? { authorization } : {},
    });
    return { status: res.status, body: (await res.json()) as any, reached };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('serviceWriteGuard', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('lets a correct token through and names the caller', async () => {
    const r = await call(SECRET, `Bearer ${sign()}`);
    expect(r.status).toBe(200);
    expect(r.reached).toHaveBeenCalledWith('operator');
  });

  it.each([undefined, ''])('is closed, not open, when the secret is %p', async (secret) => {
    for (const authorization of [undefined, `Bearer ${sign()}`]) {
      const r = await call(secret, authorization);
      expect(r.status).toBe(503);
      expect(r.reached).not.toHaveBeenCalled();
    }
  });

  it('refuses to start with a short secret', () => {
    expect(() => guard('short')).toThrow(/at least 32/);
  });

  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = () => Math.floor(Date.now() / 1000);

  it.each<[string, () => string | undefined, number]>([
    ['no token', () => undefined, 401],
    ['another scheme', () => `Basic ${sign()}`, 401],
    ['garbage', () => 'Bearer not-a-token', 401],
    ['another service secret', () => `Bearer ${sign({}, OTHER_SECRET)}`, 401],
    ['another audience', () => `Bearer ${sign({ aud: 'atp:services' })}`, 401],
    ['no audience', () => `Bearer ${sign({ aud: undefined })}`, 401],
    ['an expired token', () => `Bearer ${sign({ exp: now() - 5 })}`, 401],
    ['a token that never expires', () => `Bearer ${sign({ exp: undefined })}`, 401],
    ['no subject', () => `Bearer ${sign({ sub: undefined })}`, 401],
    ['alg none', () => `Bearer ${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'x', aud: AUDIENCE, scopes: [SCOPE], exp: now() + 60 })}.`, 401],
    ['another HMAC algorithm', () => `Bearer ${sign({}, SECRET, { algorithm: 'HS512' })}`, 401],
    ['no scopes', () => `Bearer ${sign({ scopes: undefined })}`, 403],
    ['the wrong scope', () => `Bearer ${sign({ scopes: ['unit:read'] })}`, 403],
    ['a scope string instead of a list', () => `Bearer ${sign({ scopes: SCOPE })}`, 403],
  ])('refuses %s', async (_name, authorization, status) => {
    const r = await call(SECRET, authorization());
    expect(r.status).toBe(status);
    expect(r.reached).not.toHaveBeenCalled();
  });

  it('refuses the capability token the permission service hands to agents, even with a reused secret', () => {
    // Shape of TokenService.createCapabilityToken in the permission service.
    const capability = jwt.sign(
      { id: 'c1', scopes: [SCOPE, 'admin'], iat: now(), exp: now() + 60 },
      SECRET,
      { algorithm: 'HS256', issuer: 'did:atp:grantor', subject: 'did:atp:agent', audience: 'atp:services' }
    );
    expect(verifyServiceToken(capability, { jwtSecret: SECRET, audience: AUDIENCE, requiredScopes: [SCOPE] })).toEqual({
      ok: false,
      error: 'invalid_token',
    });
  });
});
