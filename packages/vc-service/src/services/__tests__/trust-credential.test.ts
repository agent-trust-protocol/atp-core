/**
 * AtpTrustCredential: hybrid issuance, present-side verification, and policy gating.
 *
 *   - a trust credential and its status list are issued with BOTH an Ed25519
 *     Data Integrity proof and an ML-DSA-65 JWS (w3c-cg/atp PR #15);
 *   - a relying party verifies a *presented* one only through the hybrid
 *     verifier; there is no single-signature route; and
 *   - the verified credential drives the existing PolicyEvaluator unchanged.
 */
import { randomUUID } from 'crypto';
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { buildAtpV2Did } from '@atpdeveloper/did-atp';
import { PolicyEvaluator } from '@atp/shared';
import { CredentialService } from '../credential.js';
import {
  TrustCredentialService,
  ATP_TRUST_CREDENTIAL_TYPE,
  ATP_TRUST_CREDENTIAL_SCHEMA,
  DEFAULT_TRUST_CREDENTIAL_TTL_SECONDS,
  type HybridTrustConfig,
} from '../trust-credential.js';
import { hybridIssuerVerificationMethods, signHybridCredential, buildStatusListCredential, HYBRID_SIGNATURE_PROPERTY, type HybridIssuerKeys } from '../hybrid-credential.js';
import type { VerifiableCredential, CredentialSchema } from '../../models/credential.js';

const SUBJECT_DID = 'did:atp:agent-42';
const LIST_URL = 'https://trust-authority.example/status/1';
const SUSPENSION_URL = 'https://trust-authority.example/status/1-suspension';
const NOW = new Date('2026-12-03T00:00:00Z');
const ISSUER_DID = 'did:atp:trust-authority'; // used by the policy-gating tests below
type Json = Record<string, any>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const makeStorageMock = () => {
  const schemas = new Map<string, CredentialSchema>();
  return {
    storeCredential: jest.fn(async () => undefined),
    getCredential: jest.fn(async () => null),
    revokeCredential: jest.fn(async () => undefined),
    isCredentialRevoked: jest.fn(async () => false),
    storeSchema: jest.fn(async (s: CredentialSchema) => { schemas.set(s.id, s); }),
    getSchema: jest.fn(async (id: string) => schemas.get(id) ?? null),
    getSchemaByName: jest.fn(async (name: string) =>
      Array.from(schemas.values()).find(s => s.name === name) ?? null),
    listSchemas: jest.fn(async () => Array.from(schemas.values())),
  };
};

// Synthetic issuer: keys derived from public labels, never real secrets.
async function makeIssuer(label: string, domain = 'trust-authority.example') {
  const edSecret = sha256(new TextEncoder().encode(`SYNTHETIC ed25519 ${label}`));
  const edPublic = await ed25519.getPublicKeyAsync(edSecret);
  const pq = ml_dsa65.keygen(sha256(new TextEncoder().encode(`SYNTHETIC ml-dsa-65 ${label}`)));
  const did = buildAtpV2Did(domain, ['trust'], edPublic, pq.publicKey);
  const m = hybridIssuerVerificationMethods(did, edPublic, pq.publicKey);
  const keys: HybridIssuerKeys = { did, ed25519SecretKey: edSecret, mlDsa65SecretKey: pq.secretKey, ed25519VerificationMethod: m.ed25519VerificationMethod, mlDsa65VerificationMethod: m.mlDsa65VerificationMethod };
  const didDocument: Json = { '@context': ['https://www.w3.org/ns/did/v1'], id: did, verificationMethod: m.verificationMethod, assertionMethod: m.assertionMethod };
  return { keys, didDocument };
}

