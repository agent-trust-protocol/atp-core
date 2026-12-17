/**
 * ATP Trust Credential: issuance and present-side verification.
 *
 * An `AtpTrustCredential` is a W3C Verifiable Credential (data model 2.0) whose
 * subject is an agent DID and whose claims assert that agent's evaluated ATP
 * trust level (and optionally a numeric score) at a point in time.
 *
 * Securing: the Hybrid Credential-Securing Profile (w3c-cg/atp PR #15). Every
 * trust credential, and the status list that can revoke it, carries an Ed25519
 * Data Integrity proof AND an ML-DSA-65 JWS, and verification requires both.
 * This service has no single-signature path:
 *   - issuance needs both issuer keys (`HybridIssuerKeys`);
 *   - verification goes only through `verifyHybridTrustCredential`;
 *   - with no hybrid configuration, verification fails closed.
 * `CredentialService` independently refuses these types (see
 * HYBRID_ONLY_CREDENTIAL_TYPES), so there is no second route.
 *
 * Migration: credentials issued by the earlier single-key version of this
 * service do not verify and must be reissued.
 */
import type { VerifiableCredentialInfo } from '@atp/shared';
import { CredentialSchema } from '../models/credential.js';
import type { CredentialService } from './credential.js';
import {
  ATP_CONTEXT_TERM,
  VC_V2_CONTEXT,
  buildStatusListCredential,
  buildTrustCredentialStatus,
  signHybridCredential,
  verifyHybridTrustCredential,
  parseJsonRejectingDuplicates,
  type HybridIssuerKeys,
  type HybridIssuerSigner,
  type HybridPqAlgorithm,
  type HybridRejectCode,
} from './hybrid-credential.js';

/** The credential `type` that marks an ATP Trust Credential. */
export const ATP_TRUST_CREDENTIAL_TYPE = 'AtpTrustCredential';

/**
 * Default validity window applied when a caller does not supply
 * `expiresInSeconds`. Every trust credential carries `validUntil` (a trust
 * attestation must not be valid indefinitely). 90 days mirrors the spec's
 * worked example. Shorter windows reduce exposure if a key or algorithm weakens.
 */
export const DEFAULT_TRUST_CREDENTIAL_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Default tolerance for a `validFrom` slightly ahead of the verifier's clock. */
export const DEFAULT_NOT_BEFORE_SKEW_SECONDS = 60;

/**
 * Default lifetime of a status list issued by this service: 10 minutes.
 *
 * This bounds the replay window. The draft sets no freshness rule, so a relying
 * party on the draft's defaults accepts any genuine list until its `validUntil`.
 * An old list with a bit still clear can hide a revocation or suspension for as
 * long as it stays valid. The hybrid trust endpoints re-sign at half this
 * lifetime, so a served list is never more than 5 minutes old.
 */
export const DEFAULT_STATUS_LIST_TTL_SECONDS = 10 * 60;
/** Bounds for a configured status-list lifetime (ATP_TRUST_STATUS_LIST_TTL_SECONDS). */
export const MIN_STATUS_LIST_TTL_SECONDS = 60;
export const MAX_STATUS_LIST_TTL_SECONDS = 24 * 60 * 60;

export const ATP_TRUST_CREDENTIAL_SCHEMA: CredentialSchema = {
  id: 'atp:schema:trust-credential:v1',
  name: ATP_TRUST_CREDENTIAL_TYPE,
  description: "Asserts an ATP agent's evaluated trust level (and optional score) at a point in time.",
  version: '1.0.0',
  properties: {
    trustLevel: { type: 'string', description: 'Canonical ATP trust level (e.g. untrusted|basic|verified|premium|enterprise)', required: true },
    trustScore: { type: 'number', description: 'Numeric trust score (0–5)', required: false },
    evaluatedAt: { type: 'string', description: 'ISO-8601 timestamp the trust evaluation was made', required: true },
  },
  required: ['trustLevel', 'evaluatedAt'],
};

type Json = Record<string, unknown>;

