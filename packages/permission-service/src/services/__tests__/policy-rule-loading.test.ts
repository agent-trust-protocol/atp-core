import { PermissionService, noAllowRuleWarning } from '../permission.js';
import { PermissionGrant, PolicyRule } from '../../models/permission.js';

// The policies that scripts/db/init-db.sql seeds are stored in a shape the rule
// engine does not read: they have no condition, so they can never match. A
// fresh install therefore denies every /perm/check until an operator adds an
// allow rule. That default is kept; these tests pin that it is reported.

const SECRET = 'test-secret-key-for-jwt-32-chars!!';

// What storage.listPolicyRules() returns for the three seeded rows.
const seeded: PolicyRule[] = [
  { id: 'atp:policy:public-read', name: 'Public Read Access', condition: '', effect: 'allow', priority: 0, active: true },
  { id: 'atp:policy:verified-write', name: 'Verified Write Access', condition: '', effect: 'allow', priority: 0, active: true },
  { id: 'atp:policy:admin-full', name: 'Full Admin Access', condition: '   ', effect: 'allow', priority: 0, active: true },
];
const allowAll: PolicyRule = { id: 'allow-granted', name: 'Allow granted', condition: 'true', effect: 'allow', priority: 1, active: true };
const denyBob: PolicyRule = { id: 'deny-bob', name: 'Deny bob', condition: "subject == 'did:atp:bob'", effect: 'deny', priority: 9, active: true };

const makeService = (stored: PolicyRule[]) => {
  const grants = new Map<string, PermissionGrant>();
  const storage = {
    storeGrant: jest.fn(async (g: PermissionGrant) => { grants.set(g.id, g); }),
    getGrant: jest.fn(async (id: string) => grants.get(id) ?? null),
    getGrantsForSubject: jest.fn(async (s: string) => Array.from(grants.values()).filter(g => g.grantee === s)),
    revokeGrant: jest.fn(),
    storePolicyRule: jest.fn(),
    removePolicyRule: jest.fn(),
    listPolicyRules: jest.fn(async () => stored),
  };
  return new PermissionService(storage as any, SECRET);
};
const grantRead = (service: PermissionService) =>
  service.grantPermission({ grantor: 'did:atp:alice', grantee: 'did:atp:bob', scopes: ['read'], resource: 'did:atp:resource1' });
const check = (service: PermissionService) =>
  service.checkPermission({ subject: 'did:atp:bob', action: 'read', resource: 'did:atp:resource1' });

describe('loading stored policy rules', () => {
  it('skips rules that have no condition and names them', async () => {
    const service = makeService([...seeded, allowAll]);
    const summary = await service.loadPolicyRules();
    expect(summary.loaded).toBe(1);
    expect(summary.allowRules).toBe(1);
    expect(summary.skipped).toEqual(['atp:policy:public-read', 'atp:policy:verified-write', 'atp:policy:admin-full']);
  });

  it('still denies every check when only the seeded rows exist', async () => {
    const service = makeService(seeded);
    const summary = await service.loadPolicyRules();
    await grantRead(service);
    expect(summary.loaded).toBe(0);
    expect(summary.allowRules).toBe(0);
    expect((await check(service)).allowed).toBe(false);
  });

  it('allows a granted action once a usable allow rule is stored', async () => {
    const service = makeService([...seeded, allowAll]);
    await service.loadPolicyRules();
    await grantRead(service);
    expect((await check(service)).allowed).toBe(true);
  });

  it('does not count deny rules or inactive rules as allow rules', async () => {
    const service = makeService([denyBob, { ...allowAll, active: false }]);
    const summary = await service.loadPolicyRules();
    expect(summary.loaded).toBe(2);
    expect(summary.allowRules).toBe(0);
  });
});

describe('startup warning', () => {
  it('warns when no usable allow rule is loaded, and names the skipped rows', () => {
    const text = noAllowRuleWarning({ loaded: 0, allowRules: 0, skipped: ['atp:policy:public-read'] });
    expect(text).toMatch(/every \/perm\/check request will be denied/);
    expect(text).toMatch(/POST \/perm\/policy\/rules/);
    expect(text).toMatch(/atp:policy:public-read/);
  });

  it('says nothing when an allow rule is loaded', () => {
    expect(noAllowRuleWarning({ loaded: 1, allowRules: 1, skipped: [] })).toBeNull();
  });

  it('still reports skipped rows when an allow rule is loaded', () => {
    const text = noAllowRuleWarning({ loaded: 1, allowRules: 1, skipped: ['atp:policy:admin-full'] });
    expect(text).toMatch(/atp:policy:admin-full/);
    expect(text).not.toMatch(/will be denied/);
  });
});
