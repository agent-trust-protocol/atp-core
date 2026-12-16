/**
 * Hybrid Credential-Securing Profile (w3c-cg/atp PR #15, commit 9e961dc).
 *
 * Part 1 replays fixture set v2, written by a standalone generator that shares
 * no code with this package, and requires this verifier to agree with every
 * verdict the draft defines. Part 1b keeps fixture set v1 as a frozen record.
 * Part 2 signs with this implementation and checks its own negative cases.
 * Set ATP_PR15_EMIT_DIR to write this implementation's signed output to disk
 * so an external verifier can check it.
 */
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'fs';
import { join, sep } from 'path';
import { createHash } from 'crypto';
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { buildAtpV2Did } from '@atpdeveloper/did-atp';
import {
  signHybridCredential,
  verifyHybridCredential,
  verifyHybridTrustCredential,
  buildStatusListCredential,
  buildTrustCredentialStatus,
  hybridIssuerVerificationMethods,
  parseJsonRejectingDuplicates,
  HYBRID_SIGNATURE_PROPERTY,
  VC_V2_CONTEXT,
  ATP_CONTEXT_TERM,
  type HybridIssuerKeys,
  type HybridTrustVerifyContext,
} from '../hybrid-credential.js';

type Json = Record<string, any>;
const FIXTURES_V1 = join(__dirname, 'fixtures', 'pr15-hybrid');
const FIXTURES_V2 = join(__dirname, 'fixtures', 'pr15-hybrid-v2');
const NOW = new Date('2026-12-03T00:00:00Z');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
/**
 * Every file in fixture set v2, listed from disk once: relative name (with `/`) -> absolute path.
 * The manifest names files; a name is only ever looked up here, never turned into a path. A name
 * that is not an existing fixture file is an error, so nothing read from data can reach outside
 * the fixture directory.
 */
