/**
 * Hybrid Credential-Securing Profile (w3c-cg/atp PR #15, commit 0537a01).
 *
 * An ATP Trust Credential, and every BitstringStatusListCredential used to
 * verify it, carries TWO signatures and a verifier requires BOTH:
 *
 *   1. `atp:hybridSignature`: a compact ML-DSA-65 JWS (RFC 9964) with a
 *      detached, unencoded payload (RFC 7797). Payload = UTF-8 of RFC 8785 JCS
 *      of the "unsecured credential": the document minus exactly its top-level
 *      `proof` and `atp:hybridSignature` members.
 *   2. `proof`: a W3C Data Integrity proof, cryptosuite `eddsa-jcs-2022`,
 *      created AFTER the JWS is attached, so the Ed25519 signature also covers
 *      the JWS.
 *
 * Both keys must (a) match the e1_/pq1_ fingerprints in the issuer's path-type
 * did:atp, and (b) be referenced by the issuer DID Document's `assertionMethod`
 * at verification time. There is no classical-only path and no fallback: this
 * module never calls the legacy `verifySignatureCompat` shim.
 *
 * The module is deliberately self-contained (crypto libraries + JCS only, DID
 * resolution / status fetch / TRQP injected by the caller) so it can be proven
 * in ATP Studio before it is wired into the services here.
 *
 * Choices the draft does not pin yet are marked "PROFILE GAP".
 *
 * Status (Trust Credential section of the same draft): `credentialStatus` is an
 * array with exactly one `revocation` and exactly one `suspension`
 * BitstringStatusListEntry. A verifier resolves and checks both lists. A set
 * revocation bit makes the credential invalid (`REVOKED`). A set suspension bit
 * means the trust level must not be used for a decision; this module reports
 * that as not valid with `CREDENTIAL_SUSPENDED`, so a caller that only reads
 * `valid` stays safe.
 *
 * EXPERIMENTAL, PRE-STANDARD: ML-DSA-87. The draft names ML-DSA-65 only, and
 * a path-type did:atp's pq1_ binding is defined over an ML-DSA-65 key. For NSA
 * CNSA 2.0 (Level V) evaluation this module can also sign and verify with
 * ML-DSA-87, behind an explicit opt-in on both sides: a verifier accepts it only
 * when `experimentalPqAlgorithms` lists it, and an issuer uses it only through
 * an `ExperimentalMlDsa87HybridSigner`. Nothing here is a conformance claim; the
 * normative did:atp text goes through the ATP CG (w3c-cg/atp #12). Default
 * behaviour is unchanged: ML-DSA-65 only.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58 } from '@scure/base';
import { gunzipSync, gzipSync } from 'zlib';
import { atpJwkThumbprint } from '@atp/shared';
import { jcsCanonicalize } from '../utils/jcs.js';

export const HYBRID_SIGNATURE_PROPERTY = 'atp:hybridSignature';
export const ATP_CONTEXT_TERM = { atp: 'https://w3id.org/atp#' } as const;
export const VC_V2_CONTEXT = 'https://www.w3.org/ns/credentials/v2';

export type HybridCredentialKind = 'AtpTrustCredential' | 'BitstringStatusListCredential';
/** The third document the profile secures: a path-type did:atp DID Document (did-atp draft, PR #15). */
export type HybridDocumentKind = HybridCredentialKind | 'AtpDidDocument';

export const HYBRID_JWS_TYP: Record<HybridDocumentKind, string> = {
  AtpTrustCredential: 'application/atp-trust-credential+jws',
  BitstringStatusListCredential: 'application/atp-status-list-credential+jws',
  AtpDidDocument: 'application/atp-did-document+jws',
};

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
/** ML-DSA parameter sets this module knows. ML-DSA-87 is experimental and pre-standard (see the header). */
export type HybridPqAlgorithm = 'ML-DSA-65' | 'ML-DSA-87';
export const HYBRID_PQ_ALGORITHMS: readonly HybridPqAlgorithm[] = ['ML-DSA-65', 'ML-DSA-87'];
/** What a verifier accepts when it sets nothing: the draft as written. */
export const DEFAULT_HYBRID_PQ_ALGORITHMS: readonly HybridPqAlgorithm[] = ['ML-DSA-65'];
const PQ_PARAMETERS: Record<HybridPqAlgorithm, { publicKeyBytes: number; signatureBytes: number; scheme: typeof ml_dsa65 }> = {
  'ML-DSA-65': { publicKeyBytes: 1952, signatureBytes: 3309, scheme: ml_dsa65 },
  'ML-DSA-87': { publicKeyBytes: 2592, signatureBytes: 4627, scheme: ml_dsa87 },
};
export function isHybridPqAlgorithm(value: unknown): value is HybridPqAlgorithm {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PQ_PARAMETERS, value);
}
const JWS_HEADER_MEMBERS = ['alg', 'b64', 'crit', 'kid', 'typ'];
const FINGERPRINT_RE = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
/** Upper bound on a decompressed status list (16 MiB = 134M entries). */
const MAX_STATUS_LIST_BYTES = 16 * 1024 * 1024;

type Json = Record<string, unknown>;

