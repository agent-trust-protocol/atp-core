/**
 * Hybrid trust endpoints over real HTTP: authentication, issuance,
 * verification, revocation, and the public status list.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createHybridTrustModule, TRUST_SCOPE_ISSUE, TRUST_SCOPE_VERIFY, TRUST_SCOPE_REVOKE } from '../hybrid-trust.js';
import { InMemoryHybridTrustStore } from '../../services/hybrid-trust-store.js';
import { loadHybridTrustEnv } from '../../services/hybrid-trust-env.js';
import { verifyHybridCredential, HYBRID_SIGNATURE_PROPERTY } from '../../services/hybrid-credential.js';

type Json = Record<string, any>;
const SECRET = 'synthetic-test-jwt-secret-0123456789abcdef';
// Synthetic issuer secrets: fixed, public test values.
const ENV = {
  ATP_VC_SERVICE_JWT_SECRET: SECRET,
  ATP_TRUST_PUBLIC_BASE_URL: 'http://127.0.0.1:1/vc/trust',
  ATP_TRUST_ISSUER_DOMAIN: 'core-issuer.test.example',
  ATP_TRUST_ISSUER_PATH: 'trust',
  ATP_TRUST_ISSUER_ED25519_SECRET_HEX: '11'.repeat(32),
  ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: '22'.repeat(32),
  TRQP_ENDPOINT_URL: 'http://127.0.0.1:1',
  TRQP_AUTHORITY_ID: 'did:example:test-authority',
};
const token = (scopes: string[], secret = SECRET) => jwt.sign({ sub: 'test-caller', scopes }, secret, { algorithm: 'HS256', expiresIn: 60 });
const ALL = token([TRUST_SCOPE_ISSUE, TRUST_SCOPE_VERIFY, TRUST_SCOPE_REVOKE]);

describe('hybrid trust endpoints', () => {
  let server: Server;
  let base: string;
  let authorized = true;
  let mod: ReturnType<typeof createHybridTrustModule>;
  const audit: Json[] = [];

  const call = async (method: string, path: string, body?: unknown, bearer: string | null = ALL) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Json };
  };
  const issue = (over: Json = {}) => call('POST', '/issue', { subjectDid: 'did:atp:agents.test.example:billing', trustLevel: 'verified', trustScore: 4, claimsSource: 'trust_evaluation', ...over });

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/vc/trust`;
    const env = (await loadHybridTrustEnv({ ...ENV, ATP_TRUST_PUBLIC_BASE_URL: base }))!;
    mod = createHybridTrustModule({ ...env, isAuthorizedIssuer: () => authorized, store: new InMemoryHybridTrustStore(), audit: (e) => audit.push(e) });
    app.use('/vc/trust', mod.router);
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => { authorized = true; });

  describe('authentication', () => {
    it.each([['POST', '/issue'], ['POST', '/verify'], ['POST', '/revoke']])('%s %s requires a bearer token', async (method, path) => {
      expect((await call(method, path, {}, null)).status).toBe(401);
    });
    it('rejects a token signed with another secret', async () => {
      expect((await call('POST', '/verify', { credential: {} }, token([TRUST_SCOPE_VERIFY], 'another-secret-another-secret-another!'))).status).toBe(401);
    });
    it('rejects a token without the route scope', async () => {
      expect((await call('POST', '/issue', {}, token([TRUST_SCOPE_VERIFY]))).status).toBe(403);
      expect((await call('POST', '/revoke', {}, token([TRUST_SCOPE_ISSUE, TRUST_SCOPE_VERIFY]))).status).toBe(403);
    });
    it('serves the status list and issuer record without a token', async () => {
      const list = await call('GET', '/status/1', undefined, null);
      expect(list.status).toBe(200);
      expect(list.body.type).toContain('BitstringStatusListCredential');
      const issuer = await call('GET', '/issuer', undefined, null);
      expect(issuer.body.assertionMethod).toHaveLength(2);
      const suspension = await call('GET', '/status/1-suspension', undefined, null);
      expect(suspension.status).toBe(200);
      expect(suspension.body.credentialSubject.statusPurpose).toBe('suspension');
      expect((await call('GET', '/status/other', undefined, null)).status).toBe(404);
    });
  });

  describe('issuance', () => {
    it('issues a hybrid-secured credential with a status entry on this service', async () => {
      const { status, body } = await issue();
      expect(status).toBe(201);
      const c = body.data.credential;
      expect(c.proof.cryptosuite).toBe('eddsa-jcs-2022');
      expect(typeof c[HYBRID_SIGNATURE_PROPERTY]).toBe('string');
      expect(c.credentialStatus.map((e: Json) => [e.statusPurpose, e.statusListCredential])).toEqual([
        ['revocation', `${base}/status/1`],
        ['suspension', `${base}/status/1-suspension`],
      ]);
      expect(body.data.suspensionListCredential).toBe(`${base}/status/1-suspension`);
      expect(body.data.statusListIndex).toBeGreaterThanOrEqual(0);
      expect(body.data.statusListIndex).toBeLessThan(131072);
      expect(c.id).toBe(body.data.credentialId);
    });
    it('never accepts key material or unknown fields in the request', async () => {
      const r = await issue({ issuerPrivateKey: 'aa'.repeat(32) });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_request');
    });
    it('requires the source of the claims to be stated, and rejects any other source', async () => {
      expect((await issue({ claimsSource: undefined })).status).toBe(400);
      expect((await issue({ claimsSource: 'copied_from_previous_credential' })).status).toBe(400);
      expect((await issue({ claimsSource: 'issuer_record' })).status).toBe(201);
    });
    it('records issuance in the audit sink without claims or key material', async () => {
      audit.length = 0;
      await issue();
      const event = audit.find((e) => e.type === 'trust.issue')!;
      expect(event).toMatchObject({ by: 'test-caller', claimsSource: 'trust_evaluation' });
      expect(JSON.stringify(event)).not.toMatch(/trustLevel|verified|secret/i);
    });
  });

  describe('verification', () => {
    it('accepts a credential it issued, as an object and as JSON text', async () => {
      const c = (await issue()).body.data.credential;
      const r = await call('POST', '/verify', { credential: c });
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ valid: true, code: 'ACCEPT', trustLevel: 'verified', trustScore: 4 });
      expect((await call('POST', '/verify', { credential: JSON.stringify(c) })).body.data.valid).toBe(true);
    });
    it('reports a changed trust level or score as invalid, with HTTP 200', async () => {
      const c = (await issue()).body.data.credential;
      for (const edit of [(x: Json) => { x.credentialSubject.trustLevel = 'enterprise'; }, (x: Json) => { x.credentialSubject.trustScore = 5; }]) {
        const t = JSON.parse(JSON.stringify(c));
        edit(t);
        const r = await call('POST', '/verify', { credential: t });
        expect(r.status).toBe(200);
        expect(r.body.data).toMatchObject({ valid: false, code: 'BOTH_SIGNATURES_INVALID' });
        expect(r.body.data.trustLevel).toBeUndefined();
      }
    });
    it('rejects a credential missing either signature', async () => {
      const c = (await issue()).body.data.credential;
      const { [HYBRID_SIGNATURE_PROPERTY]: _j, ...noPq } = c;
      const { proof: _p, ...noEd } = c;
      expect((await call('POST', '/verify', { credential: noPq })).body.data.code).toBe('MISSING_HYBRID_SIGNATURE');
      expect((await call('POST', '/verify', { credential: noEd })).body.data.code).toBe('MISSING_DATA_INTEGRITY_PROOF');
    });
    it('fails closed when the trust registry does not authorize the issuer', async () => {
      const c = (await issue()).body.data.credential;
      authorized = false;
      expect((await call('POST', '/verify', { credential: c })).body.data.code).toBe('ISSUER_NOT_AUTHORIZED_TRQP');
    });
    it('rejects a malformed request body', async () => {
      expect((await call('POST', '/verify', { something: 1 })).status).toBe(400);
    });
  });

  describe('revocation', () => {
    it('issue, verify, revoke, verify again: the same path rejects the revoked credential', async () => {
      const issued = (await issue()).body.data;
      expect((await call('POST', '/verify', { credential: issued.credential })).body.data.code).toBe('ACCEPT');

      const revoked = await call('POST', '/revoke', { credentialId: issued.credentialId });
      expect(revoked.status).toBe(200);
      expect(revoked.body.data).toMatchObject({ revoked: true, statusListIndex: issued.statusListIndex });

      const after = await call('POST', '/verify', { credential: issued.credential });
      expect(after.body.data).toMatchObject({ valid: false, code: 'REVOKED' });
      expect(after.body.data.trustLevel).toBeUndefined();
    });
    it('does not affect other credentials, is idempotent, and 404s on an unknown id', async () => {
      const a = (await issue()).body.data;
      const b = (await issue()).body.data;
      const first = await call('POST', '/revoke', { credentialId: a.credentialId });
      const second = await call('POST', '/revoke', { credentialId: a.credentialId });
      expect(second.body.data.revokedAt).toBe(first.body.data.revokedAt);
      expect((await call('POST', '/verify', { credential: b.credential })).body.data.code).toBe('ACCEPT');
      expect((await call('POST', '/revoke', { credentialId: 'urn:uuid:does-not-exist' })).status).toBe(404);
    });
    it('the public status list is hybrid-secured and reflects the revocation', async () => {
      const list = (await call('GET', '/status/1', undefined, null)).body;
      const issuerDoc = (await call('GET', '/issuer', undefined, null)).body;
      const r = await verifyHybridCredential(list, 'BitstringStatusListCredential', { resolveDid: (d) => (d === issuerDoc.id ? issuerDoc : undefined), now: new Date() });
      expect(r.code).toBe('ACCEPT');
      expect(typeof list.validUntil).toBe('string');
    });
  });
});

describe('hybrid trust environment', () => {
  it('is off when nothing is configured, even if TRQP is configured for other uses', async () => {
    expect(await loadHybridTrustEnv({})).toBeNull();
    expect(await loadHybridTrustEnv({ TRQP_ENDPOINT_URL: 'https://registry.test.example', TRQP_AUTHORITY_ID: 'did:example:a' })).toBeNull();
  });
  it('refuses a partial or malformed configuration', async () => {
    await expect(loadHybridTrustEnv({ ATP_VC_SERVICE_JWT_SECRET: SECRET })).rejects.toThrow(/Invalid hybrid trust configuration/);
    await expect(loadHybridTrustEnv({ ...ENV, ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: 'abc' })).rejects.toThrow(/32 bytes of hex/);
    await expect(loadHybridTrustEnv({ ...ENV, ATP_VC_SERVICE_JWT_SECRET: 'short' })).rejects.toThrow();
  });
  it('derives a path-type did:atp carrying both key fingerprints', async () => {
    const env = (await loadHybridTrustEnv(ENV))!;
    expect(env.issuer.did).toMatch(/^did:atp:core-issuer\.test\.example:trust:e1_[A-Za-z0-9_-]{43}:pq1_[A-Za-z0-9_-]{43}$/);
    expect(env.issuerDidDocument.assertionMethod).toEqual([env.issuer.ed25519VerificationMethod, env.issuer.mlDsa65VerificationMethod]);
    expect(env.requireStatusListExpiry).toBe(false);
  });
});
