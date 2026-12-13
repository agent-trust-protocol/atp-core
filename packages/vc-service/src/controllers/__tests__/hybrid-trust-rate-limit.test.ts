/** The trust routes are rate-limited per client address, before authentication. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createHybridTrustModule } from '../hybrid-trust.js';
import { InMemoryHybridTrustStore } from '../../services/hybrid-trust-store.js';
import { loadHybridTrustEnv } from '../../services/hybrid-trust-env.js';

describe('hybrid trust endpoints: rate limits', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/vc/trust`;
    const env = (await loadHybridTrustEnv({
      ATP_VC_SERVICE_JWT_SECRET: 'synthetic-test-jwt-secret-0123456789abcdef',
      ATP_TRUST_PUBLIC_BASE_URL: base,
      ATP_TRUST_ISSUER_DOMAIN: 'core-issuer.test.example',
      ATP_TRUST_ISSUER_ED25519_SECRET_HEX: '11'.repeat(32),
      ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: '22'.repeat(32),
      TRQP_ENDPOINT_URL: 'http://127.0.0.1:1',
      TRQP_AUTHORITY_ID: 'did:example:test-authority',
    }))!;
    const mod = createHybridTrustModule({ ...env, isAuthorizedIssuer: () => true, store: new InMemoryHybridTrustStore(), audit: () => undefined, rateLimitPerMinute: { verify: 3, public: 2 } });
    app.use('/vc/trust', mod.router);
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

  it('limits unauthenticated calls too: the fourth verify in a minute is refused with 429, not 401', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(`${base}/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  it('limits the public documents and says so in the body', async () => {
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 3; i++) { last = await fetch(`${base}/did.json`); statuses.push(last.status); }
    expect(statuses).toEqual([200, 200, 429]);
    expect(await last!.json()).toEqual({ success: false, error: 'rate_limited' });
  });

  it('keeps separate budgets per group of routes', async () => {
    // verify and public are exhausted above; issue has its own budget.
    expect((await fetch(`${base}/issue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
  });
});
