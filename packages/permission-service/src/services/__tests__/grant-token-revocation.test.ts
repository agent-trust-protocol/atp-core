import jwt from 'jsonwebtoken';
import { PermissionService } from '../permission.js';
import { StorageService } from '../storage.js';
import { PermissionGrant, PolicyRule } from '../../models/permission.js';

// A revoked or expired grant must end the capability tokens issued for it.
// Before this fix /perm/validate only checked the token's signature and expiry,
// so a token stayed valid after its grant was revoked, until the token expired.

const SECRET = 'test-secret-key-for-jwt-32-chars!!';

const makeStorageMock = () => {
  const grants = new Map<string, PermissionGrant>();
  const rules = new Map<string, PolicyRule>();
  return {
    grants,
    storeGrant: jest.fn(async (grant: PermissionGrant) => { grants.set(grant.id, grant); }),
    getGrant: jest.fn(async (id: string) => grants.get(id) ?? null),
    getGrantsForSubject: jest.fn(async (subject: string) =>
      Array.from(grants.values()).filter(g => g.grantee === subject)
    ),
    revokeGrant: jest.fn(async (id: string) => {
      const g = grants.get(id);
      if (g) grants.set(id, { ...g, revokedAt: Date.now() });
    }),
    storePolicyRule: jest.fn(async (rule: PolicyRule) => { rules.set(rule.id, rule); }),
    removePolicyRule: jest.fn(async (id: string) => { rules.delete(id); }),
    listPolicyRules: jest.fn(async () => Array.from(rules.values())),
  };
};

const request = {
  grantor: 'did:atp:alice',
  grantee: 'did:atp:bob',
  scopes: ['read' as const],
  resource: 'did:atp:resource1',
};

describe('capability tokens follow their grant', () => {
  let storage: ReturnType<typeof makeStorageMock>;
  let service: PermissionService;

  beforeEach(() => {
    storage = makeStorageMock();
    service = new PermissionService(storage as any, SECRET);
  });

  it('accepts a token while its grant is active', async () => {
    const { token } = await service.grantPermission(request);
    const result = await service.validateToken(token!);
    expect(result.valid).toBe(true);
  });

  it('links the token to the stored grant and returns the grant id', async () => {
    const result = await service.grantPermission(request);
    const stored = Array.from(storage.grants.values());
    expect(stored).toHaveLength(1);
    expect(result.grantId).toBe(stored[0].id);
    const decoded = jwt.decode(result.token!) as any;
    expect(decoded.grantId).toBe(stored[0].id);
  });

  it('refuses the token once its grant is revoked', async () => {
    const { token } = await service.grantPermission(request);
    const [grantId] = Array.from(storage.grants.keys());
    await service.revokePermission(grantId, 'did:atp:alice');
    const result = await service.validateToken(token!);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Grant revoked');
  });

  it('refuses the token once its grant has expired', async () => {
    const { token } = await service.grantPermission(request);
    const [grantId] = Array.from(storage.grants.keys());
    const g = storage.grants.get(grantId)!;
    storage.grants.set(grantId, { ...g, expiresAt: Date.now() - 1000 });
    const result = await service.validateToken(token!);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Grant expired');
  });

  it('refuses the token when its grant no longer exists', async () => {
    const { token } = await service.grantPermission(request);
    const [grantId] = Array.from(storage.grants.keys());
    storage.grants.delete(grantId);
    const result = await service.validateToken(token!);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Grant not found');
  });

  it('refuses a correctly signed token that names no grant', async () => {
    const now = Math.floor(Date.now() / 1000);
    const legacy = jwt.sign(
      { id: 'legacy', scopes: ['read'], iat: now, exp: now + 3600 },
      SECRET,
      { algorithm: 'HS256', issuer: 'did:atp:alice', subject: 'did:atp:bob', audience: 'atp:services' }
    );
    const result = await service.validateToken(legacy);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Token is not linked to a grant');
  });

  it('refuses a token whose subject is not the grant holder', async () => {
    await service.grantPermission(request);
    const [grantId] = Array.from(storage.grants.keys());
    const now = Math.floor(Date.now() / 1000);
    const other = jwt.sign(
      { id: 'x', grantId, scopes: ['read'], iat: now, exp: now + 3600 },
      SECRET,
      { algorithm: 'HS256', issuer: 'did:atp:alice', subject: 'did:atp:mallory', audience: 'atp:services' }
    );
    const result = await service.validateToken(other);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Token subject does not match grant');
  });

  it('refuses a token made for another audience', async () => {
    await service.grantPermission(request);
    const [grantId] = Array.from(storage.grants.keys());
    const now = Math.floor(Date.now() / 1000);
    const svc = jwt.sign(
      { id: 'x', grantId, scopes: ['read'], iat: now, exp: now + 3600 },
      SECRET,
      { algorithm: 'HS256', issuer: 'did:atp:alice', subject: 'did:atp:bob', audience: 'atp:other' }
    );
    const result = await service.validateToken(svc);
    expect(result.valid).toBe(false);
  });

  it('refuses the token if the grant lookup fails', async () => {
    const { token } = await service.grantPermission(request);
    storage.getGrant.mockImplementation(async () => { throw new Error('db down'); });
    const result = await service.validateToken(token!);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Grant lookup failed');
  });
});

