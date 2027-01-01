import jwt from 'jsonwebtoken';
import { requireServiceAuth, verifyServiceToken, isCapabilityToken, CAPABILITY_TOKEN_AUDIENCE } from '../service-auth';

// permission-service signs agents' capability tokens with JWT_SECRET, and
// docker-compose gives audit-logger the same JWT_SECRET. A capability token
// granted for `audit:read` (a scope the permission model lists) used to pass
// audit-logger's service-token check, because that check reads only the
// signature and the scopes. Capability tokens are now never service tokens.

const SECRET = 'shared-jwt-secret-aaaaaaaaaaaaaaaaaaaaaaaa';
const now = () => Math.floor(Date.now() / 1000);

// Same shape as permission-service's TokenService.createCapabilityToken.
const capabilityToken = (scopes: string[], extra: Record<string, unknown> = {}) =>
  jwt.sign(
    { id: 'cap-1', grantId: 'grant-1', scopes, iat: now(), exp: now() + 3600, ...extra },
    SECRET,
    { algorithm: 'HS256', issuer: 'did:atp:alice', subject: 'did:atp:agent', audience: CAPABILITY_TOKEN_AUDIENCE }
  );

const serviceToken = (scopes: string[], audience?: string) =>
  jwt.sign(
    { scopes, exp: now() + 600 },
    SECRET,
    audience ? { algorithm: 'HS256', subject: 'ops@example', audience } : { algorithm: 'HS256', subject: 'ops@example' }
  );

function run(scope: string, token: string) {
  let status = 0;
  let body: any;
  let reached = false;
  const req: any = { header: (name: string) => (name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined) };
  const res: any = { status(code: number) { status = code; return res; }, json(b: any) { body = b; return res; } };
  requireServiceAuth({ jwtSecret: SECRET, requiredScopes: [scope] })(req, res, () => { reached = true; });
  return { status, body, reached };
}

describe('capability tokens are not service tokens', () => {
  it('refuses an agent capability token for audit:read at an audit:read route', () => {
    const r = run('audit:read', capabilityToken(['audit:read']));
    expect(r.reached).toBe(false);
    expect(r.status).toBe(401);
  });

  it('refuses an agent capability token for audit:write and perm:admin', () => {
    expect(run('audit:write', capabilityToken(['audit:write'])).reached).toBe(false);
    expect(run('perm:admin', capabilityToken(['perm:admin'])).reached).toBe(false);
  });

  it('refuses a capability token from before grant ids, by its audience alone', () => {
    const legacy = jwt.sign(
      { id: 'old', scopes: ['audit:read'], iat: now(), exp: now() + 3600 },
      SECRET,
      { algorithm: 'HS256', subject: 'did:atp:agent', audience: CAPABILITY_TOKEN_AUDIENCE }
    );
    expect(run('audit:read', legacy).reached).toBe(false);
  });

  it('still accepts a real service token, with or without an audience', () => {
    expect(run('audit:read', serviceToken(['audit:read'], 'atp:audit-logger')).reached).toBe(true);
    expect(run('audit:read', serviceToken(['audit:read'])).reached).toBe(true);
  });

  it('still refuses a service token without the scope', () => {
    const r = run('audit:admin', serviceToken(['audit:read']));
    expect(r.reached).toBe(false);
    expect(r.status).toBe(403);
  });

  it('verifyServiceToken refuses a capability token even when told to expect its audience', () => {
    const r = verifyServiceToken(capabilityToken(['audit:read']), {
      jwtSecret: SECRET,
      audience: CAPABILITY_TOKEN_AUDIENCE,
      requiredScopes: ['audit:read'],
    });
    expect(r.ok).toBe(false);
  });

  it('recognises capability tokens by audience or grant id', () => {
    expect(isCapabilityToken({ aud: CAPABILITY_TOKEN_AUDIENCE })).toBe(true);
    expect(isCapabilityToken({ aud: ['x', CAPABILITY_TOKEN_AUDIENCE] })).toBe(true);
    expect(isCapabilityToken({ aud: 'atp:audit-logger', grantId: 'g' })).toBe(true);
    expect(isCapabilityToken({ aud: 'atp:audit-logger' })).toBe(false);
    expect(isCapabilityToken({})).toBe(false);
  });
});