/** Stable, machine-readable reasons. Do not rename: fixtures compare on these. */
export type HybridRejectCode =
  | 'NOT_AN_OBJECT' | 'DUPLICATE_MEMBER_NAME' | 'MALFORMED_JSON' | 'WRONG_DOCUMENT_TYPE' | 'CONTEXT_ATP_PREFIX_MISSING'
  | 'ISSUER_NOT_STRING' | 'ISSUER_NOT_DID_ATP' | 'ISSUER_ROOT_TYPE_OR_NO_FINGERPRINTS' | 'ISSUER_PAIRWISE' | 'ISSUER_DID_UNRESOLVED'
  | 'MISSING_HYBRID_SIGNATURE' | 'MISSING_DATA_INTEGRITY_PROOF' | 'HYBRID_SIGNATURE_NOT_A_STRING' | 'PROOF_NOT_SINGLE_OBJECT'
  | 'JWS_NOT_COMPACT' | 'JWS_PAYLOAD_ATTACHED' | 'JWS_MALFORMED' | 'JWS_HEADER_HAS_JWK' | 'JWS_HEADER_MEMBERS'
  | 'JWS_WRONG_ALG' | 'JWS_WRONG_PAYLOAD_MODE' | 'JWS_BAD_CRIT' | 'JWS_WRONG_TYP'
  | 'PROOF_WRONG_TYPE' | 'PROOF_WRONG_CRYPTOSUITE' | 'PROOF_WRONG_PURPOSE' | 'PROOF_VALUE_FORMAT' | 'PROOF_CONTEXT_MISMATCH'
  | 'ED25519_KEY_ID_MISSING' | 'ED25519_KEY_NOT_ISSUERS' | 'ED25519_KEY_NOT_IN_DID_DOCUMENT' | 'ED25519_KEY_NOT_CONTROLLED_BY_ISSUER'
  | 'ED25519_KEY_NOT_IN_ASSERTION_METHOD' | 'ED25519_KEY_FORMAT' | 'ED25519_KEY_NOT_BOUND_TO_DID'
  | 'MLDSA_KEY_ID_MISSING' | 'MLDSA_KEY_NOT_ISSUERS' | 'MLDSA_KEY_NOT_IN_DID_DOCUMENT' | 'MLDSA_KEY_NOT_CONTROLLED_BY_ISSUER'
  | 'MLDSA_KEY_NOT_IN_ASSERTION_METHOD' | 'MLDSA_KEY_FORMAT' | 'MLDSA_KEY_NOT_BOUND_TO_DID'
  | 'ED25519_KEY_NOT_IN_AUTHENTICATION' | 'MLDSA_KEY_NOT_IN_AUTHENTICATION' | 'DID_DOCUMENT_ID_MISMATCH'
  | 'KEY_OR_SIGNATURE_ENCODING' | 'KEY_LENGTH' | 'ED25519_SIGNATURE_LENGTH' | 'MLDSA_SIGNATURE_LENGTH'
  | 'BOTH_SIGNATURES_INVALID' | 'MLDSA_SIGNATURE_INVALID' | 'ED25519_SIGNATURE_INVALID'
  | 'NOT_YET_VALID' | 'EXPIRED' | 'NO_EXPIRY' | 'ISSUER_NOT_AUTHORIZED_TRQP'
  | 'SUBJECT_ID_MISSING' | 'TRUST_LEVEL_MISSING'
  | 'STATUS_ENTRY_MISSING' | 'STATUS_ENTRIES_NOT_ARRAY' | 'STATUS_ENTRY_SET_INVALID'
  | 'STATUS_ENTRY_UNSUPPORTED' | 'STATUS_INDEX_INVALID' | 'STATUS_LIST_UNAVAILABLE'
  | 'STATUS_LIST_INVALID' | 'STATUS_LIST_ISSUER_MISMATCH' | 'STATUS_LIST_ID_MISMATCH' | 'STATUS_LIST_PURPOSE_MISMATCH'
  | 'STATUS_LIST_ENCODING' | 'STATUS_LIST_NO_EXPIRY' | 'STATUS_LIST_TOO_OLD' | 'STATUS_LIST_OLDER_THAN_RECORDED' | 'STATUS_INDEX_OUT_OF_RANGE' | 'REVOKED'
  | 'CREDENTIAL_SUSPENDED'
  | 'VERIFIER_EXCEPTION';

export interface HybridVerificationResult {
  valid: boolean;
  /** 'ACCEPT' when valid, otherwise the reason. */
  code: 'ACCEPT' | HybridRejectCode;
  detail?: string;
  issuer?: string;
}

export interface HybridVerifyContext {
  /** Resolve (and verify) the issuer DID Document. Return undefined when it cannot be resolved. */
  resolveDid: (did: string) => Promise<Json | undefined> | Json | undefined;
  /** Verification time. Inject it; do not let callers default it in tests. */
  now: Date;
  /**
   * The verifier's clock-skew tolerance (PR #15 at 9e961dc names it but leaves the value open). Seconds by
   * which a `validFrom` may be ahead of `now` and still be accepted. Default 0. A status list
   * beyond it fails and never updates the high-water mark.
   * Applies to `validFrom` only: it never extends a credential or list past
   * its `validUntil`. Needed in practice because a status list is often signed
   * moments before it is checked, by a different clock.
   */
  notBeforeSkewSeconds?: number;
  /**
   * EXPERIMENTAL, PRE-STANDARD. ML-DSA parameter sets accepted for the JWS.
   * Default ['ML-DSA-65'], the draft as written. Listing 'ML-DSA-87' accepts an
   * ML-DSA-87 JWS from an issuer whose pq1_ binding is the thumbprint of an
   * ML-DSA-87 key; the JWS `alg` must equal that key's `alg`. Applies to the
   * credential and to the status list checked with it.
   */
  experimentalPqAlgorithms?: readonly HybridPqAlgorithm[];
}

export interface HybridTrustVerifyContext extends HybridVerifyContext {
  /** Fetch the status-list credential by URL. Return undefined when unavailable (verification fails closed). */
  fetchStatusList: (url: string) => Promise<unknown> | unknown;
  /**
   * TRQP check: is this DID authorized for `issue` / `AtpTrustCredential`?
   * Receives the credential so the query can be evaluated as of its `validFrom`.
   * Called only after both signatures have verified. See trqp-authorizer.ts.
   */
  isAuthorizedIssuer: (did: string, credential: Json) => Promise<boolean> | boolean;
  /**
   * PROFILE GAP: the draft sets no freshness rule for status lists, so an old,
   * genuine list can be replayed to hide a revocation. When true, a list must
   * carry `validUntil` (enforced by the hybrid check) or it is rejected.
   * Default false = behaviour exactly as the draft is written.
   */
  requireStatusListExpiry?: boolean;
  /** PROFILE GAP: reject a list whose `validFrom` is older than this many seconds. */
  maxStatusListAgeSeconds?: number;
  /**
   * Status-list high-water mark (w3c-cg/atp PR #15 at 0537a01): the greatest `validFrom` this
   * verifier has already accepted for a list id, or undefined if it has none. A list for that id
   * whose `validFrom` is earlier is rejected. How the mark is stored and protected against
   * rollback is left to the caller; the draft leaves it open.
   */
  statusListHighWaterMark?: (listId: string) => Promise<string | undefined> | string | undefined;
  /** Called with a list's id and `validFrom` once the list has been accepted, so the caller can record the mark. */
  recordStatusListValidFrom?: (listId: string, validFrom: string) => Promise<void> | void;
}

export interface HybridIssuerKeys {
  /** Path-type did:atp of the issuer (…:e1_<fp>:pq1_<fp>). */
  did: string;
  ed25519SecretKey: Uint8Array;
  mlDsa65SecretKey: Uint8Array;
  /** DID URL of the Ed25519 verification method. */
  ed25519VerificationMethod: string;
  /** DID URL of the ML-DSA-65 verification method. */
  mlDsa65VerificationMethod: string;
}

/**
 * Where the two signatures come from. Issuance never needs the private keys
 * themselves, only something that can sign with each. A production issuer
 * implements this over a key-management service (see gcp-kms-signer.ts) so the
 * keys never enter this process; tests and sandboxes use {@link localHybridSigner}.
 */