const V2_FILES = new Map<string, string>(
  (readdirSync(FIXTURES_V2, { recursive: true }) as string[])
    .map((relative) => [relative.split(sep).join('/'), `${FIXTURES_V2}${sep}${relative}`] as const)
    .filter(([, absolute]) => statSync(absolute).isFile()),
);
const v2File = (name: string): string => {
  const absolute = V2_FILES.get(name);
  if (!absolute) throw new Error(`not a file in fixture set v2: ${name}`);
  return absolute;
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

// ───────────── Part 1: fixture set v2 (two status entries) ─────────────
// Written by tools/pr15-fixture-generator, a standalone program that shares no code with this
// package. The manifest says ACCEPT, REJECT or UNDEFINED per case, from the draft text. The reason
// codes below are this implementation's own labels and live here, not in the fixtures.
describe('PR #15 hybrid profile: fixture set v2', () => {
  type Case = {
    id: string; group: string; title: string; expected: 'ACCEPT' | 'REJECT' | 'UNDEFINED'; verifyAs: 'trust-credential' | 'status-list';
    credential: string; presentAs: 'json' | 'text'; joinSignatureParts?: boolean;
    statusLists?: Record<string, string | null>; didDocument?: string; recordedStatusListValidFrom?: Record<string, string>;
  };
  const manifest: { clock: string; authorizedIssuers: string[]; defaultStatusLists: Record<string, string>; cases: Case[] } =
    readJson(join(FIXTURES_V2, 'manifest.json'));
  const baseDids: Json = readJson(join(FIXTURES_V2, 'did-documents.json'));

  const coreCode: Record<string, string> = {
    P1: 'ACCEPT', P2: 'ACCEPT', P3: 'ACCEPT',
    B1: 'MISSING_HYBRID_SIGNATURE', B1b: 'MISSING_HYBRID_SIGNATURE', B1c: 'MISSING_DATA_INTEGRITY_PROOF', B1d: 'MISSING_HYBRID_SIGNATURE',
    B2: 'BOTH_SIGNATURES_INVALID',
    B3a: 'ED25519_KEY_NOT_IN_ASSERTION_METHOD', B3b: 'MLDSA_KEY_NOT_IN_ASSERTION_METHOD', B3c: 'ED25519_KEY_NOT_ISSUERS',
    B3d: 'ED25519_KEY_NOT_BOUND_TO_DID', B3e: 'MLDSA_KEY_NOT_BOUND_TO_DID', B3f: 'ED25519_KEY_NOT_BOUND_TO_DID',
    B3g: 'ED25519_KEY_NOT_CONTROLLED_BY_ISSUER', B3h: 'MLDSA_KEY_NOT_CONTROLLED_BY_ISSUER', B3i: 'ISSUER_DID_UNRESOLVED',
    B3j: 'ED25519_KEY_FORMAT', B3k: 'MLDSA_KEY_FORMAT',
    B4: 'ED25519_SIGNATURE_INVALID', B5: 'MLDSA_SIGNATURE_INVALID', B5r: 'ED25519_SIGNATURE_INVALID',
    H1: 'JWS_WRONG_ALG', H2: 'JWS_PAYLOAD_ATTACHED', H2b: 'JWS_HEADER_MEMBERS', H3: 'JWS_HEADER_HAS_JWK', H4: 'JWS_WRONG_TYP',
    H5: 'JWS_HEADER_MEMBERS', H6: 'JWS_HEADER_MEMBERS', H7: 'JWS_HEADER_MEMBERS', H8: 'JWS_HEADER_MEMBERS', H9: 'JWS_HEADER_MEMBERS',
    S1: 'MLDSA_SIGNATURE_INVALID', S2: 'MLDSA_KEY_FORMAT', S3: 'ED25519_KEY_FORMAT',
    X1: 'PROOF_WRONG_CRYPTOSUITE', X2: 'PROOF_WRONG_PURPOSE', X3: 'PROOF_NOT_SINGLE_OBJECT', X4: 'DUPLICATE_MEMBER_NAME', X5: 'DUPLICATE_MEMBER_NAME',
    D1: 'ISSUER_ROOT_TYPE_OR_NO_FINGERPRINTS', D2: 'ISSUER_NOT_AUTHORIZED_TRQP', D3: 'EXPIRED', D4: 'NO_EXPIRY', D5: 'ISSUER_PAIRWISE',
    C1: 'WRONG_DOCUMENT_TYPE', C2: 'SUBJECT_ID_MISSING', C3: 'TRUST_LEVEL_MISSING', C4: 'CONTEXT_ATP_PREFIX_MISSING',
    T1: 'STATUS_LIST_ISSUER_MISMATCH', T2: 'STATUS_LIST_INVALID', T3: 'STATUS_LIST_INVALID', T4: 'REVOKED',
    T5: 'STATUS_LIST_UNAVAILABLE', T6: 'STATUS_LIST_INVALID', T7: 'STATUS_LIST_INVALID',
    T8: 'STATUS_LIST_NO_EXPIRY', T9: 'STATUS_LIST_INVALID', T10: 'STATUS_LIST_OLDER_THAN_RECORDED', T11: 'STATUS_LIST_ID_MISMATCH', T12: 'STATUS_LIST_INVALID',
    N1: 'CREDENTIAL_SUSPENDED', N2: 'STATUS_ENTRIES_NOT_ARRAY', N3: 'STATUS_ENTRY_SET_INVALID', N4: 'STATUS_ENTRY_SET_INVALID',
    N5: 'STATUS_ENTRY_SET_INVALID', N6: 'STATUS_LIST_UNAVAILABLE', N7: 'STATUS_LIST_PURPOSE_MISMATCH',
    N8: 'STATUS_LIST_ISSUER_MISMATCH', N9: 'STATUS_INDEX_INVALID', N10: 'STATUS_ENTRY_UNSUPPORTED', N11: 'STATUS_ENTRY_UNSUPPORTED',
    N12: 'REVOKED', N13: 'STATUS_ENTRY_MISSING', N14: 'STATUS_LIST_INVALID',
    // Gap probes: documented limits of the draft, and one case where it defines no outcome.
    G1: 'ACCEPT', // first sight of an older, unexpired list: the draft accepts it; see the max-age test below
    G2: 'ACCEPT', // proof metadata is classical-only by design
    G5: 'STATUS_ENTRY_SET_INVALID',
  };

  const contextFor = (c: Case): HybridTrustVerifyContext => {
    const dids: Json = { ...baseDids };
    let unresolvable = false;
    if (c.didDocument === 'unresolvable') unresolvable = true;
    else if (c.didDocument) {
      const override = readJson(v2File(c.didDocument));
      dids[override.id] = override;
    }
    const served: Record<string, string | null> = { ...manifest.defaultStatusLists, ...(c.statusLists ?? {}) };
    const recorded = c.recordedStatusListValidFrom ?? {};
    return {
      now: new Date(manifest.clock),
      resolveDid: (did) => (unresolvable ? undefined : dids[did]),
      fetchStatusList: (url) => (served[url] ? readJson(v2File(served[url] as string)) : undefined),
      isAuthorizedIssuer: (did) => manifest.authorizedIssuers.includes(did),
      // The draft at the pinned commit requires validUntil on every status list and a validFrom high-water mark.
      requireStatusListExpiry: true,
      statusListHighWaterMark: (listId) => recorded[listId],
    };
  };

  const run = async (c: Case, extra: Partial<HybridTrustVerifyContext> = {}) => {
    const text = readFileSync(v2File(c.credential), 'utf8');
    const ctx = { ...contextFor(c), ...extra };
    if (c.presentAs === 'text') return verifyHybridTrustCredential(text, ctx);
    let doc = JSON.parse(text);
    // H2 is the "payload attached" case: header.payload.signature. Stored as three parts, because a
    // secret scanner reads that shape as a leaked token; it is a synthetic test vector. Reassembled here.
    if (c.joinSignatureParts) {
      const { 'atp:hybridSignatureParts': parts, ...rest } = doc;
      doc = { ...rest, 'atp:hybridSignature': (parts as string[]).join('.') };
    }
    return c.verifyAs === 'status-list' ? verifyHybridCredential(doc, 'BitstringStatusListCredential', ctx) : verifyHybridTrustCredential(doc, ctx);
  };

  it('only reads files that exist inside the fixture directory', () => {
    expect(() => v2File('../pr15-hybrid/expected.json')).toThrow(/not a file in fixture set v2/);
    expect(() => v2File('/etc/hostname')).toThrow(/not a file in fixture set v2/);
    expect(() => v2File('credentials')).toThrow(/not a file in fixture set v2/);
    expect(V2_FILES.has('credentials/P1.json')).toBe(true);
  });

  it('has an implementation result recorded for every case, and no stale ones', () => {
    expect(Object.keys(coreCode).sort()).toEqual(manifest.cases.map((c) => c.id).sort());
    expect(manifest.cases.length).toBe(78);
  });

  it('every fixture file matches SHA256SUMS, and nothing is missing or extra', () => {
    const listed = new Map(readFileSync(join(FIXTURES_V2, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => [l.slice(66), l.slice(0, 64)] as const));
    const onDisk = [...V2_FILES.keys()].filter((f) => f !== 'SHA256SUMS' && f !== 'README.md');
    expect(onDisk.sort()).toEqual([...listed.keys()].sort());
    for (const [file, digest] of listed) {
      expect([file, createHash('sha256').update(readFileSync(v2File(file))).digest('hex')]).toEqual([file, digest]);
    }
  });

  for (const c of manifest.cases) {
    it(`${c.id} (${c.expected}): ${c.title} -> ${coreCode[c.id]}`, async () => {
      const result = await run(c);
      expect(result.code).toBe(coreCode[c.id]);
      // The fixture's own verdict, from the draft: this implementation must agree wherever one is defined.
      if (c.expected !== 'UNDEFINED') expect(result.valid).toBe(c.expected === 'ACCEPT');
    });
  }

  it('records the validFrom of each accepted status list, for the high-water mark', async () => {
    const seen: [string, string][] = [];
    const p1 = manifest.cases.find((c) => c.id === 'P1') as Case;
    const result = await run(p1, { recordStatusListValidFrom: (listId, validFrom) => { seen.push([listId, validFrom]); } });
    expect(result.code).toBe('ACCEPT');
    expect(seen.map(([listId]) => listId).sort()).toEqual(Object.keys(manifest.defaultStatusLists).sort());
  });

  it('T12: a future-dated list fails and does not move the high-water mark', async () => {
    const seen: [string, string][] = [];
    const t12 = manifest.cases.find((c) => c.id === 'T12') as Case;
    const result = await run(t12, { recordStatusListValidFrom: (listId, validFrom) => { seen.push([listId, validFrom]); } });
    expect(result.code).toBe('STATUS_LIST_INVALID');
    expect(seen.filter(([listId]) => listId === 'https://authority.example/status/revocation/1')).toEqual([]);
  });

  it('pairwise exclusion follows the did:atp pseudonym grammar, not any p_ prefix', async () => {
    const d5 = manifest.cases.find((c) => c.id === 'D5') as Case;
    expect((await run(d5)).code).toBe('ISSUER_PAIRWISE');
    const doc = readJson(v2File(d5.credential));
    const issuer = String(doc.issuer);
    const label = issuer.replace(/:p_[0-9a-f]{32}:/, ':p_team:');
    expect(label).not.toBe(issuer);
    const relabelled = JSON.parse(JSON.stringify(doc).split(issuer).join(label));
    const result = await verifyHybridTrustCredential(relabelled, contextFor(d5));
    expect(result.valid).toBe(false); // signatures no longer match, but not for being pairwise
    expect(result.code).not.toBe('ISSUER_PAIRWISE');
  });

  const g1 = manifest.cases.find((c) => c.id === 'G1') as Case;
  it('G1 hardened: a list older than the maximum age is rejected', async () => {
    expect((await run(g1, { maxStatusListAgeSeconds: 3600 })).code).toBe('STATUS_LIST_TOO_OLD');
  });
});

// ───────────── Part 1b: fixture set v1 is kept, frozen ─────────────
// v1 is what the first independent verifier run was pinned to (w3c-cg/atp issue 12), so its files
// stay byte for byte. Its credentials carry a single revocation status object, which the draft does
// not allow. This verifier now rejects that shape, so v1 is no longer a conformance set.
describe('PR #15 hybrid profile: fixture set v1 (frozen record)', () => {
  it('still holds its 36 cases', () => {
    const expected = readJson(join(FIXTURES_V1, 'expected.json'));
    const files = readdirSync(join(FIXTURES_V1, 'samples'));
    expect(expected.results.length).toBe(36);
    for (const c of expected.results) expect(files).toContain(`${c.id}.json`);
  });

  it('its positive case is rejected for the reason the independent run reported: one status object, not the required array', async () => {
    const expected = readJson(join(FIXTURES_V1, 'expected.json'));
    const dids = readJson(join(FIXTURES_V1, 'samples', 'did-documents.json'));
    const goodList = readJson(join(FIXTURES_V1, 'samples', 'P2.json')).statusList;
    const p1 = readJson(join(FIXTURES_V1, 'samples', 'P1.json'));
    const result = await verifyHybridTrustCredential(p1.credential, {
      now: NOW,
      resolveDid: (did) => dids[did],
      fetchStatusList: () => goodList,
      isAuthorizedIssuer: (did) => did === expected.issuerDid,
    });
    expect(result).toMatchObject({ valid: false, code: 'STATUS_ENTRIES_NOT_ARRAY' });
  });
});

// ───────────── Part 2: this implementation signs ─────────────
describe('PR #15 hybrid profile: this implementation as issuer', () => {
  let keys: HybridIssuerKeys;
  let didDocument: Json;
  let vc: Json;
  let list: Json;
  let suspensionList: Json;
  let ctx: HybridTrustVerifyContext;
  const listUrl = 'https://issuer.atp-core.example/status/7';
  const suspensionUrl = 'https://issuer.atp-core.example/status/7-suspension';

  const unsecuredVc = (did: string, overrides: Json = {}): Json => ({
    '@context': [VC_V2_CONTEXT, { ...ATP_CONTEXT_TERM }],
    id: 'urn:uuid:33333333-3333-4333-8333-333333333333',
    type: ['VerifiableCredential', 'AtpTrustCredential'],
    issuer: did,
    validFrom: '2026-12-01T00:00:00Z',
    validUntil: '2027-03-01T00:00:00Z',
    credentialSubject: { id: 'did:atp:agents.example:billing', trustLevel: 'verified', trustScore: 4, evaluatedAt: '2026-12-01T00:00:00Z' },
    credentialStatus: buildTrustCredentialStatus({
      revocation: { statusListCredential: listUrl, statusListIndex: 9 },
      suspension: { statusListCredential: suspensionUrl, statusListIndex: 9 },
    }),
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
    suspensionList = await signHybridCredential(
      buildStatusListCredential({ id: suspensionUrl, issuer: did, statusPurpose: 'suspension', validFrom: '2026-12-02T23:30:00Z', validUntil: '2026-12-03T23:30:00Z' }),
      'BitstringStatusListCredential', keys, { created: '2026-12-02T23:30:00Z' });
    ctx = { now: NOW, resolveDid: (d) => (d === did ? didDocument : undefined), fetchStatusList: (u) => (u === listUrl ? list : u === suspensionUrl ? suspensionList : undefined), isAuthorizedIssuer: (d) => d === did, requireStatusListExpiry: true, maxStatusListAgeSeconds: 86400 };

    if (process.env.ATP_PR15_EMIT_DIR) {
      mkdirSync(process.env.ATP_PR15_EMIT_DIR, { recursive: true });
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-trust-credential.json'), JSON.stringify(vc, null, 2));
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-status-list.json'), JSON.stringify(list, null, 2));
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-suspension-list.json'), JSON.stringify(suspensionList, null, 2));
      writeFileSync(join(process.env.ATP_PR15_EMIT_DIR, 'atp-did-document.json'), JSON.stringify(didDocument, null, 2));
    }
  });

  it('accepts its own credential and status list (hardened policy on)', async () => {
    expect(await verifyHybridTrustCredential(vc, ctx)).toEqual({ valid: true, code: 'ACCEPT', issuer: keys.did });
    expect((await verifyHybridCredential(list, 'BitstringStatusListCredential', ctx)).code).toBe('ACCEPT');
    expect((await verifyHybridCredential(suspensionList, 'BitstringStatusListCredential', ctx)).code).toBe('ACCEPT');
  });

  it('issues exactly one revocation and one suspension entry, on different lists', () => {
    expect(vc.credentialStatus.map((e: Json) => [e.statusPurpose, e.statusListCredential])).toEqual([['revocation', listUrl], ['suspension', suspensionUrl]]);
    expect(() => buildTrustCredentialStatus({
      revocation: { statusListCredential: listUrl, statusListIndex: 1 },
      suspension: { statusListCredential: listUrl, statusListIndex: 2 },
    })).toThrow(/different status lists/);
  });

  it('reports a suspended credential as not valid with CREDENTIAL_SUSPENDED, and revocation wins over suspension', async () => {
    const mk = (o: Json) => signHybridCredential(buildStatusListCredential({ issuer: keys.did, validFrom: '2026-12-02T23:30:00Z', validUntil: '2026-12-03T23:30:00Z', ...o } as any), 'BitstringStatusListCredential', keys);
    const suspended = await mk({ id: suspensionUrl, statusPurpose: 'suspension', setIndexes: [9] });
    const revoked = await mk({ id: listUrl, setIndexes: [9] });
    const serve = (rev: Json, sus: Json) => ({ ...ctx, fetchStatusList: (u: string) => (u === listUrl ? rev : u === suspensionUrl ? sus : undefined) });
    expect(await verifyHybridTrustCredential(vc, serve(list, suspended))).toMatchObject({ valid: false, code: 'CREDENTIAL_SUSPENDED' });
    expect((await verifyHybridTrustCredential(vc, serve(revoked, suspended))).code).toBe('REVOKED');
    // Clearing the bit restores the credential without reissuing it.
    expect((await verifyHybridTrustCredential(vc, serve(list, suspensionList))).code).toBe('ACCEPT');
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
    const serve = (rev: Json | undefined, sus: Json | null = suspensionList) => ({ ...ctx, fetchStatusList: (u: string) => (u === listUrl ? rev : u === suspensionUrl ? sus ?? undefined : undefined) });
    const revoked = await mk({ revokedIndexes: [9] });
    expect((await verifyHybridTrustCredential(vc, serve(revoked))).code).toBe('REVOKED');
    const stale = await mk({ validUntil: '2026-12-02T23:59:00Z' });
    const r = await verifyHybridTrustCredential(vc, serve(stale));
    expect([r.code, r.detail]).toEqual(['STATUS_LIST_INVALID', 'EXPIRED']);
    expect((await verifyHybridTrustCredential(vc, serve(undefined))).code).toBe('STATUS_LIST_UNAVAILABLE');
    // The suspension list is just as required as the revocation list.
    expect(await verifyHybridTrustCredential(vc, serve(list, null))).toMatchObject({ code: 'STATUS_LIST_UNAVAILABLE', detail: 'suspension' });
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
