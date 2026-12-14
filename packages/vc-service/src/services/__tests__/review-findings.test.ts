/** Regression tests for defects found in review of the hybrid trust work. Synthetic keys only. */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { buildAtpV2Did } from '@atp/shared';
import { VC_V2_CONTEXT, ATP_CONTEXT_TERM, hybridIssuerVerificationMethods, localHybridSigner, signHybridCredential, buildTrustCredentialStatus } from '../hybrid-credential.js';
import { TrustCredentialService } from '../trust-credential.js';
import { createDidAtpResolver, createStatusListFetcher } from '../did-atp-resolver.js';
import { createTrqpIssuerAuthorizer } from '../trqp-authorizer.js';
import { PgHybridTrustStore } from '../hybrid-trust-store.js';

type Json = Record<string, any>;
const LIST = 'https://issuer.test.example/status/1';
const SUSPENSION_LIST = 'https://issuer.test.example/status/1-suspension';

async function setup() {
  const edSk = new Uint8Array(32).fill(0x71);
  const edPk = await ed25519.getPublicKeyAsync(edSk);
  const pq = ml_dsa65.keygen(new Uint8Array(32).fill(0x72));
  const did = buildAtpV2Did('issuer.test.example', ['trust'], edPk, pq.publicKey);
  const m = hybridIssuerVerificationMethods(did, edPk, pq.publicKey);
  const signer = localHybridSigner({ did, ed25519SecretKey: edSk, mlDsa65SecretKey: pq.secretKey, ed25519VerificationMethod: m.ed25519VerificationMethod, mlDsa65VerificationMethod: m.mlDsa65VerificationMethod });
  const issuing = new TrustCredentialService(null);
  const list = await issuing.issueStatusList({ id: LIST, issuer: signer, validForSeconds: 3600 });
  const suspensionList = await issuing.issueStatusList({ id: SUSPENSION_LIST, issuer: signer, statusPurpose: 'suspension', validForSeconds: 3600 });
  const service = new TrustCredentialService(null, {
    resolveDid: () => ({ id: did, verificationMethod: m.verificationMethod, assertionMethod: m.assertionMethod }),
    fetchStatusList: (url) => (url === LIST ? list : url === SUSPENSION_LIST ? suspensionList : undefined),
    isAuthorizedIssuer: () => true,
    notBeforeSkewSeconds: 60,
  });
  // A correctly signed credential with whatever subject the (authorized) issuer chose to sign.
  const signedWith = (credentialSubject: unknown) => signHybridCredential({
    '@context': [VC_V2_CONTEXT, ATP_CONTEXT_TERM],
    id: 'urn:uuid:22222222-2222-4222-8222-222222222222',
    type: ['VerifiableCredential', 'AtpTrustCredential'],
    issuer: did,
    validFrom: new Date(Date.now() - 1000).toISOString(),
    validUntil: new Date(Date.now() + 3600_000).toISOString(),
    credentialSubject,
    credentialStatus: buildTrustCredentialStatus({
      revocation: { statusListCredential: LIST, statusListIndex: 3 },
      suspension: { statusListCredential: SUSPENSION_LIST, statusListIndex: 3 },
    }),
  } as Json, 'AtpTrustCredential', signer);
  return { service, signedWith };
}

describe('claims are checked even when both signatures are valid', () => {
  it('accepts a complete subject (control)', async () => {
    const { service, signedWith } = await setup();
    expect(await service.verifyPresentedTrustCredential(await signedWith({ id: 'did:atp:agents.test.example:a', trustLevel: 'verified', trustScore: 4 })))
      .toMatchObject({ valid: true, trustLevel: 'verified', trustScore: 4, subject: 'did:atp:agents.test.example:a' });
  });
  it.each([
    ['an empty subject', {}],
    ['no subject id', { trustLevel: 'verified' }],
    ['no trust level', { id: 'did:atp:agents.test.example:a' }],
    ['a trust level that is not a string', { id: 'did:atp:agents.test.example:a', trustLevel: 4 }],
    ['a trust score that is not a number', { id: 'did:atp:agents.test.example:a', trustLevel: 'verified', trustScore: 'high' }],
    ['a subject that is an array', [{ id: 'did:atp:agents.test.example:a', trustLevel: 'verified' }]],
  ])('rejects a validly signed credential with %s', async (_name, subject) => {
    const { service, signedWith } = await setup();
    expect(await service.verifyPresentedTrustCredential(await signedWith(subject))).toMatchObject({ valid: false, code: 'CLAIMS_MALFORMED' });
  });
  it('returns an invalid result, not an exception, when the subject is null or missing', async () => {
    const { service } = await setup();
    const base = { type: ['VerifiableCredential', 'AtpTrustCredential'] };
    await expect(service.verifyPresentedTrustCredential({ ...base, credentialSubject: null })).resolves.toMatchObject({ valid: false, code: 'CLAIMS_MALFORMED' });
    await expect(service.verifyPresentedTrustCredential(base)).resolves.toMatchObject({ valid: false, code: 'CLAIMS_MALFORMED' });
  });
});