export interface HybridIssuerSigner {
  /** Path-type did:atp of the issuer (…:e1_<fp>:pq1_<fp>). */
  did: string;
  ed25519VerificationMethod: string;
  mlDsa65VerificationMethod: string;
  /** Pure Ed25519 (RFC 8032) over `message`. Must return the raw 64-byte signature. */
  signEd25519(message: Uint8Array): Promise<Uint8Array>;
  /** Pure ML-DSA-65 (FIPS 204) with an EMPTY context over `message`. Must return the raw 3309-byte signature. */
  signMlDsa65(message: Uint8Array): Promise<Uint8Array>;
}

/**
 * EXPERIMENTAL, PRE-STANDARD: an issuer whose post-quantum half is ML-DSA-87.
 * Its DID's pq1_ segment must be {@link experimentalMlDsa87Pq1Fingerprint} of
 * the ML-DSA-87 public key. Only verifiers that opt in accept what it signs.
 */
export interface ExperimentalMlDsa87HybridSigner {
  readonly pqAlgorithm: 'ML-DSA-87';
  did: string;
  ed25519VerificationMethod: string;
  mlDsa87VerificationMethod: string;
  /** Pure Ed25519 (RFC 8032) over `message`. Must return the raw 64-byte signature. */
  signEd25519(message: Uint8Array): Promise<Uint8Array>;
  /** Pure ML-DSA-87 (FIPS 204) with an EMPTY context over `message`. Must return the raw 4627-byte signature. */
  signMlDsa87(message: Uint8Array): Promise<Uint8Array>;
}

/** In-memory ML-DSA-87 issuer keys. For tests and sandboxes only. */
export interface ExperimentalMlDsa87IssuerKeys {
  did: string;
  ed25519SecretKey: Uint8Array;
  mlDsa87SecretKey: Uint8Array;
  ed25519VerificationMethod: string;
  mlDsa87VerificationMethod: string;
}

/** EXPERIMENTAL, PRE-STANDARD. A signer over in-memory ML-DSA-87 keys. For tests and sandboxes only. */
export function localExperimentalMlDsa87HybridSigner(keys: ExperimentalMlDsa87IssuerKeys): ExperimentalMlDsa87HybridSigner {
  return {
    pqAlgorithm: 'ML-DSA-87',
    did: keys.did,
    ed25519VerificationMethod: keys.ed25519VerificationMethod,
    mlDsa87VerificationMethod: keys.mlDsa87VerificationMethod,
    signEd25519: (message) => ed25519.signAsync(message, keys.ed25519SecretKey),
    signMlDsa87: async (message) => ml_dsa87.sign(message, keys.mlDsa87SecretKey),
  };
}

/** A signer over in-memory keys. For tests, sandboxes and throwaway staging issuers only. */
export function localHybridSigner(keys: HybridIssuerKeys): HybridIssuerSigner {
  return {
    did: keys.did,
    ed25519VerificationMethod: keys.ed25519VerificationMethod,
    mlDsa65VerificationMethod: keys.mlDsa65VerificationMethod,
    signEd25519: (message) => ed25519.signAsync(message, keys.ed25519SecretKey),
    // Hedged (randomized) signing is the library default.
    signMlDsa65: async (message) => ml_dsa65.sign(message, keys.mlDsa65SecretKey),
  };
}

export type AnyHybridIssuer = HybridIssuerKeys | HybridIssuerSigner | ExperimentalMlDsa87HybridSigner;

/** One shape for the signing path, whichever parameter set the issuer uses. */
interface NormalizedSigner {
  did: string;
  ed25519VerificationMethod: string;
  signEd25519(message: Uint8Array): Promise<Uint8Array>;
  pqAlgorithm: HybridPqAlgorithm;
  pqVerificationMethod: string;
  signPq(message: Uint8Array): Promise<Uint8Array>;
}

function asSigner(issuer: AnyHybridIssuer): NormalizedSigner {
  if ((issuer as ExperimentalMlDsa87HybridSigner).pqAlgorithm === 'ML-DSA-87') {
    const s = issuer as ExperimentalMlDsa87HybridSigner;
    if (typeof s.signMlDsa87 !== 'function') throw new Error('an ML-DSA-87 issuer must provide signMlDsa87');
    return { did: s.did, ed25519VerificationMethod: s.ed25519VerificationMethod, signEd25519: (m) => s.signEd25519(m), pqAlgorithm: 'ML-DSA-87', pqVerificationMethod: s.mlDsa87VerificationMethod, signPq: (m) => s.signMlDsa87(m) };
  }
  const s = typeof (issuer as HybridIssuerSigner).signEd25519 === 'function' ? (issuer as HybridIssuerSigner) : localHybridSigner(issuer as HybridIssuerKeys);
  return { did: s.did, ed25519VerificationMethod: s.ed25519VerificationMethod, signEd25519: (m) => s.signEd25519(m), pqAlgorithm: 'ML-DSA-65', pqVerificationMethod: s.mlDsa65VerificationMethod, signPq: (m) => s.signMlDsa65(m) };
}

