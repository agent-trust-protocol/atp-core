/**
 * EXPERIMENTAL TEST SUPPORT. Not a product surface, not exported by the service.
 *
 * A reference verifier for PR #52's VC Profile (w3c-cg/ai-agent-protocol pull 52,
 * `agent-authorization.html` Section 11.4, read at commit 42fcb59), with the two
 * ATP Hybrid switches the harness exists to test:
 *
 *   credentialProof: 'classical' | 'hybrid'   credentials and status lists
 *   vpProof:         'classical' | 'hybrid'   the holder's presentation proof
 *
 * 'classical' is PR #52 as written: one `eddsa-jcs-2022` proof is required.
 * 'hybrid' additionally REQUIRES an ML-DSA proof in the same proof set, from the
 * same controller, and both must verify (AND, never OR). The requirement lives
 * in the verifier's policy, not in the document: a proof set can be stripped to
 * its Ed25519 proof without breaking that proof, so only a pinned profile
 * rejects the downgrade.
 *
 * A proof whose cryptosuite the verifier supports is always verified when
 * present, even if the policy does not require it. A proof it does not support
 * is ignored or rejected according to `unsupportedProofs`.
 *
 * The steps run in Section 11.4's order and fail closed. Reject codes are for
 * tests and audit; PR #52 says the requester gets no hint of which step failed.
 *
 * Not modelled: Section 6.2 DID method validation (did:wba e1_ binding), SSRF
 * controls on status fetches, the 300 s status cache, session mode.
 */
import { gunzipSync } from 'zlib';
import { parseJsonRejectingDuplicates } from '../../services/hybrid-credential.js';
import { checkProof, EDDSA_SUITE, isPqSuite, MLDSA65_SUITE, proofsOf, type Cryptosuite, type Json } from './proof-set.js';

export const PR52_PROFILE = 'anp.authorization.vc.v1-draft2';
export const VC_V2_CONTEXT = 'https://www.w3.org/ns/credentials/v2';
export const ANP_AUTHORIZATION_CONTEXT = 'https://agent-network-protocol.com/contexts/authorization/v1';
export const DELEGATION_TYPE = 'ANPAgentDelegationCredential';
export const ROLE_TYPE = 'ANPAgentRoleCredential';
const AUTHORIZATION_TYPES = [DELEGATION_TYPE, ROLE_TYPE];

/** PR #52: "implementations MUST support at least 16 KiB and enforce a finite configured maximum". */
export const PR52_MIN_SUPPORTED_BYTES = 16 * 1024;
/** The post-quantum size profile this harness proposes. Not in PR #52. */
export const PQ_PROFILE_MAX_BYTES = 32 * 1024;

export type ProofRequirement = 'classical' | 'hybrid';

export interface VerifierPolicy {
  credentialProof: ProofRequirement;
  vpProof: ProofRequirement;
  supportedCryptosuites: readonly Cryptosuite[];
  /** What to do with a proof whose cryptosuite is not supported. */
  unsupportedProofs: 'ignore' | 'reject';
  /** false = `proof` must be a single object, the literal reading of PR #52's field tables. */
  acceptProofSets: boolean;
  maxPresentationBytes: number;
  contextAllowlist: readonly string[];
  clockSkewSeconds: number;
  presentationMaxAgeSeconds: number;
}

const BASE_POLICY = {
  maxPresentationBytes: PR52_MIN_SUPPORTED_BYTES,
  contextAllowlist: [VC_V2_CONTEXT, ANP_AUTHORIZATION_CONTEXT],
  clockSkewSeconds: 60,
  presentationMaxAgeSeconds: 300,
} as const;

/** A PR #52 verifier that knows only `eddsa-jcs-2022` and skips proofs it does not understand. */
export const PR52_VERIFIER: VerifierPolicy = {
  ...BASE_POLICY, credentialProof: 'classical', vpProof: 'classical',
  supportedCryptosuites: [EDDSA_SUITE], unsupportedProofs: 'ignore', acceptProofSets: true,
};
/**
 * A PR #52 verifier that reads step 1 ("reject ... unsupported cryptosuites") and the singular
 * "proof is a DataIntegrityProof" literally. PR #52 does not say which reading is intended.
 */