describe('TrustCredentialService: hybrid issuance and verification', () => {
  let issuer: Awaited<ReturnType<typeof makeIssuer>>;
  let storage: ReturnType<typeof makeStorageMock>;
  let lists: Record<string, unknown>;
  let dids: Record<string, Json>;
  let config: HybridTrustConfig;
  let trust: TrustCredentialService;
  const status = { statusListCredential: LIST_URL, statusListIndex: 17 };
  const suspension = { statusListCredential: SUSPENSION_URL, statusListIndex: 17 };

  beforeAll(async () => {
    issuer = await makeIssuer('authority');
  });

  beforeEach(async () => {
    storage = makeStorageMock();
    lists = {};
    dids = { [issuer.keys.did]: issuer.didDocument };
    config = { resolveDid: (d) => dids[d], fetchStatusList: (u) => lists[u], isAuthorizedIssuer: (d) => d === issuer.keys.did, now: () => NOW };
    trust = new TrustCredentialService(new CredentialService(storage as any), config);
    lists[LIST_URL] = await trust.issueStatusList({ id: LIST_URL, issuer: issuer.keys });
    lists[SUSPENSION_URL] = await trust.issueStatusList({ id: SUSPENSION_URL, issuer: issuer.keys, statusPurpose: 'suspension' });
  });

  const issue = (over: Json = {}) => trust.issueTrustCredential({ subjectDid: SUBJECT_DID, trustLevel: 'verified', trustScore: 3.5, issuer: issuer.keys, status, suspension, ...over } as any);

  it('issues a credential carrying the trust claims and BOTH signatures', async () => {
    const cred: Json = await issue();
    expect(cred.type).toEqual(['VerifiableCredential', ATP_TRUST_CREDENTIAL_TYPE]);
    expect(cred.issuer).toBe(issuer.keys.did);
    expect(cred.credentialSubject).toMatchObject({ id: SUBJECT_DID, trustLevel: 'verified', trustScore: 3.5 });
    expect(cred.proof.cryptosuite).toBe('eddsa-jcs-2022');
    expect(cred.proof.verificationMethod).toBe(issuer.keys.ed25519VerificationMethod);
    expect(cred[HYBRID_SIGNATURE_PROPERTY]).toMatch(/^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+$/);
    expect(cred.credentialStatus).toMatchObject([
      { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '17', statusListCredential: LIST_URL },
      { type: 'BitstringStatusListEntry', statusPurpose: 'suspension', statusListIndex: '17', statusListCredential: SUSPENSION_URL },
    ]);
  });

  it('ALWAYS sets validUntil, defaulting the window when none is supplied', async () => {
    const cred: Json = await issue();
    expect(Date.parse(cred.validUntil) - NOW.getTime()).toBe(DEFAULT_TRUST_CREDENTIAL_TTL_SECONDS * 1000);
    const short: Json = await issue({ expiresInSeconds: 3600 });
    expect(Date.parse(short.validUntil) - NOW.getTime()).toBe(3600_000);
  });

  it('auto-registers the trust-credential schema exactly once', async () => {
    await issue();
    await issue();
    expect(storage.storeSchema).toHaveBeenCalledTimes(1);
    expect(await storage.getSchema(ATP_TRUST_CREDENTIAL_SCHEMA.id)).not.toBeNull();
  });

  it('rejects issuance without a subject, trust level, both keys, or a status entry', async () => {
    await expect(issue({ subjectDid: '' })).rejects.toThrow(/subjectDid/);
    await expect(issue({ trustLevel: '' })).rejects.toThrow(/trustLevel/);
    await expect(issue({ issuer: { ...issuer.keys, mlDsa65SecretKey: undefined } })).rejects.toThrow(/mlDsa65SecretKey/);
    await expect(issue({ status: undefined })).rejects.toThrow(/status/);
  });

  it('refuses the removed single-key issuance shape with a migration message', async () => {
    await expect(trust.issueTrustCredential({ subjectDid: SUBJECT_DID, trustLevel: 'basic', issuerDid: 'did:atp:x', issuerPrivateKey: 'a'.repeat(64) } as any))
      .rejects.toThrow(/Single-key trust credential issuance was removed/);
  });

  it('verifies its own credential and returns the asserted trust', async () => {
    const issued = await issue();
    if (process.env.ATP_PR15_EMIT_DIR) {
      // Written for an external verifier to check (see fixtures/pr15-hybrid/README.md).
      const { mkdirSync, writeFileSync } = await import('fs');
      const dir = `${process.env.ATP_PR15_EMIT_DIR}/service`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/atp-trust-credential.json`, JSON.stringify(issued, null, 2));
      writeFileSync(`${dir}/atp-status-list.json`, JSON.stringify(lists[LIST_URL], null, 2));
      writeFileSync(`${dir}/atp-did-document.json`, JSON.stringify(issuer.didDocument, null, 2));
    }
    const res = await trust.verifyPresentedTrustCredential(issued);
    expect(res).toEqual({ valid: true, trustLevel: 'verified', trustScore: 3.5, subject: SUBJECT_DID, issuer: issuer.keys.did });
  });

  it('verifies the same credential presented as JSON text, and rejects duplicate member names', async () => {
    const text = JSON.stringify(await issue());
    expect((await trust.verifyPresentedTrustCredential(text)).valid).toBe(true);
    const dup = text.replace('"trustLevel":"verified"', '"trustLevel":"basic","trustLevel":"verified"');
    expect((await trust.verifyPresentedTrustCredential(dup)).code).toBe('DUPLICATE_MEMBER_NAME');
  });

  it('rejects changed content', async () => {
    const cred: Json = clone(await issue());
    cred.credentialSubject.trustLevel = 'enterprise';
    const res = await trust.verifyPresentedTrustCredential(cred);
    expect(res.valid).toBe(false);
    expect(res.code).toBe('BOTH_SIGNATURES_INVALID');
    expect(res.trustLevel).toBeUndefined();
  });

  it('rejects a credential with either signature missing', async () => {
    const noPq: Json = clone(await issue());
    delete noPq[HYBRID_SIGNATURE_PROPERTY];
    expect((await trust.verifyPresentedTrustCredential(noPq)).code).toBe('MISSING_HYBRID_SIGNATURE');
    const noEd: Json = clone(await issue());
    delete noEd.proof;
    expect((await trust.verifyPresentedTrustCredential(noEd)).code).toBe('MISSING_DATA_INTEGRITY_PROOF');
  });

  it('rejects a legacy single-signature trust credential and never calls CredentialService.verifyCredential', async () => {
    const legacyVerify = jest.fn(async () => ({ valid: true, checks: {} }));
    const t = new TrustCredentialService({ verifyCredential: legacyVerify, getSchema: async () => ATP_TRUST_CREDENTIAL_SCHEMA } as unknown as CredentialService, config);
    const legacy = {
      '@context': ['https://www.w3.org/2018/credentials/v1'], id: `urn:uuid:${randomUUID()}`,
      type: ['VerifiableCredential', ATP_TRUST_CREDENTIAL_TYPE], issuer: issuer.keys.did, issuanceDate: NOW.toISOString(),
      credentialSubject: { id: SUBJECT_DID, trustLevel: 'enterprise', evaluatedAt: NOW.toISOString() },
      proof: { type: 'Ed25519Signature2020', created: NOW.toISOString(), verificationMethod: `${issuer.keys.did}#key-1`, proofPurpose: 'assertionMethod', proofValue: 'sig' },
    };
    const res = await t.verifyPresentedTrustCredential(legacy);
    expect(res.valid).toBe(false);
    expect(res.code).toBe('MISSING_HYBRID_SIGNATURE');
    expect(legacyVerify).not.toHaveBeenCalled();
  });

  it('fails closed when hybrid verification is not configured', async () => {
    const unconfigured = new TrustCredentialService(new CredentialService(storage as any));
    const res = await unconfigured.verifyPresentedTrustCredential(await issue());
    expect(res).toMatchObject({ valid: false, code: 'HYBRID_NOT_CONFIGURED' });
  });

  it('rejects a credential that is not an AtpTrustCredential', async () => {
    const res = await trust.verifyPresentedTrustCredential({ type: ['VerifiableCredential', 'EmployeeCredential'] });
    expect(res).toMatchObject({ valid: false, code: 'NOT_A_TRUST_CREDENTIAL' });
  });

  it('rejects a changed trust score', async () => {
    const cred: Json = clone(await issue());
    cred.credentialSubject.trustScore = 5;
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('BOTH_SIGNATURES_INVALID');
  });

  it('rejects when either signing key has left the issuer assertionMethod', async () => {
    const cred = await issue();
    dids[issuer.keys.did] = { ...issuer.didDocument, assertionMethod: [issuer.keys.ed25519VerificationMethod] };
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('MLDSA_KEY_NOT_IN_ASSERTION_METHOD');
    dids[issuer.keys.did] = { ...issuer.didDocument, assertionMethod: [issuer.keys.mlDsa65VerificationMethod] };
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('ED25519_KEY_NOT_IN_ASSERTION_METHOD');
  });

  it('rejects when the referenced status list is missing either signature', async () => {
    const cred = await issue();
    const good = clone(lists[LIST_URL]) as Json;

    const noPq = clone(good);
    delete noPq[HYBRID_SIGNATURE_PROPERTY];
    lists[LIST_URL] = noPq;
    let res = await trust.verifyPresentedTrustCredential(cred);
    expect([res.code, res.error]).toEqual(['STATUS_LIST_INVALID', 'STATUS_LIST_INVALID: MISSING_HYBRID_SIGNATURE']);

    const noEd = clone(good);
    delete noEd.proof;
    lists[LIST_URL] = noEd;
    res = await trust.verifyPresentedTrustCredential(cred);
    expect([res.code, res.error]).toEqual(['STATUS_LIST_INVALID', 'STATUS_LIST_INVALID: MISSING_DATA_INTEGRITY_PROOF']);
  });

  it('rejects a status list whose content was changed', async () => {
    const cred = await issue();
    const changed = clone(lists[LIST_URL]) as Json;
    changed.validUntil = '2099-01-01T00:00:00Z';
    lists[LIST_URL] = changed;
    expect((await trust.verifyPresentedTrustCredential(cred)).error).toBe('STATUS_LIST_INVALID: BOTH_SIGNATURES_INVALID');
  });

  it('rejects an issuer that is not TRQP-authorized', async () => {
    const cred = await issue();
    config.isAuthorizedIssuer = () => false;
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('ISSUER_NOT_AUTHORIZED_TRQP');
  });

  it('rejects a revoked credential', async () => {
    const cred = await issue();
    lists[LIST_URL] = await trust.issueStatusList({ id: LIST_URL, issuer: issuer.keys, revokedIndexes: [17] });
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('REVOKED');
  });

  it('reports a suspended credential as not valid, and valid again once the bit is cleared', async () => {
    const cred = await issue();
    lists[SUSPENSION_URL] = await trust.issueStatusList({ id: SUSPENSION_URL, issuer: issuer.keys, statusPurpose: 'suspension', revokedIndexes: [17] });
    expect(await trust.verifyPresentedTrustCredential(cred)).toMatchObject({ valid: false, code: 'CREDENTIAL_SUSPENDED' });
    lists[SUSPENSION_URL] = await trust.issueStatusList({ id: SUSPENSION_URL, issuer: issuer.keys, statusPurpose: 'suspension' });
    expect((await trust.verifyPresentedTrustCredential(cred)).valid).toBe(true);
  });

  it('requires the suspension list as well as the revocation list', async () => {
    const cred = await issue();
    delete lists[SUSPENSION_URL];
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('STATUS_LIST_UNAVAILABLE');
  });

  it('refuses to issue without a suspension location', async () => {
    await expect(issue({ suspension: undefined })).rejects.toThrow(/suspension\.statusListCredential/);
  });

  it('rejects when the status list is unavailable or from another issuer', async () => {
    const cred = await issue();
    delete lists[LIST_URL];
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('STATUS_LIST_UNAVAILABLE');

    const other = await makeIssuer('other', 'other.example');
    dids[other.keys.did] = other.didDocument;
    lists[LIST_URL] = await trust.issueStatusList({ id: LIST_URL, issuer: other.keys });
    expect((await trust.verifyPresentedTrustCredential(cred)).code).toBe('STATUS_LIST_ISSUER_MISMATCH');
  });

  it('rejects a status list whose own validUntil has passed', async () => {
    const cred = await issue();
    const later = new TrustCredentialService(null, { ...config, now: () => new Date(NOW.getTime() + 25 * 3600_000) });
    expect((await later.verifyPresentedTrustCredential(cred)).error).toBe('STATUS_LIST_INVALID: EXPIRED');
  });

  it('tolerates a validFrom up to 60 seconds ahead by default, never past validUntil, and can be made strict', async () => {
    const cred = await issue({ expiresInSeconds: 3600 });
    const at = (ms: number, over: Partial<HybridTrustConfig> = {}) =>
      new TrustCredentialService(null, { ...config, now: () => new Date(NOW.getTime() + ms), ...over }).verifyPresentedTrustCredential(cred);
    expect((await at(-30_000)).valid).toBe(true); // verifier clock 30s behind the issuer
    expect((await at(-90_000)).code).toBe('NOT_YET_VALID');
    expect((await at(-30_000, { notBeforeSkewSeconds: 0 })).code).toBe('NOT_YET_VALID');
    expect((await at(3600_000 + 1000)).code).toBe('EXPIRED'); // no tolerance on expiry
  });

  it('rejects an expired trust credential', async () => {
    const cred = await issue({ expiresInSeconds: 60 });
    const later = new TrustCredentialService(null, { ...config, now: () => new Date(NOW.getTime() + 120_000) });
    expect((await later.verifyPresentedTrustCredential(cred)).code).toBe('EXPIRED');
  });

  it('maps a VC 2.0 trust credential for the policy evaluator', async () => {
    const cred: Json = await issue();
    const info = trust.toVerifiableCredentialInfo(cred);
    expect(info).toMatchObject({ issuer: issuer.keys.did, issuanceDate: cred.validFrom, expirationDate: cred.validUntil, isExpired: false, isRevoked: false });
  });
});