class Reject extends Error {
  constructor(public readonly code: HybridRejectCode, public readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}
const fail = (code: HybridRejectCode, detail?: string): never => {
  throw new Reject(code, detail);
};
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
function b64uDecode(s: string): Uint8Array {
  // Buffer silently skips invalid characters; reject them instead.
  if (typeof s !== 'string' || !BASE64URL_RE.test(s) || s.length % 4 === 1) throw new Error('invalid base64url');
  return new Uint8Array(Buffer.from(s, 'base64url'));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * RFC 7638 thumbprint. Delegates to the canonical did:atp implementation
 * (@atpdeveloper/did-atp, re-exported by @atp/shared) so the fingerprints
 * checked here are byte-identical to the ones that build the DID.
 */
function jwkThumbprint(jwk: Json, _members: string[]): string {
  return atpJwkThumbprint(jwk as Record<string, string>);
}

export function ed25519PublicJwk(publicKey: Uint8Array): Json {
  return { kty: 'OKP', crv: 'Ed25519', x: b64u(publicKey) };
}
export function mlDsa65PublicJwk(publicKey: Uint8Array): Json {
  return { kty: 'AKP', alg: 'ML-DSA-65', pub: b64u(publicKey) };
}
/** EXPERIMENTAL, PRE-STANDARD. The AKP JWK of an ML-DSA-87 public key. */
export function experimentalMlDsa87PublicJwk(publicKey: Uint8Array): Json {
  if (publicKey.length !== PQ_PARAMETERS['ML-DSA-87'].publicKeyBytes) throw new Error('ML-DSA-87 public key must be 2592 bytes');
  return { kty: 'AKP', alg: 'ML-DSA-87', pub: b64u(publicKey) };
}
/**
 * EXPERIMENTAL, PRE-STANDARD. The pq1_ segment for an ML-DSA-87 key: "pq1_" + the
 * RFC 7638 thumbprint of its AKP JWK. The thumbprint covers `alg`, so it can never
 * equal the binding of an ML-DSA-65 key. The did:atp draft defines pq1_ over
 * ML-DSA-65 only; this is a proposal pending the ATP CG.
 */
export function experimentalMlDsa87Pq1Fingerprint(publicKey: Uint8Array): string {
  return `pq1_${jwkThumbprint(experimentalMlDsa87PublicJwk(publicKey), ['alg', 'kty', 'pub'])}`;
}

/**
 * Verification-method entries and `assertionMethod` references for a hybrid issuer.
 * PROFILE GAP: the draft does not fix the fragment or the method `type`; this
 * uses `#e1_<thumbprint>` / `#pq1_<thumbprint>` and `JsonWebKey`.
 */
export function hybridIssuerVerificationMethods(did: string, ed25519PublicKey: Uint8Array, mlDsa65PublicKey: Uint8Array) {
  const edJwk = ed25519PublicJwk(ed25519PublicKey);
  const pqJwk = mlDsa65PublicJwk(mlDsa65PublicKey);
  const ed25519VerificationMethod = `${did}#e1_${jwkThumbprint(edJwk, ['crv', 'kty', 'x'])}`;
  const mlDsa65VerificationMethod = `${did}#pq1_${jwkThumbprint(pqJwk, ['alg', 'kty', 'pub'])}`;
  return {
    ed25519VerificationMethod,
    mlDsa65VerificationMethod,
    verificationMethod: [
      { id: ed25519VerificationMethod, type: 'JsonWebKey', controller: did, publicKeyJwk: edJwk },
      { id: mlDsa65VerificationMethod, type: 'JsonWebKey', controller: did, publicKeyJwk: pqJwk },
    ],
    assertionMethod: [ed25519VerificationMethod, mlDsa65VerificationMethod],
  };
}

/** EXPERIMENTAL, PRE-STANDARD. {@link hybridIssuerVerificationMethods} for an ML-DSA-87 issuer. */
export function experimentalMlDsa87IssuerVerificationMethods(did: string, ed25519PublicKey: Uint8Array, mlDsa87PublicKey: Uint8Array) {
  const edJwk = ed25519PublicJwk(ed25519PublicKey);
  const pqJwk = experimentalMlDsa87PublicJwk(mlDsa87PublicKey);
  const ed25519VerificationMethod = `${did}#e1_${jwkThumbprint(edJwk, ['crv', 'kty', 'x'])}`;
  const mlDsa87VerificationMethod = `${did}#${experimentalMlDsa87Pq1Fingerprint(mlDsa87PublicKey)}`;
  return {
    ed25519VerificationMethod,
    mlDsa87VerificationMethod,
    verificationMethod: [
      { id: ed25519VerificationMethod, type: 'JsonWebKey', controller: did, publicKeyJwk: edJwk },
      { id: mlDsa87VerificationMethod, type: 'JsonWebKey', controller: did, publicKeyJwk: pqJwk },
    ],
    assertionMethod: [ed25519VerificationMethod, mlDsa87VerificationMethod],
  };
}

/** The document minus exactly its top-level `proof` and `atp:hybridSignature`. */
export function unsecuredCredential(doc: Json): Json {
  const { proof: _proof, [HYBRID_SIGNATURE_PROPERTY]: _jws, ...unsecured } = doc;
  return unsecured;
}

function dataIntegrityHashData(docWithoutProof: Json, proofConfig: Json): Uint8Array {
  return concat(sha256(utf8(jcsCanonicalize(proofConfig))), sha256(utf8(jcsCanonicalize(docWithoutProof))));
}

// ───────────────────────────── issuance ─────────────────────────────

/**
 * Secure an unsecured credential under the hybrid profile.
 * Order is normative: ML-DSA-65 JWS first, attach it, then the Ed25519 proof.
 */
export async function signHybridCredential(
  unsecured: Json,
  kind: HybridCredentialKind,
  keys: AnyHybridIssuer,
  options: { created?: string } = {}
): Promise<Json> {
  if (!isObject(unsecured)) throw new Error('credential must be a JSON object');
  if ('proof' in unsecured || HYBRID_SIGNATURE_PROPERTY in unsecured) {
    throw new Error('credential is already secured; pass the unsecured credential');
  }
  if (unsecured.issuer !== keys.did) throw new Error('credential issuer must equal the signing DID');
  if (!Array.isArray(unsecured.type) || !unsecured.type.includes(kind)) throw new Error(`credential type must include ${kind}`);
  const ctx = unsecured['@context'];
  if (!Array.isArray(ctx) || !ctx.some((c) => isObject(c) && c.atp === ATP_CONTEXT_TERM.atp)) {
    throw new Error('@context must map the atp prefix to https://w3id.org/atp#');
  }

  return secureHybridDocument(unsecured, kind, 'assertionMethod', asSigner(keys), options.created);
}

/**
 * The profile's signing order, shared by credentials, status lists and DID
 * Documents: ML-DSA-65 JWS first, attach it, then the Ed25519 proof over the
 * document that retains the JWS.
 */
async function secureHybridDocument(
  unsecured: Json,
  kind: HybridDocumentKind,
  proofPurpose: 'assertionMethod' | 'authentication',
  signer: NormalizedSigner,
  created?: string
): Promise<Json> {
  // 1. Detached, unencoded-payload ML-DSA JWS over JCS(unsecured document). ML-DSA-65 unless the
  //    issuer is an explicit (experimental) ML-DSA-87 signer.
  const header = { alg: signer.pqAlgorithm, b64: false, crit: ['b64'], kid: signer.pqVerificationMethod, typ: HYBRID_JWS_TYP[kind] };
  const headerB64 = b64u(utf8(JSON.stringify(header)));
  const signingInput = concat(utf8(`${headerB64}.`), utf8(jcsCanonicalize(unsecured)));
  const pqSignature = await signer.signPq(signingInput);
  if (!(pqSignature instanceof Uint8Array) || pqSignature.length !== PQ_PARAMETERS[signer.pqAlgorithm].signatureBytes) {
    throw new Error(`signer returned an ${signer.pqAlgorithm} signature of the wrong length`);
  }
  const withJws: Json = { ...unsecured, [HYBRID_SIGNATURE_PROPERTY]: `${headerB64}..${b64u(pqSignature)}` };

  // 2. eddsa-jcs-2022 over the document that now retains the JWS.
  const proofConfig: Json = {
    '@context': withJws['@context'],
    type: 'DataIntegrityProof',
    cryptosuite: 'eddsa-jcs-2022',
    created: created ?? new Date().toISOString(),
    verificationMethod: signer.ed25519VerificationMethod,
    proofPurpose,
  };
  const edSignature = await signer.signEd25519(dataIntegrityHashData(withJws, proofConfig));
  if (!(edSignature instanceof Uint8Array) || edSignature.length !== ED25519_SIGNATURE_BYTES) {
    throw new Error('signer returned an Ed25519 signature of the wrong length');
  }
  return { ...withJws, proof: { ...proofConfig, proofValue: `z${base58.encode(edSignature)}` } };
}

/**
 * Secure a path-type did:atp DID Document (did-atp draft, PR #15): same two
 * mechanisms, JWS `typ` application/atp-did-document+jws, and both keys under
 * `authentication`. The document must already list both verification methods.
 */
export async function signHybridDidDocument(
  unsecured: Json,
  issuer: AnyHybridIssuer,
  options: { created?: string } = {}
): Promise<Json> {
  const signer = asSigner(issuer);
  if (!isObject(unsecured)) throw new Error('DID Document must be a JSON object');
  if ('proof' in unsecured || HYBRID_SIGNATURE_PROPERTY in unsecured) throw new Error('DID Document is already secured');
  if (unsecured.id !== signer.did) throw new Error('DID Document id must equal the signing DID');
  const ctx = unsecured['@context'];
  if (!Array.isArray(ctx) || !ctx.some((c) => isObject(c) && c.atp === ATP_CONTEXT_TERM.atp)) {
    throw new Error('@context must map the atp prefix to https://w3id.org/atp#');
  }
  return secureHybridDocument(unsecured, 'AtpDidDocument', 'authentication', signer, options.created);
}

export type TrustStatusPurpose = 'revocation' | 'suspension';
export interface TrustStatusLocation {
  statusListCredential: string;
  statusListIndex: number;
}

/**
 * The `credentialStatus` value the draft requires on a Trust Credential: an array with
 * exactly one `revocation` entry and exactly one `suspension` entry. The two entries
 * must name different lists, because a list carries one purpose.
 */
export function buildTrustCredentialStatus(input: { revocation: TrustStatusLocation; suspension: TrustStatusLocation }): Json[] {
  const entry = (purpose: TrustStatusPurpose, at: TrustStatusLocation): Json => {
    if (!at?.statusListCredential || !Number.isSafeInteger(at.statusListIndex) || at.statusListIndex < 0) {
      throw new Error(`${purpose} status needs statusListCredential and a non-negative statusListIndex`);
    }
    return {
      id: `${at.statusListCredential}#${at.statusListIndex}`,
      type: 'BitstringStatusListEntry',
      statusPurpose: purpose,
      statusListIndex: String(at.statusListIndex),
      statusListCredential: at.statusListCredential,
    };
  };
  if (input.revocation?.statusListCredential === input.suspension?.statusListCredential) {
    throw new Error('revocation and suspension must use different status lists');
  }
  return [entry('revocation', input.revocation), entry('suspension', input.suspension)];
}

/**
 * Build an unsecured BitstringStatusListCredential (index 0 is the leftmost bit).
 * `statusPurpose` defaults to `revocation`. `setIndexes` are the indexes whose bit is
 * set; `revokedIndexes` is the older name for the same thing and is still accepted.
 */
export function buildStatusListCredential(input: {
  id: string;
  issuer: string;
  validFrom: string;
  validUntil?: string;
  statusPurpose?: TrustStatusPurpose;
  setIndexes?: number[];
  revokedIndexes?: number[];
  sizeInBits?: number;
}): Json {
  const bits = new Uint8Array(Math.ceil((input.sizeInBits ?? 131072) / 8));
  for (const i of input.setIndexes ?? input.revokedIndexes ?? []) {
    if (!Number.isInteger(i) || i < 0 || i >= bits.length * 8) throw new Error(`status index ${i} out of range`);
    bits[i >> 3] |= 1 << (7 - (i & 7));
  }
  const doc: Json = {
    '@context': [VC_V2_CONTEXT, { ...ATP_CONTEXT_TERM }],
    id: input.id,
    type: ['VerifiableCredential', 'BitstringStatusListCredential'],
    issuer: input.issuer,
    validFrom: input.validFrom,
    credentialSubject: {
      id: `${input.id}#list`,
      type: 'BitstringStatusList',
      statusPurpose: input.statusPurpose ?? 'revocation',
      encodedList: `u${b64u(gzipSync(bits))}`,
    },
  };
  if (input.validUntil) doc.validUntil = input.validUntil;
  return doc;
}

// ───────────────────────────── verification ─────────────────────────────

/** The did:atp pairwise pseudonym segment: p_ followed by exactly 32 lowercase hex digits. */
const PAIRWISE_SEGMENT = /^p_[0-9a-f]{32}$/;

/**
 * Parse JSON text, rejecting duplicate member names. JSON.parse keeps the last
 * duplicate while other parsers keep the first, so one signed text could be
 * read as two different credentials. Use this on anything received as text.
 * The draft requires this for every JSON value a verifier relies on (PR #15 at 9e961dc).
 */
export function parseJsonRejectingDuplicates(text: string): unknown {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i])) i++;
  };
  const bad = (): never => fail('MALFORMED_JSON', `at offset ${i}`);
  const str = (): string => {
    const start = i;
    if (text[i] !== '"') bad();
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) bad();
    i++;
    try {
      return JSON.parse(text.slice(start, i));
    } catch {
      return bad();
    }
  };
  const value = (): unknown => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      // Null-prototype object so "__proto__" is an ordinary member name.
      const out: Json = Object.create(null);
      const seen = new Set<string>();
      ws();
      if (text[i] === '}') {
        i++;
        return out;
      }
      for (;;) {
        ws();
        const k = str();
        if (seen.has(k)) fail('DUPLICATE_MEMBER_NAME', k);
        seen.add(k);
        ws();
        if (text[i] !== ':') bad();
        i++;
        out[k] = value();
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return out;
        }
        bad();
      }
    }
    if (c === '[') {
      i++;
      const out: unknown[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return out;
      }
      for (;;) {
        out.push(value());
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return out;
        }
        bad();
      }
    }
    if (c === '"') return str();
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!m) bad();
    i += m![0].length;
    return JSON.parse(m![0]);
  };
  const result = value();
  ws();
  if (i !== text.length) bad();
  return result;
}