/** Dependencies and policy for hybrid verification. All three lookups are required. */
export interface HybridTrustConfig {
  /** Resolve AND verify the issuer's DID Document. Return undefined when it cannot be resolved. */
  resolveDid: (did: string) => Promise<Json | undefined> | Json | undefined;
  /** Fetch a status-list credential by URL. Return undefined when unavailable. */
  fetchStatusList: (url: string) => Promise<unknown> | unknown;
  /**
   * Issuer authorization through TRQP: is this DID authorized for `issue` /
   * `AtpTrustCredential`? Build it with `createTrqpIssuerAuthorizer`.
   */
  isAuthorizedIssuer: (did: string, credential: Json) => Promise<boolean> | boolean;
  /** Clock, injectable for tests. Defaults to the system clock. */
  now?: () => Date;
  /**
   * Seconds by which a `validFrom` may be ahead of this verifier's clock.
   * Default 60. Never extends anything past its `validUntil`. The draft is
   * silent on clock differences; set 0 for the strictest reading.
   */
  notBeforeSkewSeconds?: number;
  /**
   * OPT-IN, not required by ATP PR #15. Reject a status list that carries no
   * `validUntil`. Default false. Without it an old, genuine list can be
   * replayed to hide a revocation. (A list whose `validUntil` has passed is
   * always rejected; that is ordinary credential validity, not this option.)
   */
  requireStatusListExpiry?: boolean;
  /** OPT-IN, not required by ATP PR #15. Reject a status list older than this many seconds. Default: no limit. */
  maxStatusListAgeSeconds?: number;
  /**
   * EXPERIMENTAL, PRE-STANDARD. ML-DSA parameter sets accepted for the JWS. Default ['ML-DSA-65'],
   * the draft as written. See `HybridVerifyContext.experimentalPqAlgorithms`.
   */
  experimentalPqAlgorithms?: readonly HybridPqAlgorithm[];
}

export interface IssueTrustCredentialRequest {
  /** DID of the agent whose trust the credential attests. */
  subjectDid: string;
  /** Canonical ATP trust level being asserted. */
  trustLevel: string;
  /** Optional numeric trust score (0–5). */
  trustScore?: number;
  /** When the trust was evaluated; defaults to now. */
  evaluatedAt?: string;
  /** Issuing authority: its path-type did:atp and BOTH signing keys. */
  issuer: HybridIssuerKeys | HybridIssuerSigner;
  /** Where this credential's revocation bit lives. Required: verification checks status. */
  status: { statusListCredential: string; statusListIndex: number };
  /**
   * Where this credential's suspension bit lives. Required: the draft requires one revocation
   * and one suspension entry, and verification checks both. Must be a different list from `status`.
   */
  suspension: { statusListCredential: string; statusListIndex: number };
  /** Validity window in seconds; defaults to {@link DEFAULT_TRUST_CREDENTIAL_TTL_SECONDS}. */
  expiresInSeconds?: number;
  /** Credential id; defaults to a random urn:uuid. */
  id?: string;
}

export interface IssueStatusListRequest {
  /** URL the list is published at; becomes the credential `id`. */
  id: string;
  /** Must be the same issuer DID as the trust credentials that reference the list. */
  issuer: HybridIssuerKeys | HybridIssuerSigner;
  /** `revocation` (default) or `suspension`. A list carries one purpose. */
  statusPurpose?: 'revocation' | 'suspension';
  /** Indexes whose bit is set. For a suspension list these are the suspended credentials. */
  revokedIndexes?: number[];
  /** Lifetime in seconds; defaults to {@link DEFAULT_STATUS_LIST_TTL_SECONDS}. Republish before it lapses. */
  validForSeconds?: number;
  sizeInBits?: number;
}

export interface PresentedTrustCredentialResult {
  valid: boolean;
  trustLevel?: string;
  trustScore?: number;
  subject?: string;
  issuer?: string;
  error?: string;
  /** Stable machine-readable reason when `valid` is false and the hybrid verifier ran. */
  code?: HybridRejectCode | 'HYBRID_NOT_CONFIGURED' | 'NOT_A_TRUST_CREDENTIAL' | 'CLAIMS_MALFORMED';
}

export class TrustCredentialService {
  /**
   * @param credentialService used only to register the schema for discovery; never for signing or verifying trust credentials.
   * @param hybrid required for verification. Without it every verification fails closed.
   */
  constructor(
    private readonly credentialService: CredentialService | null,
    private readonly hybrid?: HybridTrustConfig
  ) {}

  private now(): Date {
    return this.hybrid?.now ? this.hybrid.now() : new Date();
  }

  /** Register the trust-credential schema (for listing/discovery) if it is not already present. */
  async ensureSchema(): Promise<void> {
    if (!this.credentialService) return;
    const existing = await this.credentialService.getSchema(ATP_TRUST_CREDENTIAL_SCHEMA.id);
    if (!existing) {
      await this.credentialService.registerSchema(ATP_TRUST_CREDENTIAL_SCHEMA);
    }
  }