describe('a response with no Content-Length cannot exceed the size limit', () => {
  const endless = (chunkBytes: number, onChunk: () => void, onCancel: () => void) => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { onChunk(); controller.enqueue(new Uint8Array(chunkBytes).fill(0x20)); },
    cancel() { onCancel(); },
  }), { status: 200 });

  it('stops reading a status list at the limit and cancels the stream', async () => {
    let chunks = 0; let cancelled = false; const failures: string[] = [];
    const get = createStatusListFetcher({ fetch: async () => endless(16 * 1024, () => { chunks++; }, () => { cancelled = true; }), lookup: async () => ['93.184.216.34'], maxBytes: 64 * 1024, onFailure: (_u, r) => failures.push(r) });
    expect(await get(LIST)).toBeUndefined();
    expect(failures).toEqual(['DOCUMENT_TOO_LARGE']);
    expect(cancelled).toBe(true);
    // 64 KiB limit, 16 KiB chunks: it must stop within a few chunks of the limit, not keep buffering.
    expect(chunks).toBeLessThanOrEqual(8);
  });

  it('does the same for a DID Document', async () => {
    const edPk = await ed25519.getPublicKeyAsync(new Uint8Array(32).fill(0x73));
    const did = buildAtpV2Did('issuer.test.example', ['trust'], edPk, ml_dsa65.keygen(new Uint8Array(32).fill(0x74)).publicKey);
    let chunks = 0; const failures: string[] = [];
    const resolve = createDidAtpResolver({ fetch: async () => endless(16 * 1024, () => { chunks++; }, () => undefined), lookup: async () => ['93.184.216.34'], onFailure: (_d, r) => failures.push(r) });
    expect(await resolve(did)).toBeUndefined();
    expect(failures).toEqual(['DOCUMENT_TOO_LARGE']);
    expect(chunks).toBeLessThanOrEqual(8);
  });
});

describe('the trust registry query does not follow redirects', () => {
  it('asks fetch to treat a redirect as an error, and fails closed when it is one', async () => {
    const seen: RequestInit[] = [];
    const authorize = createTrqpIssuerAuthorizer({ endpoint: 'https://trqp.test.example/', authorityId: 'did:example:authority', fetch: async (_url, init) => { seen.push(init as RequestInit); throw new TypeError('unexpected redirect'); } });
    expect(await authorize('did:atp:issuer.test.example:trust:e1_x:pq1_y', { validFrom: '2026-12-03T00:00:00Z' })).toBe(false);
    expect(seen[0].redirect).toBe('error');
  });
});

describe('the status store refuses to start without its table', () => {
  it('names the migration to apply when the table is missing', async () => {
    const store = new PgHybridTrustStore({ query: async () => { throw Object.assign(new Error('relation "atp_credentials.hybrid_trust_status" does not exist'), { code: '42P01' }); } } as never);
    await expect(store.assertReady()).rejects.toThrow(/migrate-hybrid-trust-status\.sql/);
  });
  it('passes when the table is there, and passes other database errors through unchanged', async () => {
    await expect(new PgHybridTrustStore({ query: async () => ({ rows: [] }) } as never).assertReady()).resolves.toBeUndefined();
    await expect(new PgHybridTrustStore({ query: async () => { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }); } } as never).assertReady()).rejects.toThrow('connection refused');
  });
});