function parseIssuerDid(did: string): { e1: string; pq1: string } {
  if (!did.startsWith('did:atp:')) fail('ISSUER_NOT_DID_ATP');
  const segments = did.split(':');
  const pq = segments[segments.length - 1] ?? '';
  const e = segments[segments.length - 2] ?? '';
  if (!pq.startsWith('pq1_') || !e.startsWith('e1_') || !FINGERPRINT_RE.test(pq.slice(4)) || !FINGERPRINT_RE.test(e.slice(3))) {
    fail('ISSUER_ROOT_TYPE_OR_NO_FINGERPRINTS');
  }
  return { e1: e.slice(3), pq1: pq.slice(4) };
}

function authorizedKey(didDocument: Json, issuer: string, methodId: unknown, role: 'ED25519' | 'MLDSA', relationship: 'assertionMethod' | 'authentication' = 'assertionMethod'): Json {
  if (typeof methodId !== 'string') return fail(`${role}_KEY_ID_MISSING`);
  if (!methodId.startsWith(`${issuer}#`)) fail(`${role}_KEY_NOT_ISSUERS`, methodId);
  const methods = Array.isArray(didDocument.verificationMethod) ? didDocument.verificationMethod : [];
  const method = methods.find((m) => isObject(m) && m.id === methodId) as Json | undefined;
  if (!method) return fail(`${role}_KEY_NOT_IN_DID_DOCUMENT`);
  if (method.controller !== issuer) fail(`${role}_KEY_NOT_CONTROLLED_BY_ISSUER`);
  const references = Array.isArray(didDocument[relationship]) ? (didDocument[relationship] as unknown[]) : [];
  const referenced = references.some((r) => r === methodId || (isObject(r) && r.id === methodId && r.controller === issuer));
  if (!referenced) fail(relationship === 'authentication' ? `${role}_KEY_NOT_IN_AUTHENTICATION` : `${role}_KEY_NOT_IN_ASSERTION_METHOD`);
  if (!isObject(method.publicKeyJwk)) return fail(`${role}_KEY_FORMAT`);
  return method.publicKeyJwk;
}

