/**
 * Status-list replay window.
 *
 * The draft sets no freshness rule for status lists, so a relying party that
 * keeps the draft's defaults accepts any genuine list that has not passed its
 * own `validUntil`. An old list with a bit still clear can therefore hide a
 * revocation or suspension until that list expires. The issuer's list lifetime
 * is what bounds the window, so it is kept short by default and configurable.
 */
import { InMemoryHybridTrustStore } from '../../services/hybrid-trust-store.js';
import { loadHybridTrustEnv } from '../../services/hybrid-trust-env.js';
import { TrustCredentialService, DEFAULT_STATUS_LIST_TTL_SECONDS } from '../../services/trust-credential.js';
import { createHybridTrustModule } from '../hybrid-trust.js';

type Json = Record<string, any>;
const BASE = 'https://core-issuer.test.example/vc/trust';
const ENV = {
  ATP_VC_SERVICE_JWT_SECRET: 'synthetic-test-jwt-secret-0123456789abcdef',
  ATP_TRUST_PUBLIC_BASE_URL: BASE,
  ATP_TRUST_ISSUER_DOMAIN: 'core-issuer.test.example',
  ATP_TRUST_ISSUER_PATH: 'trust',
  ATP_TRUST_ISSUER_ED25519_SECRET_HEX: '11'.repeat(32),
  ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: '22'.repeat(32),
  TRQP_ENDPOINT_URL: 'http://127.0.0.1:1',
  TRQP_AUTHORITY_ID: 'did:example:test-authority',
};
const T0 = new Date('2026-12-14T12:00:00Z').getTime();

async function setup(extraEnv: Record<string, string> = {}) {
  let clock = T0;
  const env = (await loadHybridTrustEnv({ ...ENV, ...extraEnv }))!;
  const store = new InMemoryHybridTrustStore();
  const mod = createHybridTrustModule({ ...env, isAuthorizedIssuer: () => true, store, now: () => new Date(clock), audit: () => undefined });
  return { env, store, mod, at: (ms: number) => { clock = T0 + ms; } };
}

const lifetimeSeconds = (list: Json) => (Date.parse(list.validUntil) - Date.parse(list.validFrom)) / 1000;

describe('status list replay window', () => {
  it('the issuer signs status lists valid for 10 minutes by default', async () => {
    expect(DEFAULT_STATUS_LIST_TTL_SECONDS).toBe(600);
    const { mod } = await setup();
    expect(lifetimeSeconds(await mod.currentStatusList())).toBe(600);
    expect(lifetimeSeconds(await mod.currentSuspensionList())).toBe(600);
  });

  it('re-signs a served list once it is past half its lifetime, so a served list always has time left', async () => {
    const { mod, at } = await setup();
    const first = await mod.currentStatusList();
    at(4 * 60_000);
    expect(await mod.currentStatusList()).toBe(first);
    at(5 * 60_000 + 1);
    const second = await mod.currentStatusList();
    expect(second.validFrom).not.toBe(first.validFrom);
  });

  it('a list captured before a revocation stops working 10 minutes after it was signed', async () => {
    const { env, store, mod } = await setup();
    // Issue through the module's own service, at T0.
    const listUrl = mod.statusListUrl;
    const suspensionUrl = mod.suspensionListUrl;
    const allocation = await store.allocate('urn:uuid:r1', listUrl, 131072);
    const cred = await mod.service.issueTrustCredential({
      id: 'urn:uuid:r1', subjectDid: 'did:atp:agents.example:a', trustLevel: 'verified', issuer: env.issuer,
      status: { statusListCredential: listUrl, statusListIndex: allocation.statusIndex },
      suspension: { statusListCredential: suspensionUrl, statusListIndex: allocation.statusIndex },
    });
    const capturedClearList = await mod.currentStatusList();
    const suspensionList = await mod.currentSuspensionList();
    // A relying party that keeps the draft defaults, fed the captured list by an attacker.
    const verifierAt = (ms: number) => new TrustCredentialService(null, {
      resolveDid: (d) => (d === env.issuer.did ? env.issuerDidDocument : undefined),
      fetchStatusList: (u) => (u === listUrl ? capturedClearList : u === suspensionUrl ? suspensionList : undefined),
      isAuthorizedIssuer: () => true,
      now: () => new Date(T0 + ms),
    });
    await store.revoke('urn:uuid:r1', new Date(T0 + 60_000));
    expect((await verifierAt(9 * 60_000).verifyPresentedTrustCredential(cred)).valid).toBe(true);
    const later = await verifierAt(10 * 60_000 + 1000).verifyPresentedTrustCredential(cred);
    expect(later).toMatchObject({ valid: false, code: 'STATUS_LIST_INVALID' });
    expect(later.error).toMatch(/EXPIRED/);
  });

  it('ATP_TRUST_STATUS_LIST_TTL_SECONDS sets the lifetime, within 60 s to 24 h', async () => {
    const { env, mod } = await setup({ ATP_TRUST_STATUS_LIST_TTL_SECONDS: '120' });
    expect(env.statusListTtlSeconds).toBe(120);
    expect(lifetimeSeconds(await mod.currentStatusList())).toBe(120);
    for (const bad of ['0', '59', '86401', 'ten']) {
      await expect(loadHybridTrustEnv({ ...ENV, ATP_TRUST_STATUS_LIST_TTL_SECONDS: bad })).rejects.toThrow(/ATP_TRUST_STATUS_LIST_TTL_SECONDS/);
    }
  });
});