describe('grant storage', () => {
  const makeStorage = () => {
    const query = jest.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] as any[] }));
    const s = Object.create(StorageService.prototype) as StorageService;
    (s as any).db = { query };
    return { s, query };
  };
  const row = (extra: Record<string, unknown>) => ({
    id: '6c1f0b62-5c0e-4a8a-9b0a-0c6b6f3a1d11',
    subject_did: 'did:atp:bob',
    resource: 'r',
    action: 'read',
    granted_by: 'did:atp:alice',
    granted_at: '2026-12-01T00:00:00Z',
    expires_at: null,
    ...extra,
  });

  it('stores the grant under the id that goes into the token', async () => {
    const { s, query } = makeStorage();
    await s.storeGrant({ id: 'grant-123', grantor: 'a', grantee: 'b', scopes: ['read'], createdAt: Date.now() });
    expect(query.mock.calls[0][1]![0]).toBe('grant-123');
    expect(query.mock.calls[0][0]).toMatch(/\(id, subject_did/);
  });

  it('reports no revocation time for an active grant', async () => {
    const { s, query } = makeStorage();
    query.mockImplementation(async () => ({ rows: [row({ status: 'active', revoked_at: null })] }));
    const g = await s.getGrant('x');
    expect(g!.revokedAt).toBeUndefined();
  });

  it('reports the stored revocation time, the same on every read', async () => {
    const { s, query } = makeStorage();
    query.mockImplementation(async () => ({ rows: [row({ status: 'revoked', revoked_at: '2026-12-10T12:00:00Z' })] }));
    const first = await s.getGrant('x');
    await new Promise(r => setTimeout(r, 5));
    const second = await s.getGrant('x');
    expect(first!.revokedAt).toBe(Date.parse('2026-12-10T12:00:00Z'));
    expect(second!.revokedAt).toBe(first!.revokedAt);
  });

  it('still reads an old revoked row with no time as revoked, not as revoked now', async () => {
    const { s, query } = makeStorage();
    query.mockImplementation(async () => ({ rows: [row({ status: 'revoked', revoked_at: null })] }));
    const g = await s.getGrant('x');
    expect(g!.revokedAt).toBe(Date.parse('2026-12-01T00:00:00Z'));
  });

  it('keeps the first revocation time when a grant is revoked twice', async () => {
    const { s, query } = makeStorage();
    await s.revokeGrant('x');
    expect(query.mock.calls[0][0]).toMatch(/COALESCE\(revoked_at, NOW\(\)\)/);
  });
});