async function verifyHybridOrThrow(doc: unknown, kind: HybridDocumentKind, ctx: HybridVerifyContext): Promise<{ issuer: string }> {
  if (!isObject(doc)) return fail('NOT_AN_OBJECT');
  // A DID Document is its own key source: the keys that sign it are the keys it lists, and they
  // are bound to the DID by the two fingerprints. Credentials look their issuer's keys up instead.
  const isDidDocument = kind === 'AtpDidDocument';
  const relationship = isDidDocument ? 'authentication' : 'assertionMethod';
  if (!isDidDocument && (!Array.isArray(doc.type) || !doc.type.includes('VerifiableCredential') || !doc.type.includes(kind))) fail('WRONG_DOCUMENT_TYPE');
  // PROFILE GAP: issuer as an object ({ id }) is not addressed by the draft; only the string form is accepted.
  const issuerValue = isDidDocument ? doc.id : doc.issuer;
  if (typeof issuerValue !== 'string') return fail('ISSUER_NOT_STRING');
  const issuer = issuerValue;
  const fingerprints = parseIssuerDid(issuer);
  // Only a path-type did:atp with both fingerprints may issue a credential or status list under this
  // profile; a pairwise identifier (a path segment matching the did:atp pseudonym grammar, p_ followed
  // by exactly 32 lowercase hex digits) may not. A human-readable label that merely starts with p_ is
  // not a pseudonym. A pairwise DID's own DID Document is still verified as usual.
  if (!isDidDocument && issuer.split(':').slice(3).some((segment) => PAIRWISE_SEGMENT.test(segment))) fail('ISSUER_PAIRWISE');

  // Both mechanisms are required. Nothing in the document can select a weaker profile.
  const jws = doc[HYBRID_SIGNATURE_PROPERTY];
  const proof = doc.proof;
  if (jws === undefined) return fail('MISSING_HYBRID_SIGNATURE');
  if (proof === undefined) return fail('MISSING_DATA_INTEGRITY_PROOF');
  if (typeof jws !== 'string') return fail('HYBRID_SIGNATURE_NOT_A_STRING');
  // The draft requires exactly one Data Integrity proof object; a proof set or chain is rejected.
  if (!isObject(proof)) return fail('PROOF_NOT_SINGLE_OBJECT');
  // "The ATP context MUST map the atp prefix to https://w3id.org/atp#." The issuer side has always
  // enforced this; a verifier has to as well, or `atp:hybridSignature` names nothing. Checked after
  // the two mechanisms are known to be present, so a legacy single-signature document is still
  // reported as missing its hybrid signature.
  if (!isDidDocument) {
    const context = doc['@context'];
    if (!Array.isArray(context) || !context.some((c) => isObject(c) && c.atp === ATP_CONTEXT_TERM.atp)) fail('CONTEXT_ATP_PREFIX_MISSING');
  }

  // JWS shape: compact, detached (RFC 7515 App. F), unencoded payload (RFC 7797).
  const parts = jws.split('.');
  if (parts.length !== 3) fail('JWS_NOT_COMPACT');
  const [headerB64, payloadB64, signatureB64] = parts;
  if (payloadB64 !== '') fail('JWS_PAYLOAD_ATTACHED');
  let header: unknown;
  let pqSignature: Uint8Array;
  try {
    header = parseJsonRejectingDuplicates(new TextDecoder('utf-8', { fatal: true }).decode(b64uDecode(headerB64)));
    pqSignature = b64uDecode(signatureB64);
  } catch (e) {
    // A duplicate member in the protected header is its own failure (RFC 7515 would let a parser keep the last one).
    if (e instanceof Reject) throw e;
    return fail('JWS_MALFORMED');
  }
  if (!isObject(header)) return fail('JWS_MALFORMED');
  const headerKeys = Object.keys(header).sort();
  if (headerKeys.includes('jwk')) fail('JWS_HEADER_HAS_JWK');
  if (!sameJson(headerKeys, JWS_HEADER_MEMBERS)) fail('JWS_HEADER_MEMBERS', headerKeys.join(','));
  const acceptedPq = ctx.experimentalPqAlgorithms ?? DEFAULT_HYBRID_PQ_ALGORITHMS;
  const pqAlg = header.alg;
  if (!isHybridPqAlgorithm(pqAlg) || !acceptedPq.includes(pqAlg)) return fail('JWS_WRONG_ALG', String(header.alg));
  const pqParameters = PQ_PARAMETERS[pqAlg];
  if (header.b64 !== false) fail('JWS_WRONG_PAYLOAD_MODE');
  if (!sameJson(header.crit, ['b64'])) fail('JWS_BAD_CRIT');
  if (header.typ !== HYBRID_JWS_TYP[kind]) fail('JWS_WRONG_TYP', String(header.typ));

  // Data Integrity proof configuration.
  if (proof.type !== 'DataIntegrityProof') fail('PROOF_WRONG_TYPE');
  if (proof.cryptosuite !== 'eddsa-jcs-2022') fail('PROOF_WRONG_CRYPTOSUITE');
  // PROFILE GAP: the did-atp draft does not name the proof purpose of a DID Document's proof; the
  // production SDK writes `authentication`, and did:wba-style documents use `assertionMethod`.
  if (isDidDocument ? proof.proofPurpose !== 'authentication' && proof.proofPurpose !== 'assertionMethod' : proof.proofPurpose !== 'assertionMethod') fail('PROOF_WRONG_PURPOSE');
  if (typeof proof.proofValue !== 'string' || !proof.proofValue.startsWith('z')) return fail('PROOF_VALUE_FORMAT');
  // eddsa-jcs-2022 verification, context step: when the proof carries @context,
  // the document's @context must START WITH it, and the proof's @context then
  // REPLACES the document's for the Ed25519 hash (see `ed25519Document` below).
  const proofContext = proof['@context'];
  if (proofContext !== undefined) {
    const docContext = doc['@context'];
    if (!Array.isArray(docContext) || !Array.isArray(proofContext) || proofContext.length === 0 ||
        !sameJson(docContext.slice(0, proofContext.length), proofContext)) {
      fail('PROOF_CONTEXT_MISMATCH');
    }
  }

  // Key bindings and authorization, resolved now (not at issuance time).
  const didDocument = isDidDocument ? doc : await ctx.resolveDid(issuer);
  if (!isObject(didDocument) || didDocument.id !== issuer) return fail('ISSUER_DID_UNRESOLVED');
  const edJwk = authorizedKey(didDocument, issuer, proof.verificationMethod, 'ED25519', relationship);
  const pqJwk = authorizedKey(didDocument, issuer, header.kid, 'MLDSA', relationship);
  if (edJwk.kty !== 'OKP' || edJwk.crv !== 'Ed25519') fail('ED25519_KEY_FORMAT');
  // The key's own parameter set must be the JWS's. The pq1_ thumbprint covers `alg`, so this also
  // ties the parameter set to the DID: an ML-DSA-65 binding can never match an ML-DSA-87 key.
  if (pqJwk.kty !== 'AKP' || pqJwk.alg !== pqAlg) fail('MLDSA_KEY_FORMAT');
  let edThumb: string;
  let pqThumb: string;
  try {
    edThumb = jwkThumbprint(edJwk, ['crv', 'kty', 'x']);
    pqThumb = jwkThumbprint(pqJwk, ['alg', 'kty', 'pub']);
  } catch {
    return fail('KEY_OR_SIGNATURE_ENCODING');
  }
  if (edThumb !== fingerprints.e1) fail('ED25519_KEY_NOT_BOUND_TO_DID');
  if (pqThumb !== fingerprints.pq1) fail('MLDSA_KEY_NOT_BOUND_TO_DID');
  let edPublicKey: Uint8Array;
  let pqPublicKey: Uint8Array;
  let edSignature: Uint8Array;
  try {
    edPublicKey = b64uDecode(edJwk.x as string);
    pqPublicKey = b64uDecode(pqJwk.pub as string);
    edSignature = base58.decode(proof.proofValue.slice(1));
  } catch {
    return fail('KEY_OR_SIGNATURE_ENCODING');
  }
  if (edPublicKey.length !== ED25519_PUBLIC_KEY_BYTES || pqPublicKey.length !== pqParameters.publicKeyBytes) fail('KEY_LENGTH');
  if (edSignature.length !== ED25519_SIGNATURE_BYTES) fail('ED25519_SIGNATURE_LENGTH');
  if (pqSignature.length !== pqParameters.signatureBytes) fail('MLDSA_SIGNATURE_LENGTH');

  // Mechanism 1: ML-DSA over  BASE64URL(header) || '.' || JCS(unsecured credential).
  let pqValid = false;
  try {
    const signingInput = concat(utf8(`${headerB64}.`), utf8(jcsCanonicalize(unsecuredCredential(doc))));
    pqValid = pqParameters.scheme.verify(pqSignature, signingInput, pqPublicKey);
  } catch {
    pqValid = false;
  }

  // Mechanism 2: eddsa-jcs-2022 over the document that retains the JWS.
  let edValid = false;
  try {
    const { proof: _p, ...docWithoutProof } = doc;
    const { proofValue: _v, ...proofConfig } = proof;
    // Standard transformation: the proof's @context stands in for the document's.
    // A generic Data Integrity verifier therefore tolerates context entries
    // appended after signing. The ML-DSA-65 JWS above covers the document's
    // actual @context, so under this profile such an append is still rejected.
    const ed25519Document = proofContext === undefined ? docWithoutProof : { ...docWithoutProof, '@context': proofContext };
    edValid = await ed25519.verifyAsync(edSignature, dataIntegrityHashData(ed25519Document, proofConfig), edPublicKey);
  } catch {
    edValid = false;
  }

  // Always evaluate both, then require both. A single valid signature is a failure.
  if (!pqValid && !edValid) fail('BOTH_SIGNATURES_INVALID');
  if (!pqValid) fail('MLDSA_SIGNATURE_INVALID');
  if (!edValid) fail('ED25519_SIGNATURE_INVALID');

  // Validity window: facts from the unsecured credential (protected by both signatures).
  // `proof.created` is protected by Ed25519 only and is never used for a decision.
  const now = ctx.now.getTime();
  if (doc.validFrom !== undefined && !(Date.parse(String(doc.validFrom)) <= now + (ctx.notBeforeSkewSeconds ?? 0) * 1000)) fail('NOT_YET_VALID');
  if (doc.validUntil !== undefined && !(Date.parse(String(doc.validUntil)) > now)) fail('EXPIRED');
  return { issuer };
}