/**
 * OPT-IN freshness rules. These are NOT requirements of ATP PR #15: the draft
 * sets no expiry, maximum age or version for status lists. They are off by
 * default and exist to stop an old, genuine list being replayed to hide a
 * revocation.
 */
describe('TrustCredentialService: opt-in status-list freshness (beyond ATP PR #15)', () => {
  const status = { statusListCredential: LIST_URL, statusListIndex: 17 };
  const suspension = { statusListCredential: SUSPENSION_URL, statusListIndex: 17 };
  let issuer: Awaited<ReturnType<typeof makeIssuer>>;
  let base: HybridTrustConfig;
  let lists: Record<string, unknown>;
  let cred: Json;
  /** A genuine hybrid-secured list with no validUntil, as the draft permits. */
  let listWithoutExpiry: Json;

  beforeAll(async () => {
    issuer = await makeIssuer('authority');
    lists = {};
    base = { resolveDid: (d) => (d === issuer.keys.did ? issuer.didDocument : undefined), fetchStatusList: (u) => lists[u], isAuthorizedIssuer: () => true, now: () => NOW };
    const trust = new TrustCredentialService(null, base);
    cred = await trust.issueTrustCredential({ subjectDid: SUBJECT_DID, trustLevel: 'verified', issuer: issuer.keys, status, suspension });
    // A current suspension list, so these tests isolate the revocation list's freshness.
    lists[SUSPENSION_URL] = await trust.issueStatusList({ id: SUSPENSION_URL, issuer: issuer.keys, statusPurpose: 'suspension' });
    listWithoutExpiry = await signHybridCredential(
      buildStatusListCredential({ id: LIST_URL, issuer: issuer.keys.did, validFrom: '2026-11-01T00:00:00Z' }),
      'BitstringStatusListCredential', issuer.keys);
  });

  it('default (PR #15 as written): an old list with no validUntil is accepted', async () => {
    lists[LIST_URL] = listWithoutExpiry;
    expect((await new TrustCredentialService(null, base).verifyPresentedTrustCredential(cred)).valid).toBe(true);
  });

  it('requireStatusListExpiry: a list with no validUntil is rejected', async () => {
    lists[LIST_URL] = listWithoutExpiry;
    const t = new TrustCredentialService(null, { ...base, requireStatusListExpiry: true });
    expect((await t.verifyPresentedTrustCredential(cred)).code).toBe('STATUS_LIST_NO_EXPIRY');
  });

  it('maxStatusListAgeSeconds: a list older than the limit is rejected, a recent one accepted', async () => {
    lists[LIST_URL] = listWithoutExpiry; // validFrom is 32 days before NOW
    const t = new TrustCredentialService(null, { ...base, maxStatusListAgeSeconds: 86400 });
    expect((await t.verifyPresentedTrustCredential(cred)).code).toBe('STATUS_LIST_TOO_OLD');
    lists[LIST_URL] = await t.issueStatusList({ id: LIST_URL, issuer: issuer.keys });
    expect((await t.verifyPresentedTrustCredential(cred)).valid).toBe(true);
  });
});