export const PR52_STRICT_VERIFIER: VerifierPolicy = { ...PR52_VERIFIER, unsupportedProofs: 'reject', acceptProofSets: false };
/** ATP Hybrid default: hybrid credentials, classical presentation proof, PR #52's 16 KiB. */
export const ATP_HYBRID_VERIFIER: VerifierPolicy = {
  ...BASE_POLICY, credentialProof: 'hybrid', vpProof: 'classical',
  supportedCryptosuites: [EDDSA_SUITE, MLDSA65_SUITE], unsupportedProofs: 'reject', acceptProofSets: true,
};
/** ATP Hybrid with `vpProof: hybrid`. Needs the larger size profile to carry two credentials. */
export const ATP_HYBRID_VP_VERIFIER: VerifierPolicy = { ...ATP_HYBRID_VERIFIER, vpProof: 'hybrid', maxPresentationBytes: PQ_PROFILE_MAX_BYTES };

export interface PresentationTransaction {
  challenge: string;
  requesterDid: string;
  profile: string;
  domain: string;
  credentialTypes: string[];
  mode: 'operation' | 'session';
  resource: string;
  actions: string[];
  expiresAt: Date;
  /** The stored operation's amount, when the resource side documents one. */
  amount?: { value: string; currency: string };
  /** Role credentials: business-action URIs the verifier's documented correspondence maps this operation to. */
  businessActions?: string[];
  /** Types of attached (non-authorization) credentials the verifier asked for. */
  attachedCredentialTypes?: string[];
}

/** Single-use challenge store. `consume` is the atomic step PR #52 requires. */
export class TransactionStore {
  private readonly open = new Map<string, PresentationTransaction>();
  private readonly consumed = new Set<string>();
  add(transaction: PresentationTransaction): void {
    this.open.set(transaction.challenge, transaction);
  }
  get(challenge: string): PresentationTransaction | undefined {
    return this.open.get(challenge);
  }
  wasConsumed(challenge: string): boolean {
    return this.consumed.has(challenge);
  }
  consume(challenge: string): boolean {
    if (!this.open.delete(challenge)) return false;
    this.consumed.add(challenge);
    return true;
  }
}

export interface VerifierContext {
  policy: VerifierPolicy;
  now: Date;
  transactions: TransactionStore;
  resolveDid: (did: string) => Promise<Json | undefined> | Json | undefined;
  /** Return undefined, or throw, when the list cannot be fetched. Verification fails closed. */
  fetchStatusList: (url: string) => Promise<unknown> | unknown;
  /** Step 7: local trust policy. The credential cannot establish this itself. */
  isTrustedIssuer: (issuerDid: string, credential: Json) => Promise<boolean> | boolean;
}

type ProofScope = 'VP' | 'VC' | 'STATUS';
type ProofFailure =
  | 'PROOF_MISSING' | 'PROOF_MALFORMED' | 'PROOF_SET_NOT_ACCEPTED' | 'UNSUPPORTED_CRYPTOSUITE' | 'DUPLICATE_PROOF'
  | 'ED25519_PROOF_MISSING' | 'PQ_PROOF_REQUIRED' | 'PROOF_WRONG_PURPOSE'
  | 'ED25519_KEY_NOT_AUTHORIZED' | 'MLDSA_KEY_NOT_AUTHORIZED' | 'KEY_SUITE_MISMATCH'
  | 'BOTH_PROOFS_INVALID' | 'ED25519_PROOF_INVALID' | 'MLDSA_PROOF_INVALID';

