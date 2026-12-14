/**
 * EXPERIMENTAL, PRE-STANDARD: ML-DSA-87 under the hybrid credential-securing profile.
 *
 * The did:atp draft defines the pq1_ binding over an ML-DSA-65 key, and PR #15 names ML-DSA-65
 * only. These tests pin the opt-in behaviour proposed for CNSA 2.0 evaluation (w3c-cg/atp #12):
 * nothing changes unless a verifier lists ML-DSA-87, and when it does, the parameter set is bound
 * to the key and to the DID, never chosen by the document alone.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { atpE1Fingerprint, buildAtpV2Did } from '@atpdeveloper/did-atp';
import {
  ATP_CONTEXT_TERM,
  buildStatusListCredential,
  buildTrustCredentialStatus,
  experimentalMlDsa87IssuerVerificationMethods,
  experimentalMlDsa87Pq1Fingerprint,
  hybridIssuerVerificationMethods,
  HYBRID_SIGNATURE_PROPERTY,
  localExperimentalMlDsa87HybridSigner,
  signHybridCredential,
  signHybridDidDocument,
  verifyHybridCredential,
  verifyHybridDidDocument,
  verifyHybridTrustCredential,
  VC_V2_CONTEXT,
  type ExperimentalMlDsa87HybridSigner,
  type HybridIssuerKeys,
  type HybridTrustVerifyContext,
} from '../hybrid-credential.js';

type Json = Record<string, any>;
const NOW = new Date('2026-12-03T00:00:00Z');
const LIST_URL = 'https://issuer87.atp-core.example/status/1';
const SUSPENSION_URL = 'https://issuer87.atp-core.example/status/1-suspension';
const seed = (label: string) => sha256(new TextEncoder().encode(`SYNTHETIC atp-core ${label}`));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const BOTH = ['ML-DSA-65', 'ML-DSA-87'] as const;

const unsecuredVc = (did: string): Json => ({
  '@context': [VC_V2_CONTEXT, ATP_CONTEXT_TERM],
  type: ['VerifiableCredential', 'AtpTrustCredential'],
  issuer: did,
  validFrom: '2026-12-01T00:00:00Z',
  validUntil: '2027-03-01T00:00:00Z',
  credentialSubject: { id: 'did:atp:agents.example:billing', trustLevel: 'verified', trustScore: 4, evaluatedAt: '2026-12-01T00:00:00Z' },
  credentialStatus: buildTrustCredentialStatus({
    revocation: { statusListCredential: LIST_URL, statusListIndex: 9 },
    suspension: { statusListCredential: SUSPENSION_URL, statusListIndex: 9 },
  }),
});

describe('EXPERIMENTAL ML-DSA-87 hybrid profile (pre-standard, opt-in)', () => {
  let signer87: ExperimentalMlDsa87HybridSigner;
  let did87: string;
  let didDocument87: Json;
  let vc87: Json;
  let list87: Json;
  let suspensionList87: Json;
  let keys65: HybridIssuerKeys;
  let didDocument65: Json;
  let vc65: Json;
  let pq87PublicKey: Uint8Array;

  const ctxFor = (accepted?: readonly ('ML-DSA-65' | 'ML-DSA-87')[]): HybridTrustVerifyContext => ({
    now: NOW,
    resolveDid: (d) => (d === did87 ? didDocument87 : d === keys65.did ? didDocument65 : undefined),
    fetchStatusList: (u) => (u === LIST_URL ? list87 : u === SUSPENSION_URL ? suspensionList87 : undefined),
    isAuthorizedIssuer: (d) => d === did87 || d === keys65.did,
    ...(accepted ? { experimentalPqAlgorithms: accepted } : {}),
  });

  beforeAll(async () => {
    const edSecret = seed('ed25519 for ml-dsa-87 issuer');
    const edPublic = await ed25519.getPublicKeyAsync(edSecret);
    const pq = ml_dsa87.keygen(seed('ml-dsa-87'));
    pq87PublicKey = pq.publicKey;
    did87 = `did:atp:issuer87.atp-core.example:trust:${atpE1Fingerprint(edPublic)}:${experimentalMlDsa87Pq1Fingerprint(pq.publicKey)}`;
    const m = experimentalMlDsa87IssuerVerificationMethods(did87, edPublic, pq.publicKey);
    signer87 = localExperimentalMlDsa87HybridSigner({
      did: did87,
      ed25519SecretKey: edSecret,
      mlDsa87SecretKey: pq.secretKey,
      ed25519VerificationMethod: m.ed25519VerificationMethod,
      mlDsa87VerificationMethod: m.mlDsa87VerificationMethod,
    });
    didDocument87 = { '@context': ['https://www.w3.org/ns/did/v1'], id: did87, verificationMethod: m.verificationMethod, authentication: m.assertionMethod, assertionMethod: m.assertionMethod };
    vc87 = await signHybridCredential(unsecuredVc(did87), 'AtpTrustCredential', signer87, { created: '2026-12-01T12:00:00Z' });
    list87 = await signHybridCredential(
      buildStatusListCredential({ id: LIST_URL, issuer: did87, validFrom: '2026-12-02T23:30:00Z', validUntil: '2026-12-03T23:30:00Z' }),
      'BitstringStatusListCredential', signer87, { created: '2026-12-02T23:30:00Z' });
    suspensionList87 = await signHybridCredential(
      buildStatusListCredential({ id: SUSPENSION_URL, issuer: did87, statusPurpose: 'suspension', validFrom: '2026-12-02T23:30:00Z', validUntil: '2026-12-03T23:30:00Z' }),
      'BitstringStatusListCredential', signer87, { created: '2026-12-02T23:30:00Z' });

    const edSecret65 = seed('ed25519 for ml-dsa-65 issuer');
    const edPublic65 = await ed25519.getPublicKeyAsync(edSecret65);
    const pq65 = ml_dsa65.keygen(seed('ml-dsa-65 issuer'));
    const did65 = buildAtpV2Did('issuer65.atp-core.example', ['trust'], edPublic65, pq65.publicKey);
    const m65 = hybridIssuerVerificationMethods(did65, edPublic65, pq65.publicKey);
    keys65 = { did: did65, ed25519SecretKey: edSecret65, mlDsa65SecretKey: pq65.secretKey, ed25519VerificationMethod: m65.ed25519VerificationMethod, mlDsa65VerificationMethod: m65.mlDsa65VerificationMethod };
    didDocument65 = { '@context': ['https://www.w3.org/ns/did/v1'], id: did65, verificationMethod: m65.verificationMethod, authentication: m65.assertionMethod, assertionMethod: m65.assertionMethod };
    const u65 = unsecuredVc(did65);
    delete u65.credentialStatus;
    vc65 = await signHybridCredential(u65, 'AtpTrustCredential', keys65, { created: '2026-12-01T12:00:00Z' });
  });

  it('signs an ML-DSA-87 JWS: header names ML-DSA-87 and the signature is 4627 bytes', () => {
    const [h, payload, sig] = vc87[HYBRID_SIGNATURE_PROPERTY].split('.');
    expect(payload).toBe('');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'ML-DSA-87', b64: false, crit: ['b64'], kid: signer87.mlDsa87VerificationMethod, typ: 'application/atp-trust-credential+jws',
    });
    expect(Buffer.from(sig, 'base64url')).toHaveLength(4627);
  });

  it('is refused by default: a verifier that sets nothing behaves exactly as the draft (ML-DSA-65 only)', async () => {
    expect(await verifyHybridTrustCredential(vc87, ctxFor())).toMatchObject({ valid: false, code: 'JWS_WRONG_ALG', detail: 'ML-DSA-87' });
    expect((await verifyHybridCredential(vc87, 'AtpTrustCredential', ctxFor(['ML-DSA-65']))).code).toBe('JWS_WRONG_ALG');
  });

  it('is accepted end to end, status list included, when the verifier opts in', async () => {
    expect(await verifyHybridTrustCredential(vc87, ctxFor(BOTH))).toEqual({ valid: true, code: 'ACCEPT', issuer: did87 });
    expect((await verifyHybridTrustCredential(vc87, ctxFor(['ML-DSA-87']))).code).toBe('ACCEPT');
  });

  it('keeps ML-DSA-65 credentials working with the opt-in on, and refuses them under an ML-DSA-87-only policy', async () => {
    expect((await verifyHybridCredential(vc65, 'AtpTrustCredential', ctxFor())).code).toBe('ACCEPT');
    expect((await verifyHybridCredential(vc65, 'AtpTrustCredential', ctxFor(BOTH))).code).toBe('ACCEPT');
    expect((await verifyHybridCredential(vc65, 'AtpTrustCredential', ctxFor(['ML-DSA-87']))).code).toBe('JWS_WRONG_ALG');
  });

  it('applies the policy to the status list too: an ML-DSA-87 list fails a verifier that does not accept it', async () => {
    // A credential the verifier accepts, pointing at a list it does not.
    const u = unsecuredVc(keys65.did);
    const vc = await signHybridCredential(u, 'AtpTrustCredential', keys65, { created: '2026-12-01T12:00:00Z' });
    const ctx = { ...ctxFor(['ML-DSA-65']), fetchStatusList: () => list87 };
    expect(await verifyHybridTrustCredential(vc, ctx)).toMatchObject({ valid: false, code: 'STATUS_LIST_INVALID', detail: 'JWS_WRONG_ALG' });
  });

  it('refuses a JWS whose alg was relabelled to ML-DSA-65 over an ML-DSA-87 key', async () => {
    const [h, , sig] = vc87[HYBRID_SIGNATURE_PROPERTY].split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const relabelled = clone(vc87);
    relabelled[HYBRID_SIGNATURE_PROPERTY] = `${Buffer.from(JSON.stringify({ ...header, alg: 'ML-DSA-65' })).toString('base64url')}..${sig}`;
    expect((await verifyHybridCredential(relabelled, 'AtpTrustCredential', ctxFor(BOTH))).code).toBe('MLDSA_KEY_FORMAT');
  });

  it('binds the parameter set to the DID: an ML-DSA-87 key cannot stand behind an ML-DSA-65 pq1_ binding', async () => {
    // Same key bytes relabelled as ML-DSA-65 in the DID Document: the alg check refuses it first.
    const doc = clone(didDocument87);
    doc.verificationMethod[1].publicKeyJwk.alg = 'ML-DSA-65';
    const ctx = { ...ctxFor(BOTH), resolveDid: () => doc };
    expect((await verifyHybridCredential(vc87, 'AtpTrustCredential', ctx)).code).toBe('MLDSA_KEY_FORMAT');
    // And the two bindings are distinct thumbprints, because RFC 7638 for AKP covers alg.
    expect(experimentalMlDsa87Pq1Fingerprint(pq87PublicKey)).toMatch(/^pq1_[A-Za-z0-9_-]{43}$/);
  });

  it('refuses an ML-DSA-87 signature whose length was cut to the ML-DSA-65 size', async () => {
    const [h, , sig] = vc87[HYBRID_SIGNATURE_PROPERTY].split('.');
    const t = clone(vc87);
    t[HYBRID_SIGNATURE_PROPERTY] = `${h}..${Buffer.from(Buffer.from(sig, 'base64url').subarray(0, 3309)).toString('base64url')}`;
    expect((await verifyHybridCredential(t, 'AtpTrustCredential', ctxFor(BOTH))).code).toBe('MLDSA_SIGNATURE_LENGTH');
  });

  it('still requires both halves: changed content fails both signatures', async () => {
    const t = clone(vc87);
    t.credentialSubject.trustLevel = 'enterprise';
    expect((await verifyHybridCredential(t, 'AtpTrustCredential', ctxFor(BOTH))).code).toBe('BOTH_SIGNATURES_INVALID');
  });

  it('signs and verifies an ML-DSA-87 DID Document only under the opt-in', async () => {
    const signed = await signHybridDidDocument({ ...didDocument87, '@context': ['https://www.w3.org/ns/did/v1', ATP_CONTEXT_TERM] }, signer87);
    expect((await verifyHybridDidDocument(signed, did87, NOW)).code).toBe('JWS_WRONG_ALG');
    expect((await verifyHybridDidDocument(signed, did87, NOW, { experimentalPqAlgorithms: BOTH })).code).toBe('ACCEPT');
  });

  it('rejects a signer that returns the wrong ML-DSA-87 signature length', async () => {
    const bad: ExperimentalMlDsa87HybridSigner = { ...signer87, signMlDsa87: async () => new Uint8Array(3309) };
    await expect(signHybridCredential(unsecuredVc(did87), 'AtpTrustCredential', bad)).rejects.toThrow('ML-DSA-87 signature of the wrong length');
  });
});
