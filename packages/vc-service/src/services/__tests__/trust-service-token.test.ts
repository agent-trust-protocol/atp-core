/**
 * Tokens minted for the hybrid trust endpoints must be accepted by the same
 * middleware that guards them, and only for the scopes they carry.
 */
import type { Request, Response } from 'express';
import { requireServiceAuth } from '@atp/shared';
import { mintTrustServiceToken } from '../trust-service-token.js';

const SECRET = 'test-secret-test-secret-test-secret-0123';

function check(token: string, scope: string, secret = SECRET): number {
  let status = 200;
  const res = { status: (code: number) => { status = code; return { json: () => undefined }; } } as unknown as Response;
  const req = { header: (name: string) => (name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined) } as unknown as Request;
  requireServiceAuth({ jwtSecret: secret, requiredScopes: [scope] })(req, res, () => undefined);
  return status;
}

describe('trust service tokens', () => {
  it('a verify-only token passes the verify route and is refused by issue and revoke', () => {
    const token = mintTrustServiceToken({ secret: SECRET, subject: 'atp-studio', scopes: ['trust:verify'], ttlSeconds: 3600 });
    expect(check(token, 'trust:verify')).toBe(200);
    expect(check(token, 'trust:issue')).toBe(403);
    expect(check(token, 'trust:revoke')).toBe(403);
  });

  it('is refused after it expires, and under a different secret', () => {
    const expired = mintTrustServiceToken({ secret: SECRET, subject: 's', scopes: ['trust:verify'], ttlSeconds: 60, now: new Date(Date.now() - 3600_000) });
    expect(check(expired, 'trust:verify')).toBe(401);
    const good = mintTrustServiceToken({ secret: SECRET, subject: 's', scopes: ['trust:verify'], ttlSeconds: 60 });
    expect(check(good, 'trust:verify', 'another-secret-another-secret-another-0')).toBe(401);
  });

  it('refuses a short secret, an unknown scope, no scopes, and a non-positive lifetime', () => {
    const base = { secret: SECRET, subject: 's', scopes: ['trust:verify'] as const, ttlSeconds: 60 };
    expect(() => mintTrustServiceToken({ ...base, secret: 'short' })).toThrow(/32/);
    expect(() => mintTrustServiceToken({ ...base, scopes: ['trust:admin' as never] })).toThrow(/unknown scope/);
    expect(() => mintTrustServiceToken({ ...base, scopes: [] })).toThrow(/scope/);
    expect(() => mintTrustServiceToken({ ...base, ttlSeconds: 0 })).toThrow(/ttlSeconds/);
  });
});