export type Pr52RejectCode =
  | `${ProofScope}_${ProofFailure}`
  | 'PRESENTATION_TOO_LARGE' | 'MALFORMED_JSON' | 'NOT_A_PRESENTATION' | 'CONTEXT_NOT_ALLOWED'
  | 'AUTHORIZATION_CREDENTIAL_COUNT' | 'CREDENTIAL_MALFORMED' | 'UNREQUESTED_CREDENTIAL'
  | 'UNKNOWN_CHALLENGE' | 'CHALLENGE_REPLAYED' | 'CHALLENGE_EXPIRED' | 'PROFILE_MISMATCH' | 'CREDENTIAL_TYPE_NOT_REQUESTED'
  | 'HOLDER_UNRESOLVED' | 'VP_PROOFS_DISAGREE' | 'DOMAIN_MISMATCH' | 'VP_CREATED_OUT_OF_WINDOW'
  | 'HOLDER_BINDING_MISMATCH' | 'ISSUER_UNRESOLVED' | 'ISSUER_IS_HOLDER'
  | 'NOT_YET_VALID' | 'EXPIRED'
  | 'STATUS_ENTRY_INVALID' | 'STATUS_UNAVAILABLE' | 'STATUS_LIST_INVALID' | 'STATUS_LIST_ISSUER_MISMATCH' | 'STATUS_LIST_NO_EXPIRY'
  | 'STATUS_LIST_EXPIRED' | 'STATUS_LIST_PURPOSE_MISMATCH' | 'REVOKED' | 'SUSPENDED'
  | 'ISSUER_NOT_TRUSTED' | 'PERMISSION_DENIED' | 'CONSTRAINT_NOT_ENFORCEABLE' | 'LIMIT_EXCEEDED'
  | 'VERIFIER_EXCEPTION';

export interface AuthorizationRecord {
  credentialId: string;
  issuer: string;
  holder: string;
  statusEntries: string[];
  accepted: Json;
  verifiedAt: string;
  /** Which cryptosuites were actually verified, per document. Lets an audit tell classical from hybrid acceptance. */
  verifiedSuites: { presentation: string[]; credentials: string[][] };
}

export type Pr52Result =
  | { ok: true; record: AuthorizationRecord }
  | { ok: false; step: number; code: Pr52RejectCode; detail?: string };