  /**
   * Issue a hybrid-secured `AtpTrustCredential`. The caller stores and delivers
   * the result; it is not written to the legacy credential table, whose model
   * is VC 1.1.
   */
  async issueTrustCredential(req: IssueTrustCredentialRequest): Promise<Json> {
    if ((req as unknown as Json).issuerPrivateKey !== undefined || (req as unknown as Json).issuerDid !== undefined) {
      throw new Error(
        'Single-key trust credential issuance was removed. Pass `issuer` (HybridIssuerKeys: did, Ed25519 and ML-DSA-65 keys) and `status`.'
      );
    }
    if (!req.subjectDid) throw new Error('subjectDid is required');
    if (!req.trustLevel) throw new Error('trustLevel is required');
    const hasSigner = typeof (req.issuer as HybridIssuerSigner | undefined)?.signEd25519 === 'function' && typeof (req.issuer as HybridIssuerSigner).signMlDsa65 === 'function';
    const hasKeys = Boolean((req.issuer as HybridIssuerKeys | undefined)?.ed25519SecretKey && (req.issuer as HybridIssuerKeys).mlDsa65SecretKey);
    if (!req.issuer?.did || !(hasSigner || hasKeys)) {
      throw new Error('issuer must include did, ed25519SecretKey and mlDsa65SecretKey');
    }
    if (!req.status?.statusListCredential || !Number.isSafeInteger(req.status.statusListIndex) || req.status.statusListIndex < 0) {
      throw new Error('status.statusListCredential and a non-negative status.statusListIndex are required');
    }
    if (!req.suspension?.statusListCredential || !Number.isSafeInteger(req.suspension.statusListIndex) || req.suspension.statusListIndex < 0) {
      throw new Error('suspension.statusListCredential and a non-negative suspension.statusListIndex are required');
    }
    if (req.trustScore !== undefined && !Number.isFinite(req.trustScore)) throw new Error('trustScore must be a finite number');

    const now = this.now();
    const ttlSeconds = req.expiresInSeconds ?? DEFAULT_TRUST_CREDENTIAL_TTL_SECONDS;
    if (!(ttlSeconds > 0)) throw new Error('expiresInSeconds must be positive');
    const subject: Json = { id: req.subjectDid, trustLevel: req.trustLevel, evaluatedAt: req.evaluatedAt ?? now.toISOString() };
    if (req.trustScore !== undefined) subject.trustScore = req.trustScore;

    const unsecured: Json = {
      '@context': [VC_V2_CONTEXT, { ...ATP_CONTEXT_TERM }],
      id: req.id ?? `urn:uuid:${globalThis.crypto.randomUUID()}`,
      type: ['VerifiableCredential', ATP_TRUST_CREDENTIAL_TYPE],
      issuer: req.issuer.did,
      validFrom: now.toISOString(),
      validUntil: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
      credentialSubject: subject,
      credentialStatus: buildTrustCredentialStatus({ revocation: req.status, suspension: req.suspension }),
    };
    await this.ensureSchema();
    return signHybridCredential(unsecured, 'AtpTrustCredential', req.issuer, { created: now.toISOString() });
  }

  /** Issue a hybrid-secured status list. Always carries `validUntil`. */
  async issueStatusList(req: IssueStatusListRequest): Promise<Json> {
    const now = this.now();
    const ttl = req.validForSeconds ?? DEFAULT_STATUS_LIST_TTL_SECONDS;
    if (!(ttl > 0)) throw new Error('validForSeconds must be positive');
    const unsecured = buildStatusListCredential({
      id: req.id,
      issuer: req.issuer.did,
      validFrom: now.toISOString(),
      validUntil: new Date(now.getTime() + ttl * 1000).toISOString(),
      statusPurpose: req.statusPurpose,
      revokedIndexes: req.revokedIndexes,
      sizeInBits: req.sizeInBits,
    });
    return signHybridCredential(unsecured, 'BitstringStatusListCredential', req.issuer, { created: now.toISOString() });
  }