function toResult(e: unknown): HybridVerificationResult {
  if (e instanceof Reject) return { valid: false, code: e.code, detail: e.detail };
  // Fail closed on anything unexpected.
  return { valid: false, code: 'VERIFIER_EXCEPTION', detail: e instanceof Error ? e.message : String(e) };
}

/** Verify the hybrid securing of one credential or status list. Never throws; fails closed. */
export async function verifyHybridCredential(doc: unknown, kind: HybridCredentialKind, ctx: HybridVerifyContext): Promise<HybridVerificationResult> {
  try {
    const { issuer } = await verifyHybridOrThrow(doc, kind, ctx);
    return { valid: true, code: 'ACCEPT', issuer };
  } catch (e) {
    return toResult(e);
  }
}

/**
 * Verify a fetched path-type did:atp DID Document for `expectedDid`: its id is that DID, both keys
 * are listed under `authentication` and match the DID's e1_/pq1_ fingerprints, and both signatures
 * verify. Resolution MUST fail if either binding fails. Never throws; fails closed.
 */
export async function verifyHybridDidDocument(
  doc: unknown,
  expectedDid: string,
  now: Date = new Date(),
  options: Pick<HybridVerifyContext, 'experimentalPqAlgorithms'> = {}
): Promise<HybridVerificationResult> {
  try {
    if (!isObject(doc)) return fail('NOT_AN_OBJECT');
    if (doc.id !== expectedDid) return fail('DID_DOCUMENT_ID_MISMATCH');
    const { issuer } = await verifyHybridOrThrow(doc, 'AtpDidDocument', { now, resolveDid: () => undefined, ...options });
    return { valid: true, code: 'ACCEPT', issuer };
  } catch (e) {
    return toResult(e);
  }
}

