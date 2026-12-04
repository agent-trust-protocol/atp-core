/**
 * Hybrid Credential-Securing Profile (w3c-cg/atp PR #15, commit 374122f).
 *
 * Part 1 replays fixtures written by an independent implementation and
 * requires this verifier to give the expected result for each one.
 * Part 2 signs with this implementation and checks its own negative cases.
 * Set ATP_PR15_EMIT_DIR to write this implementation's signed output to disk
 * so an external verifier can check it.
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { buildAtpV2Did } from '@atpdeveloper/did-atp';
import {
  signHybridCredential,
  verifyHybridCredential,
  verifyHybridTrustCredential,
  buildStatusListCredential,
  hybridIssuerVerificationMethods,
  parseJsonRejectingDuplicates,
  HYBRID_SIGNATURE_PROPERTY,
  VC_V2_CONTEXT,
  ATP_CONTEXT_TERM,
  type HybridIssuerKeys,
  type HybridTrustVerifyContext,
} from '../hybrid-credential.js';

type Json = Record<string, any>;
const FIXTURES = join(__dirname, 'fixtures', 'pr15-hybrid');
const NOW = new Date('2026-12-03T00:00:00Z');
const LIST_URL = 'https://authority.example/status/1';
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

// ───────────── Part 1: fixtures from an independent implementation ─────────────
describe('PR #15 hybrid profile: independent fixtures', () => {
  const expected: { issuerDid: string; results: Array<{ id: string; group: string; expected: string; title: string }> } =
    readJson(join(FIXTURES, 'expected.json'));
  const baseDids: Json = readJson(join(FIXTURES, 'samples', 'did-documents.json'));
  const goodList = readJson(join(FIXTURES, 'samples', 'P2.json')).statusList;

  // What this implementation must do for the probes the draft leaves open.
  const probeExpectations: Record<string, string> = {
    G1: 'ACCEPT', // draft as written; see the freshness tests below for the hardened policy
    G2: 'ACCEPT', // proof metadata is classical-only by design
    G3: 'PROOF_NOT_SINGLE_OBJECT',
    G4: 'DUPLICATE_MEMBER_NAME',
  };

  const contextFor = (sample: Json | null): HybridTrustVerifyContext => {
    const dids = { ...baseDids };
    if (sample && typeof sample.didDocumentOverride === 'object') dids[sample.didDocumentOverride.id] = sample.didDocumentOverride;
    const served = sample ? sample.statusListServed : '(default good list)';
    return {
      now: NOW,
      resolveDid: (did) => dids[did],
      fetchStatusList: (url) => (url !== LIST_URL && served === '(default good list)' ? undefined : served === '(default good list)' ? goodList : served ?? undefined),
      isAuthorizedIssuer: (did) => did === expected.issuerDid,
    };
  };

  it('has a fixture file for every expected case', () => {
    const files = readdirSync(join(FIXTURES, 'samples'));
    for (const c of expected.results) expect(files).toContain(`${c.id}.json`);
    expect(expected.results.length).toBe(36);
  });

  for (const c of expected.results) {
    const want = c.group === 'gap-probe' ? probeExpectations[c.id] : c.expected;
    it(`${c.id}: ${c.title} -> ${want}`, async () => {
      const text = readFileSync(join(FIXTURES, 'samples', `${c.id}.json`), 'utf8');
      let result;
      if (c.id === 'G4') {
        result = await verifyHybridTrustCredential(text, contextFor(null));
      } else {
        const sample = JSON.parse(text);
        // H2 is the "payload attached" case: header.payload.signature. Stored as three parts, because a
        // secret scanner reads that shape as a leaked token; it is a synthetic test vector. Reassembled here.
        if (sample.credential && Array.isArray(sample.credential['atp:hybridSignatureParts'])) {
          const { 'atp:hybridSignatureParts': parts, ...rest } = sample.credential;
          sample.credential = { ...rest, 'atp:hybridSignature': (parts as string[]).join('.') };
        }
        result = sample.statusList
          ? await verifyHybridCredential(sample.statusList, 'BitstringStatusListCredential', contextFor(null))
          : await verifyHybridTrustCredential(sample.credential, contextFor(sample));
      }
      expect(result.code).toBe(want);
      expect(result.valid).toBe(want === 'ACCEPT');
    });
  }

  it('G1 hardened: a replayed list without validUntil is rejected when expiry is required', async () => {
    const sample = readJson(join(FIXTURES, 'samples', 'G1.json'));
    const result = await verifyHybridTrustCredential(sample.credential, { ...contextFor(sample), requireStatusListExpiry: true });
    expect(result.code).toBe('STATUS_LIST_NO_EXPIRY');
  });

  it('G1 hardened: a list older than the maximum age is rejected', async () => {
    const sample = readJson(join(FIXTURES, 'samples', 'G1.json'));
    const result = await verifyHybridTrustCredential(sample.credential, { ...contextFor(sample), maxStatusListAgeSeconds: 3600 });
    expect(result.code).toBe('STATUS_LIST_TOO_OLD');
  });
});

// ───────────── Part 2: this implementation signs ─────────────
describe('PR #15 hybrid profile: this implementation as issuer', () => {
  let keys: HybridIssuerKeys;
  let didDocument: Json;
  let vc: Json;
  let list: Json;
  let ctx: HybridTrustVerifyContext;
  const listUrl = 'https://issuer.atp-core.example/status/7';

  const unsecuredVc = (did: string, overrides: Json = {}): Json => ({
    '@context': [VC_V2_CONTEXT, { ...ATP_CONTEXT_TERM }],
    id: 'urn:uuid:33333333-3333-4333-8333-333333333333',
    type: ['VerifiableCredential', 'AtpTrustCredential'],
    issuer: did,
    validFrom: '2026-12-01T00:00:00Z',
    validUntil: '2027-03-01T00:00:00Z',
    credentialSubject: { id: 'did:atp:agents.example:billing', trustLevel: 'verified', trustScore: 4, evaluatedAt: '2026-12-01T00:00:00Z' },
    credentialStatus: { id: `${listUrl}#9`, type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '9', statusListCredential: listUrl },
    ...overrides,
  });

  beforeAll(async () => {
    // Synthetic test keys derived from public labels.
    const edSecret = sha256(new TextEncoder().encode('SYNTHETIC atp-core ed25519'));
    const edPublic = await ed25519.getPublicKeyAsync(edSecret);
    const pq = ml_dsa65.keygen(sha256(new TextEncoder().encode('SYNTHETIC atp-core ml-dsa-65')));
    const did = buildAtpV2Did('issuer.atp-core.example', ['trust'], edPublic, pq.publicKey);
    const methods = hybridIssuerVerificationMethods(did, edPublic, pq.publicKey);
    keys = { did, ed25519SecretKey: edSecret, mlDsa65SecretKey: pq.secretKey, ed25519VerificationMethod: methods.ed25519VerificationMethod, mlDsa65VerificationMethod: methods.mlDsa65VerificationMethod };
    didDocument = { '@context': ['https://www.w3.org/ns/did/v1'], id: did, verificationMethod: methods.verificationMethod, authentication: methods.assertionMethod, assertionMethod: methods.assertionMethod };
    vc = await signHybridCredential(unsecuredVc(did), 'AtpTrustCredential', keys, { created: '2026-12-01T12:00:00Z' });
    list = await signHybridCredential(
      buildStatusListCredential({ id: listUrl, issuer: did, validFrom: '2026-12-02T23:30:00Z', validUntil: '2026-12-03T23:30:00Z' }),
      'BitstringStatusListCredential', keys, { created: '2026-12-02T23:30:00Z' });
    ctx = { now: NOW, resolveDid: (d) => (d === did ? didDocument : undefined), fetchStatusList: (u) => (u === listUrl ? list : undefined), isAuthorizedIssuer: (d) => d === did, requireStatusListExpiry: true, maxStatusListAgeSeconds: 86400 };

    if (process.env.ATP_PR15_EMIT_DIR) {
      mkdirSync(process.env.ATP_PR15_EMIT_DIR, { recursive: true });
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-trust-credential.json'), JSON.stringify(vc, null, 2));
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-status-list.json'), JSON.stringify(list, null, 2));
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-did-document.json'), JSON.stringify(didDocument, null, 2));
    }
  });

  it('accepts its own credential and status list (hardened policy on)', async () => {
    expect(await verifyHybridTrustCredential(vc, ctx)).toEqual({ valid: true, code: 'ACCEPT', issuer: keys.did });
    expect((await verifyHybridCredential(list, 'BitstringStatusListCredential', ctx)).code).toBe('ACCEPT');
  });

  it('accepts the same credential delivered as JSON text', async () => {
    expect((await verifyHybridTrustCredential(JSON.stringify(vc), ctx)).code).toBe('ACCEPT');
  });

  it('attaches the JWS before the Ed25519 proof: header is exactly the five required members', () => {
    const [h, payload] = vc[HYBRID_SIGNATURE_PROPERTY].split('.');
    expect(payload).toBe('');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'ML-DSA-65', b64: false, crit: ['b64'], kid: keys.mlDsa65VerificationMethod, typ: 'application/atp-trust-credential+jws',
    });
  });

  it('rejects changed content', async () => {
    const t = clone(vc);
    t.credentialSubject.trustLevel = 'enterprise';
    expect((await verifyHybridTrustCredential(t, ctx)).code).toBe('BOTH_SIGNATURES_INVALID');
  });

  it('rejects a credential whose ML-DSA-65 attachment was stripped', async () => {
    // The fully valid classical-only case (fresh Ed25519 proof, no JWS) is fixture B1b.
    const stripped = clone(vc);
    delete stripped[HYBRID_SIGNATURE_PROPERTY];
    expect((await verifyHybridTrustCredential(stripped, ctx)).code).toBe('MISSING_HYBRID_SIGNATURE');
  });

  describe('proof @context transformation (eddsa-jcs-2022)', () => {
    it('a context entry appended after signing passes the Ed25519 transformation but is rejected by ML-DSA-65', async () => {
      const t = clone(vc);
      t['@context'] = [...t['@context'], 'https://example.org/appended/v1'];
      const r = await verifyHybridTrustCredential(t, ctx);
      // Not BOTH_SIGNATURES_INVALID: the classical proof is computed over the proof's own @context.
      expect(r.code).toBe('MLDSA_SIGNATURE_INVALID');
    });

    it('rejects when the document @context does not start with the proof @context', async () => {
      const reordered = clone(vc);
      reordered['@context'] = [reordered['@context'][1], reordered['@context'][0]];
      expect((await verifyHybridTrustCredential(reordered, ctx)).code).toBe('PROOF_CONTEXT_MISMATCH');
      const emptied = clone(vc);
      emptied.proof['@context'] = [];
      expect((await verifyHybridTrustCredential(emptied, ctx)).code).toBe('PROOF_CONTEXT_MISMATCH');
    });

    it('rejects when the proof @context is removed or changed (it is part of the signed proof configuration)', async () => {
      const removed = clone(vc);
      delete removed.proof['@context'];
      expect((await verifyHybridTrustCredential(removed, ctx)).code).toBe('ED25519_SIGNATURE_INVALID');
      const shortened = clone(vc);
      shortened.proof['@context'] = [shortened.proof['@context'][0]];
      expect((await verifyHybridTrustCredential(shortened, ctx)).code).toBe('ED25519_SIGNATURE_INVALID');
    });

    it('the issued proof carries the document @context', () => {
      expect(vc.proof['@context']).toEqual(vc['@context']);
    });
  });

  it('rejects when either key has left assertionMethod', async () => {
    for (const [keep, code] of [[keys.mlDsa65VerificationMethod, 'ED25519_KEY_NOT_IN_ASSERTION_METHOD'], [keys.ed25519VerificationMethod, 'MLDSA_KEY_NOT_IN_ASSERTION_METHOD']] as const) {
      const dd = { ...didDocument, assertionMethod: [keep] };
      expect((await verifyHybridTrustCredential(vc, { ...ctx, resolveDid: () => dd })).code).toBe(code);
    }
  });

  it('rejects a revoked credential, an expired list, and an unavailable list', async () => {
    const mk = (o: Json) => signHybridCredential(buildStatusListCredential({ id: listUrl, issuer: keys.did, validFrom: '2026-12-02T23:30:00Z', validUntil: '2026-12-03T23:30:00Z', ...o }), 'BitstringStatusListCredential', keys);
    const revoked = await mk({ revokedIndexes: [9] });
    expect((await verifyHybridTrustCredential(vc, { ...ctx, fetchStatusList: () => revoked })).code).toBe('REVOKED');
    const stale = await mk({ validUntil: '2026-12-02T23:59:00Z' });
    const r = await verifyHybridTrustCredential(vc, { ...ctx, fetchStatusList: () => stale });
    expect([r.code, r.detail]).toEqual(['STATUS_LIST_INVALID', 'EXPIRED']);
    expect((await verifyHybridTrustCredential(vc, { ...ctx, fetchStatusList: () => undefined })).code).toBe('STATUS_LIST_UNAVAILABLE');
  });

  it('refuses to sign an already-secured credential or one naming another issuer', async () => {
    await expect(signHybridCredential(vc, 'AtpTrustCredential', keys)).rejects.toThrow(/already secured/);
    await expect(signHybridCredential(unsecuredVc('did:atp:someone.example:x'), 'AtpTrustCredential', keys)).rejects.toThrow(/issuer/);
  });

  it('strict JSON parsing rejects duplicate names at any depth and keeps __proto__ inert', () => {
    expect(() => parseJsonRejectingDuplicates('{"a":1,"a":2}')).toThrow(/DUPLICATE_MEMBER_NAME/);
    expect(() => parseJsonRejectingDuplicates('{"x":[{"k":1,"k":1}]}')).toThrow(/DUPLICATE_MEMBER_NAME/);
    expect(() => parseJsonRejectingDuplicates('{"a":1} trailing')).toThrow(/MALFORMED_JSON/);
    const parsed = parseJsonRejectingDuplicates('{"__proto__":{"polluted":true},"n":-1.5e3,"s":"\\u00e9"}') as Json;
    expect(({} as Json).polluted).toBeUndefined();
    expect(parsed.n).toBe(-1500);
    expect(parsed.s).toBe('é');
  });
});