describe('AtpTrustCredential drives policy evaluation (presented credential)', () => {
  const trust = new TrustCredentialService({} as unknown as CredentialService);
  const evaluator = new PolicyEvaluator();

  // Policy: allow only when a non-expired AtpTrustCredential from the trusted
  // authority asserts trustLevel === 'verified'; deny otherwise.
  const policy = {
    id: randomUUID(), name: 'Trust-credential gate', version: '1.0.0',
    organizationId: 'org-1', createdBy: 'did:atp:author',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    enabled: true, defaultAction: 'deny', evaluationMode: 'first_match',
    rules: [{
      id: randomUUID(), name: 'verified-trust-credential', enabled: true, priority: 1,
      condition: {
        id: randomUUID(), type: 'verifiable_credential', operator: 'contains',
        value: { credentialType: ATP_TRUST_CREDENTIAL_TYPE, issuer: ISSUER_DID, expirationCheck: true, claims: { trustLevel: 'verified' } },
      },
      action: { id: randomUUID(), type: 'allow' },
      tags: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdBy: 'did:atp:author', version: '1.0.0',
    }],
    tags: [], testCases: [], auditLog: [],
  } as any;

  const makeContext = (credentialInfo: any) => ({
    agentDID: SUBJECT_DID, trustLevel: 'VERIFIED', credentials: credentialInfo ? [credentialInfo] : [],
    tool: { id: 'tool-x', type: 'database', sensitivity: 'internal' },
    requestedAction: 'read', organizationId: 'org-1', timestamp: new Date().toISOString(),
  } as any);

  const makeTrustCred = (over: Partial<VerifiableCredential> = {}): VerifiableCredential => ({
    '@context': ['https://www.w3.org/2018/credentials/v1'], id: `urn:uuid:${randomUUID()}`,
    type: ['VerifiableCredential', ATP_TRUST_CREDENTIAL_TYPE], issuer: ISSUER_DID,
    issuanceDate: new Date().toISOString(),
    credentialSubject: { id: SUBJECT_DID, trustLevel: 'verified', evaluatedAt: new Date().toISOString() },
    ...over,
  });

  it('ALLOWS when a verified, non-expired trust credential is presented', async () => {
    const info = trust.toVerifiableCredentialInfo(makeTrustCred());
    const result = await evaluator.evaluatePolicy(policy, makeContext(info));
    expect(result.decision).toBe('allow');
  });

  it('DENIES when no credential is presented', async () => {
    const result = await evaluator.evaluatePolicy(policy, makeContext(null));
    expect(result.decision).toBe('deny');
  });

  it('DENIES an expired trust credential (expirationCheck)', async () => {
    const expired = makeTrustCred({ expirationDate: new Date(Date.now() - 1000).toISOString() });
    const info = trust.toVerifiableCredentialInfo(expired);
    expect(info.isExpired).toBe(true);
    const result = await evaluator.evaluatePolicy(policy, makeContext(info));
    expect(result.decision).toBe('deny');
  });

  it('DENIES when the asserted trust level is below what the policy requires', async () => {
    const info = trust.toVerifiableCredentialInfo(makeTrustCred({ credentialSubject: { id: SUBJECT_DID, trustLevel: 'basic', evaluatedAt: new Date().toISOString() } }));
    const result = await evaluator.evaluatePolicy(policy, makeContext(info));
    expect(result.decision).toBe('deny');
  });
});