/** Fetch, verify and read one status list entry. Fails closed on anything missing or wrong. */
async function statusBitIsSet(
  entry: { purpose: TrustStatusPurpose; index: number; url: string },
  issuer: string,
  ctx: HybridTrustVerifyContext
): Promise<boolean> {
  let list = await ctx.fetchStatusList(entry.url);
  if (list === undefined || list === null) return fail('STATUS_LIST_UNAVAILABLE', entry.purpose);
  let listIssuer: string;
  try {
    if (typeof list === 'string') list = parseJsonRejectingDuplicates(list);
    listIssuer = (await verifyHybridOrThrow(list, 'BitstringStatusListCredential', ctx)).issuer;
  } catch (e) {
    if (e instanceof Reject) return fail('STATUS_LIST_INVALID', e.code);
    throw e;
  }
  const listDoc = list as Json;
  // Status-publication authority: same issuer DID as the credential, no delegation in this profile.
  if (listIssuer !== issuer) fail('STATUS_LIST_ISSUER_MISMATCH');
  if (listDoc.id !== entry.url) fail('STATUS_LIST_ID_MISMATCH');
  if (ctx.requireStatusListExpiry && !listDoc.validUntil) fail('STATUS_LIST_NO_EXPIRY');
  if (ctx.maxStatusListAgeSeconds !== undefined) {
    const issuedAt = Date.parse(String(listDoc.validFrom));
    if (!(ctx.now.getTime() - issuedAt <= ctx.maxStatusListAgeSeconds * 1000)) fail('STATUS_LIST_TOO_OLD');
  }
  const subject = listDoc.credentialSubject;
  // PROFILE GAP: Bitstring Status List allows a list to carry several purposes. One bit cannot mean
  // both revoked and suspended, so a list here must carry exactly the entry's purpose.
  if (!isObject(subject) || subject.type !== 'BitstringStatusList' || subject.statusPurpose !== entry.purpose) {
    return fail('STATUS_LIST_PURPOSE_MISMATCH');
  }
  if (typeof subject.encodedList !== 'string' || !subject.encodedList.startsWith('u')) return fail('STATUS_LIST_ENCODING');
  let bits: Uint8Array;
  try {
    // Decompress only after both signatures verified, and with a hard size cap.
    bits = gunzipSync(b64uDecode(subject.encodedList.slice(1)), { maxOutputLength: MAX_STATUS_LIST_BYTES });
  } catch {
    return fail('STATUS_LIST_ENCODING');
  }
  if (entry.index >= bits.length * 8) fail('STATUS_INDEX_OUT_OF_RANGE');
  const listValidFrom = String(listDoc.validFrom);
  if (ctx.statusListHighWaterMark) {
    const recorded = await ctx.statusListHighWaterMark(entry.url);
    if (recorded !== undefined && !(Date.parse(listValidFrom) >= Date.parse(recorded))) fail('STATUS_LIST_OLDER_THAN_RECORDED');
  }
  if (ctx.recordStatusListValidFrom && typeof listDoc.validFrom === 'string') await ctx.recordStatusListValidFrom(entry.url, listDoc.validFrom);
  return ((bits[entry.index >> 3] >> (7 - (entry.index & 7))) & 1) === 1;
}

/**
 * Full presented-credential check: hybrid securing, TRQP issuer authorization, expiry, the
 * required claims, and both status entries (revocation and suspension), each through a
 * hybrid-secured status list from the SAME issuer.
 * Accepts an object or JSON text (text is parsed with duplicate-name rejection).
 */
export async function verifyHybridTrustCredential(input: unknown, ctx: HybridTrustVerifyContext): Promise<HybridVerificationResult> {
  try {
    const vc = typeof input === 'string' ? parseJsonRejectingDuplicates(input) : input;
    const { issuer } = await verifyHybridOrThrow(vc, 'AtpTrustCredential', ctx);
    const credential = vc as Json;
    let authorized = false;
    try {
      authorized = (await ctx.isAuthorizedIssuer(issuer, credential)) === true;
    } catch {
      authorized = false; // an unreachable or failing registry is "not authorized"
    }
    if (!authorized) fail('ISSUER_NOT_AUTHORIZED_TRQP');
    if (!credential.validUntil) fail('NO_EXPIRY');

    // Schema facts the draft requires of the credential itself.
    const subject = credential.credentialSubject;
    if (!isObject(subject) || typeof subject.id !== 'string' || subject.id.length === 0) return fail('SUBJECT_ID_MISSING');
    if (typeof subject.trustLevel !== 'string' || subject.trustLevel.length === 0) return fail('TRUST_LEVEL_MISSING');

    // credentialStatus MUST be an array with exactly one revocation and exactly one suspension entry.
    const status = credential.credentialStatus;
    if (status === undefined || status === null) return fail('STATUS_ENTRY_MISSING');
    if (!Array.isArray(status)) return fail('STATUS_ENTRIES_NOT_ARRAY');
    // PROFILE GAP: the draft does not say whether entries with other purposes may sit beside the two
    // required ones. This verifier accepts exactly two entries and nothing else.
    if (status.length !== 2 || !status.every(isObject)) return fail('STATUS_ENTRY_SET_INVALID');
    const entries = status as Json[];
    const revocation = entries.filter((e) => e.statusPurpose === 'revocation');
    const suspension = entries.filter((e) => e.statusPurpose === 'suspension');
    if (revocation.length !== 1 || suspension.length !== 1) return fail('STATUS_ENTRY_SET_INVALID', 'need exactly one revocation and one suspension entry');

    // Validate both entries before fetching anything, then check both lists. Both are required:
    // an unavailable or invalid list of either purpose fails the credential.
    const checked = [revocation[0], suspension[0]].map((entry) => {
      if (entry.type !== 'BitstringStatusListEntry') fail('STATUS_ENTRY_UNSUPPORTED');
      const index = typeof entry.statusListIndex === 'string' && /^\d+$/.test(entry.statusListIndex) ? Number(entry.statusListIndex) : NaN;
      if (!Number.isSafeInteger(index)) fail('STATUS_INDEX_INVALID');
      if (typeof entry.statusListCredential !== 'string') return fail('STATUS_ENTRY_UNSUPPORTED');
      return { purpose: entry.statusPurpose as TrustStatusPurpose, index, url: entry.statusListCredential };
    });
    const bitSet: Record<TrustStatusPurpose, boolean> = { revocation: false, suspension: false };
    for (const entry of checked) {
      bitSet[entry.purpose] = await statusBitIsSet(entry, issuer, ctx);
    }
    // Revocation is permanent and wins over suspension.
    if (bitSet.revocation) fail('REVOKED');
    // The draft: the relying party MUST NOT map the trust level into a policy decision.
    if (bitSet.suspension) fail('CREDENTIAL_SUSPENDED');
    return { valid: true, code: 'ACCEPT', issuer };
  } catch (e) {
    return toResult(e);
  }
}