  /**
   * Verify a *presented* trust credential (object or JSON text). Valid only when
   * both signatures verify under keys the issuer currently authorizes, the
   * issuer is TRQP-authorized, the credential is in its validity window, and a
   * hybrid-secured status list from the same issuer shows it not revoked.
   */
  async verifyPresentedTrustCredential(presented: unknown): Promise<PresentedTrustCredentialResult> {
    let credential: unknown = presented;
    if (typeof presented === 'string') {
      try {
        credential = parseJsonRejectingDuplicates(presented);
      } catch (e) {
        return { valid: false, error: (e as Error).message, code: (e as { code?: HybridRejectCode }).code ?? 'MALFORMED_JSON' };
      }
    }
    const types = (credential as Json | null)?.type;
    if (!Array.isArray(types) || !types.includes(ATP_TRUST_CREDENTIAL_TYPE)) {
      return { valid: false, error: `credential is not an ${ATP_TRUST_CREDENTIAL_TYPE}`, code: 'NOT_A_TRUST_CREDENTIAL' };
    }
    // The claims a relying party acts on must be present and well typed. A signature over an empty
    // or mistyped subject is still a valid signature, so this is checked here, not left to the caller.
    const subject = (credential as Json).credentialSubject;
    const claimsProblem =
      subject === null || typeof subject !== 'object' || Array.isArray(subject) ? 'credentialSubject must be an object'
      : typeof (subject as Json).id !== 'string' || (subject as Json).id === '' ? 'credentialSubject.id must be a non-empty string'
      : typeof (subject as Json).trustLevel !== 'string' || (subject as Json).trustLevel === '' ? 'credentialSubject.trustLevel must be a non-empty string'
      : (subject as Json).trustScore !== undefined && (typeof (subject as Json).trustScore !== 'number' || !Number.isFinite((subject as Json).trustScore as number)) ? 'credentialSubject.trustScore must be a finite number when present'
      : null;
    if (claimsProblem) return { valid: false, error: `CLAIMS_MALFORMED: ${claimsProblem}`, code: 'CLAIMS_MALFORMED' };
    if (!this.hybrid) {
      return { valid: false, error: 'hybrid verification is not configured; trust credentials cannot be verified', code: 'HYBRID_NOT_CONFIGURED' };
    }

    const result = await verifyHybridTrustCredential(credential, {
      resolveDid: this.hybrid.resolveDid,
      fetchStatusList: this.hybrid.fetchStatusList,
      isAuthorizedIssuer: this.hybrid.isAuthorizedIssuer,
      now: this.now(),
      notBeforeSkewSeconds: this.hybrid.notBeforeSkewSeconds ?? DEFAULT_NOT_BEFORE_SKEW_SECONDS,
      requireStatusListExpiry: this.hybrid.requireStatusListExpiry ?? false,
      maxStatusListAgeSeconds: this.hybrid.maxStatusListAgeSeconds,
      ...(this.hybrid.experimentalPqAlgorithms ? { experimentalPqAlgorithms: this.hybrid.experimentalPqAlgorithms } : {}),
    });
    if (!result.valid) {
      return { valid: false, error: result.detail ? `${result.code}: ${result.detail}` : result.code, code: result.code as HybridRejectCode };
    }

    const claims = subject as Json;
    return {
      valid: true,
      trustLevel: claims.trustLevel as string,
      trustScore: typeof claims.trustScore === 'number' ? claims.trustScore : undefined,
      subject: claims.id as string,
      issuer: result.issuer,
    };
  }

  /**
   * Map a trust credential into the policy evaluator's `VerifiableCredentialInfo`
   * so it can be gated by a `verifiable_credential` policy condition.
   * Reads VC 2.0 `validFrom` / `validUntil` (and the VC 1.1 names, so stored
   * records can still be displayed).
   *
   * NOTE: this only computes structural expiry; the caller MUST verify the
   * credential (see {@link verifyPresentedTrustCredential}) before trusting it,
   * and pass the revocation status it determined as `opts.isRevoked`.
   */
  toVerifiableCredentialInfo(credential: unknown, opts: { isRevoked?: boolean } = {}): VerifiableCredentialInfo {
    const c = credential as Json;
    const issuer = typeof c.issuer === 'string' ? c.issuer : String((c.issuer as Json | undefined)?.id ?? '');
    const expirationDate = (c.validUntil ?? c.expirationDate) as string | undefined;
    const issuanceDate = (c.validFrom ?? c.issuanceDate) as string;
    const isExpired = expirationDate ? new Date(expirationDate).getTime() <= this.now().getTime() : false;

    return {
      id: c.id as string,
      type: c.type as string[],
      issuer,
      issuanceDate,
      expirationDate,
      credentialSubject: c.credentialSubject as Record<string, unknown>,
      isExpired,
      isRevoked: opts.isRevoked ?? false,
    } as VerifiableCredentialInfo;
  }
}