class Reject extends Error {
  constructor(public readonly step: number, public readonly code: Pr52RejectCode, public readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}
const fail = (step: number, code: Pr52RejectCode, detail?: string): never => {
  throw new Reject(step, code, detail);
};
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const types = (doc: Json): string[] => (Array.isArray(doc.type) ? doc.type.filter((t: unknown): t is string => typeof t === 'string') : []);

function keyFor(didDocument: Json, controller: string, methodId: unknown, relationship: 'assertionMethod' | 'authentication'): Json | undefined {
  if (typeof methodId !== 'string' || !methodId.startsWith(`${controller}#`)) return undefined;
  const methods: unknown[] = Array.isArray(didDocument.verificationMethod) ? didDocument.verificationMethod : [];
  const method = methods.find((m) => isObject(m) && m.id === methodId) as Json | undefined;
  if (!method || method.controller !== controller || !isObject(method.publicKeyJwk)) return undefined;
  const references: unknown[] = Array.isArray(didDocument[relationship]) ? didDocument[relationship] : [];
  return references.includes(methodId) ? method.publicKeyJwk : undefined;
}

/**
 * Evaluate the proof or proof set of one document against the policy.
 * Returns the proofs that verified. Both legs are always evaluated before either result is used.
 */
async function verifyProofs(
  step: number,
  scope: ProofScope,
  doc: Json,
  requirement: ProofRequirement,
  purpose: 'assertionMethod' | 'authentication',
  controller: string,
  didDocument: Json,
  policy: VerifierPolicy
): Promise<Json[]> {
  const bad = (failure: ProofFailure, detail?: string): never => fail(step, `${scope}_${failure}`, detail);
  const proofs = proofsOf(doc);
  if (proofs.length === 0) bad('PROOF_MISSING');
  if (Array.isArray(doc.proof) && !policy.acceptProofSets) bad('PROOF_SET_NOT_ACCEPTED');
  const supported: Json[] = [];
  for (const proof of proofs) {
    if (!isObject(proof) || proof.type !== 'DataIntegrityProof' || typeof proof.cryptosuite !== 'string') return bad('PROOF_MALFORMED');
    if ((policy.supportedCryptosuites as readonly string[]).includes(proof.cryptosuite)) supported.push(proof);
    else if (policy.unsupportedProofs === 'reject') bad('UNSUPPORTED_CRYPTOSUITE', proof.cryptosuite);
  }
  const edProofs = supported.filter((p) => p.cryptosuite === EDDSA_SUITE);
  const pqProofs = supported.filter((p) => isPqSuite(p.cryptosuite));
  // Two proofs of one kind would let a document offer a verifier a choice. It gets none.
  if (edProofs.length > 1 || pqProofs.length > 1) bad('DUPLICATE_PROOF');
  if (edProofs.length === 0) bad('ED25519_PROOF_MISSING');
  // Profile pinning: a hybrid-required verifier never accepts a classical-only document.
  if (requirement === 'hybrid' && pqProofs.length === 0) bad('PQ_PROOF_REQUIRED');

  const checked: Json[] = [edProofs[0], ...pqProofs];
  const results: boolean[] = [];
  for (const proof of checked) {
    const role = proof.cryptosuite === EDDSA_SUITE ? 'ED25519' : 'MLDSA';
    if (proof.proofPurpose !== purpose) bad('PROOF_WRONG_PURPOSE');
    const jwk = keyFor(didDocument, controller, proof.verificationMethod, purpose);
    if (!jwk) return bad(`${role}_KEY_NOT_AUTHORIZED`);
    const outcome = await checkProof(doc, proof, jwk);
    if (outcome === 'KEY_MISMATCH') bad('KEY_SUITE_MISMATCH');
    if (outcome === 'MALFORMED') bad('PROOF_MALFORMED');
    results.push(outcome === 'VALID');
  }
  const edValid = results[0];
  const pqValid = results.length > 1 ? results[1] : true;
  if (!edValid && !pqValid) bad('BOTH_PROOFS_INVALID');
  if (!pqValid) bad('MLDSA_PROOF_INVALID');
  if (!edValid) bad('ED25519_PROOF_INVALID');
  return checked;
}

function checkContexts(step: number, doc: Json, policy: VerifierPolicy): void {
  const context = doc['@context'];
  if (!Array.isArray(context) || context[0] !== VC_V2_CONTEXT) fail(step, 'CONTEXT_NOT_ALLOWED');
  for (const entry of context as unknown[]) {
    if (typeof entry !== 'string' || !policy.contextAllowlist.includes(entry)) fail(step, 'CONTEXT_NOT_ALLOWED', String(entry));
  }
}

function checkValidity(step: number, doc: Json, ctx: VerifierContext, expired: Pr52RejectCode = 'EXPIRED'): void {
  const skew = ctx.policy.clockSkewSeconds * 1000;
  const now = ctx.now.getTime();
  // Step 5: validFrom <= now + s and now < validUntil + s.
  if (!(Date.parse(String(doc.validFrom)) <= now + skew)) fail(step, 'NOT_YET_VALID');
  if (!(now < Date.parse(String(doc.validUntil)) + skew)) fail(step, expired);
}

async function checkStatus(credential: Json, issuer: string, issuerDocument: Json, ctx: VerifierContext): Promise<string[]> {
  const raw = credential.credentialStatus;
  const entries: unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  if (!entries.some((e) => isObject(e) && e.statusPurpose === 'revocation')) fail(6, 'STATUS_ENTRY_INVALID', 'a revocation entry is required');
  const ids: string[] = [];
  for (const entry of entries) {
    if (!isObject(entry) || entry.type !== 'BitstringStatusListEntry') return fail(6, 'STATUS_ENTRY_INVALID');
    const purpose = entry.statusPurpose;
    if (purpose !== 'revocation' && purpose !== 'suspension') fail(6, 'STATUS_ENTRY_INVALID');
    const index = typeof entry.statusListIndex === 'string' && /^\d+$/.test(entry.statusListIndex) ? Number(entry.statusListIndex) : NaN;
    if (!Number.isSafeInteger(index) || typeof entry.statusListCredential !== 'string') return fail(6, 'STATUS_ENTRY_INVALID');

    let list: unknown;
    try {
      list = await ctx.fetchStatusList(entry.statusListCredential);
      if (typeof list === 'string') list = parseJsonRejectingDuplicates(list);
    } catch {
      list = undefined;
    }
    // "Reject when status cannot be obtained; never treat it as valid."
    if (!isObject(list)) return fail(6, 'STATUS_UNAVAILABLE', purpose);
    if (!types(list).includes('BitstringStatusListCredential') || list.id !== entry.statusListCredential) fail(6, 'STATUS_LIST_INVALID');
    if (list.issuer !== issuer) fail(6, 'STATUS_LIST_ISSUER_MISMATCH');
    // The list is held to the same proof requirement as the credential it speaks for:
    // a classical-only list under a hybrid credential would be the weakest link.
    await verifyProofs(6, 'STATUS', list, ctx.policy.credentialProof, 'assertionMethod', issuer, issuerDocument, ctx.policy);
    if (typeof list.validUntil !== 'string') fail(6, 'STATUS_LIST_NO_EXPIRY');
    checkValidity(6, list, ctx, 'STATUS_LIST_EXPIRED');
    const subject = list.credentialSubject;
    if (!isObject(subject) || subject.type !== 'BitstringStatusList' || subject.statusPurpose !== purpose) return fail(6, 'STATUS_LIST_PURPOSE_MISMATCH');
    let bits: Uint8Array;
    try {
      if (typeof subject.encodedList !== 'string' || subject.encodedList[0] !== 'u') throw new Error('encoding');
      bits = gunzipSync(Buffer.from(subject.encodedList.slice(1), 'base64url'), { maxOutputLength: 16 * 1024 * 1024 });
    } catch {
      return fail(6, 'STATUS_LIST_INVALID', 'encodedList');
    }
    if (index >= bits.length * 8) fail(6, 'STATUS_LIST_INVALID', 'index out of range');
    if (((bits[index >> 3] >> (7 - (index & 7))) & 1) === 1) fail(6, purpose === 'revocation' ? 'REVOKED' : 'SUSPENDED');
    ids.push(String(entry.id ?? `${entry.statusListCredential}#${index}`));
  }
  return ids;
}

/** Compare two non-negative decimal strings without floating point. */
function decimalLte(a: string, b: string): boolean {
  const parse = (s: string): [bigint, number] => {
    if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('not a decimal');
    const [whole, fraction = ''] = s.split('.');
    return [BigInt(whole + fraction), fraction.length];
  };
  const [av, ad] = parse(a);
  const [bv, bd] = parse(b);
  const scale = Math.max(ad, bd);
  return av * 10n ** BigInt(scale - ad) <= bv * 10n ** BigInt(scale - bd);
}

function enforceConstraints(entry: Json, transaction: PresentationTransaction): void {
  const constraints = entry.constraints;
  if (constraints === undefined) return;
  if (!isObject(constraints)) return fail(8, 'CONSTRAINT_NOT_ENFORCEABLE');
  for (const name of Object.keys(constraints)) {
    // An unknown constraint rejects the whole entry; it is never ignored.
    if (name !== 'perOperationLimit') fail(8, 'CONSTRAINT_NOT_ENFORCEABLE', name);
  }
  const limit = constraints.perOperationLimit;
  if (limit === undefined) return;
  if (!isObject(limit) || typeof limit.value !== 'string' || typeof limit.currency !== 'string') return fail(8, 'CONSTRAINT_NOT_ENFORCEABLE');
  // No documented amount, or another currency: reject. No conversion, no guessing.
  if (!transaction.amount || transaction.amount.currency !== limit.currency) return fail(8, 'CONSTRAINT_NOT_ENFORCEABLE', 'amount or currency');
  let within = false;
  try {
    within = decimalLte(transaction.amount.value, limit.value);
  } catch {
    fail(8, 'CONSTRAINT_NOT_ENFORCEABLE', 'amount format');
  }
  if (!within) fail(8, 'LIMIT_EXCEEDED');
}

function intersectPermissions(credential: Json, transaction: PresentationTransaction): Json {
  const subject = credential.credentialSubject as Json;
  if (types(credential).includes(DELEGATION_TYPE)) {
    const permissions: unknown[] = Array.isArray(subject.permissions) ? subject.permissions : [];
    const entry = permissions.find((p) => isObject(p) && p.resource === transaction.resource) as Json | undefined;
    if (!entry || !Array.isArray(entry.actions) || !transaction.actions.every((a) => entry.actions.includes(a))) return fail(8, 'PERMISSION_DENIED');
    enforceConstraints(entry, transaction);
    return entry;
  }
  const capabilities: unknown[] = Array.isArray(subject.capabilities) ? subject.capabilities : [];
  const wanted = transaction.businessActions ?? [];
  // An action without a documented correspondence is unknown and grants nothing.
  const entry = capabilities.find((c) => isObject(c) && wanted.includes(c.action)) as Json | undefined;
  if (!entry) return fail(8, 'PERMISSION_DENIED');
  enforceConstraints(entry, transaction);
  return entry;
}

/** Steps 4 to 6 for one credential. `holder` is undefined for attached credentials, which are not holder-bound. */
async function verifyCredential(credential: Json, ctx: VerifierContext, holder: string): Promise<{ issuer: string; statusEntries: string[]; proofs: Json[] }> {
  if (typeof credential.issuer !== 'string') return fail(4, 'CREDENTIAL_MALFORMED', 'issuer');
  const issuer: string = credential.issuer;
  // "The issuer MUST NOT be the holder."
  if (issuer === holder) fail(4, 'ISSUER_IS_HOLDER');
  const issuerDocument = await ctx.resolveDid(issuer);
  if (!isObject(issuerDocument) || issuerDocument.id !== issuer) return fail(4, 'ISSUER_UNRESOLVED');
  const proofs = await verifyProofs(4, 'VC', credential, ctx.policy.credentialProof, 'assertionMethod', issuer, issuerDocument, ctx.policy);
  if (typeof credential.validFrom !== 'string' || typeof credential.validUntil !== 'string') fail(5, 'CREDENTIAL_MALFORMED', 'validity');
  checkValidity(5, credential, ctx);
  const statusEntries = await checkStatus(credential, issuer, issuerDocument, ctx);
  return { issuer, statusEntries, proofs };
}

async function verifyOrThrow(vpText: string, requesterDid: string, ctx: VerifierContext): Promise<AuthorizationRecord> {
  const { policy } = ctx;

  // ── Step 1: format and size ──
  if (Buffer.byteLength(vpText, 'utf8') > policy.maxPresentationBytes) fail(1, 'PRESENTATION_TOO_LARGE');
  let vp: unknown;
  try {
    vp = parseJsonRejectingDuplicates(vpText);
  } catch {
    return fail(1, 'MALFORMED_JSON');
  }
  if (!isObject(vp) || !types(vp).includes('VerifiablePresentation') || typeof vp.holder !== 'string') return fail(1, 'NOT_A_PRESENTATION');
  checkContexts(1, vp, policy);
  const credentials: unknown[] = Array.isArray(vp.verifiableCredential) ? vp.verifiableCredential : [];
  if (credentials.length === 0 || !credentials.every(isObject)) return fail(1, 'NOT_A_PRESENTATION');
  for (const credential of credentials as Json[]) {
    if (!types(credential).includes('VerifiableCredential')) fail(1, 'CREDENTIAL_MALFORMED');
    checkContexts(1, credential, policy);
  }
  const authorization = (credentials as Json[]).filter((c) => types(c).some((t) => AUTHORIZATION_TYPES.includes(t)));
  const attached = (credentials as Json[]).filter((c) => !authorization.includes(c));
  if (authorization.length !== 1 || types(authorization[0]).filter((t) => AUTHORIZATION_TYPES.includes(t)).length !== 1) {
    return fail(1, 'AUTHORIZATION_CREDENTIAL_COUNT');
  }
  const credential = authorization[0];
  const holder: string = vp.holder;

  // The challenge names the stored presentation transaction.
  const challenges = new Set(proofsOf(vp).map((p) => (isObject(p) ? p.challenge : undefined)));
  if (challenges.size !== 1) fail(1, 'VP_PROOFS_DISAGREE', 'challenge');
  const challenge = [...challenges][0];
  if (typeof challenge !== 'string') return fail(1, 'UNKNOWN_CHALLENGE');
  if (ctx.transactions.wasConsumed(challenge)) fail(2, 'CHALLENGE_REPLAYED');
  const transaction = ctx.transactions.get(challenge);
  if (!transaction) return fail(2, 'UNKNOWN_CHALLENGE');
  if (transaction.profile !== PR52_PROFILE) fail(1, 'PROFILE_MISMATCH');
  const credentialType = types(credential).find((t) => AUTHORIZATION_TYPES.includes(t)) as string;
  if (!transaction.credentialTypes.includes(credentialType)) fail(1, 'CREDENTIAL_TYPE_NOT_REQUESTED');
  for (const extra of attached) {
    if (!types(extra).some((t) => (transaction.attachedCredentialTypes ?? []).includes(t))) fail(1, 'UNREQUESTED_CREDENTIAL');
  }

  // ── Step 2: presentation proof, domain, challenge, created ──
  const holderDocument = await ctx.resolveDid(holder);
  if (!isObject(holderDocument) || holderDocument.id !== holder) return fail(2, 'HOLDER_UNRESOLVED');
  const vpProofs = await verifyProofs(2, 'VP', vp, policy.vpProof, 'authentication', holder, holderDocument, policy);
  for (const proof of vpProofs) {
    // Every verified leg must bind the same verifier and the same challenge.
    if (proof.domain !== transaction.domain) fail(2, 'DOMAIN_MISMATCH');
    if (proof.challenge !== challenge) fail(2, 'VP_PROOFS_DISAGREE', 'challenge');
    const created = Date.parse(String(proof.created));
    const now = ctx.now.getTime();
    const skew = policy.clockSkewSeconds * 1000;
    if (!(created <= now + skew) || !(now - created <= policy.presentationMaxAgeSeconds * 1000 + skew)) fail(2, 'VP_CREATED_OUT_OF_WINDOW');
  }
  if (!(ctx.now.getTime() < transaction.expiresAt.getTime())) fail(2, 'CHALLENGE_EXPIRED');

  // ── Step 3: holder binding, then consume ──
  const subject = credential.credentialSubject;
  if (holder !== requesterDid || holder !== transaction.requesterDid || !isObject(subject) || subject.id !== holder) {
    return fail(3, 'HOLDER_BINDING_MISMATCH');
  }
  // Only now is the challenge used up, so a proof from another DID cannot burn it.
  if (!ctx.transactions.consume(challenge)) fail(3, 'CHALLENGE_REPLAYED');

  // ── Steps 4 to 6: credential proof, validity, status ──
  const verified = await verifyCredential(credential, ctx, holder);
  const attachedProofs: Json[][] = [];
  for (const extra of attached) {
    const result = await verifyCredential(extra, ctx, holder);
    if ((await ctx.isTrustedIssuer(result.issuer, extra)) !== true) fail(7, 'ISSUER_NOT_TRUSTED', 'attached credential');
    attachedProofs.push(result.proofs);
  }

  // ── Step 7: issuer authority, from local policy only ──
  let trusted = false;
  try {
    trusted = (await ctx.isTrustedIssuer(verified.issuer, credential)) === true;
  } catch {
    trusted = false;
  }
  if (!trusted) fail(7, 'ISSUER_NOT_TRUSTED');

  // ── Step 8: permission intersection against the STORED transaction ──
  const accepted = intersectPermissions(credential, transaction);

  // ── Step 9: record ──
  const suites = (proofs: Json[]): string[] => proofs.map((p) => String(p.cryptosuite));
  return {
    credentialId: String(credential.id),
    issuer: verified.issuer,
    holder,
    statusEntries: verified.statusEntries,
    accepted,
    verifiedAt: ctx.now.toISOString(),
    verifiedSuites: { presentation: suites(vpProofs), credentials: [suites(verified.proofs), ...attachedProofs.map(suites)] },
  };
}

/**
 * Verify a presentation received as JSON text from `requesterDid` (the DID the
 * carrying request authenticated). Never throws; fails closed.
 */
export async function verifyPresentation(vpText: string, requesterDid: string, ctx: VerifierContext): Promise<Pr52Result> {
  try {
    return { ok: true, record: await verifyOrThrow(vpText, requesterDid, ctx) };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, step: e.step, code: e.code, detail: e.detail };
    return { ok: false, step: 0, code: 'VERIFIER_EXCEPTION', detail: e instanceof Error ? e.message : String(e) };
  }
}
