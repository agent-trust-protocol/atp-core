import { VerifiableCredential, CredentialIssuanceRequest, CredentialVerificationRequest, VerificationResult, CredentialSchema, Proof } from '../models/credential.js';
import { CryptoUtils } from '../utils/crypto.js';
import { jcsCanonicalize } from '../utils/jcs.js';
import { verifySignatureCompat, resolveClassicalOnlyPolicy } from '@atp/shared';
import { StorageService } from './storage.js';
import { randomUUID } from 'crypto';

/**
 * Credential types that MUST be secured under the hybrid profile (Ed25519 AND
 * ML-DSA-65, w3c-cg/atp PR #15). This service signs and verifies with a single
 * classical key, so it refuses both to issue and to verify these types. They
 * go through services/hybrid-credential.ts (see TrustCredentialService).
 * This is the lowest shared chokepoint: no caller of this service can accept a
 * classical-only trust credential or status list.
 */
export const HYBRID_ONLY_CREDENTIAL_TYPES: readonly string[] = ['AtpTrustCredential', 'BitstringStatusListCredential'];
export const HYBRID_ONLY_ERROR =
  'This credential type requires the hybrid profile (Ed25519 and ML-DSA-65); the single-signature path does not issue or verify it';

export function requiresHybridProfile(types: unknown): boolean {
  return Array.isArray(types) && types.some((t) => HYBRID_ONLY_CREDENTIAL_TYPES.includes(t as string));
}

const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;

/** The issuer keys read from one DID Document. */
interface IssuerKeys {
  ed25519PublicKeyHex: string;
  /** Set when the document lists an ML-DSA-65 key that decodes. */
  mlDsa65PublicKeyHex?: string;
  /** True when the document lists a post-quantum key, whether or not it decodes. */
  pqKeyDeclared: boolean;
}

interface ResolvedVerificationMethod {
  id?: string;
  type?: string;
  publicKeyMultibase?: string;
  publicKeyHex?: string;
  publicKeyJwk?: { kty?: unknown; alg?: unknown; pub?: unknown };
}

/**
 * Find the issuer's ML-DSA-65 key among its verification methods. The
 * identity service publishes it as a JsonWebKey with kty AKP (RFC 9964).
 * The older `DilithiumVerificationKey2023` encoding counts as declared but is
 * not decoded here.
 */
function readMlDsa65Key(methods: ResolvedVerificationMethod[]): { declared: boolean; hex?: string } {
  let declared = false;
  for (const method of methods) {
    const jwk = method?.publicKeyJwk;
    if (jwk && jwk.alg === 'ML-DSA-65') {
      declared = true;
      if (jwk.kty === 'AKP' && typeof jwk.pub === 'string' && /^[A-Za-z0-9_-]+$/.test(jwk.pub)) {
        const bytes = Buffer.from(jwk.pub, 'base64url');
        if (bytes.length === ML_DSA_65_PUBLIC_KEY_BYTES) return { declared, hex: bytes.toString('hex') };
      }
    } else if (method?.type === 'DilithiumVerificationKey2023') {
      declared = true;
    }
  }
  return { declared };
}

export class CredentialService {
  constructor(private storage: StorageService) {}

  async issueCredential(request: CredentialIssuanceRequest): Promise<VerifiableCredential> {
    const schema = await this.storage.getSchema(request.schemaId);
    if (!schema) {
      throw new Error(`Schema ${request.schemaId} not found`);
    }

    if (requiresHybridProfile([schema.name])) {
      throw new Error(HYBRID_ONLY_ERROR);
    }

    this.validateClaims(request.claims, schema);

    const credentialId = `urn:uuid:${randomUUID()}`;
    const now = new Date().toISOString();
    
    const credential: VerifiableCredential = {
      '@context': [
        'https://www.w3.org/2018/credentials/v1',
        'https://w3id.org/security/suites/ed25519-2020/v1',
      ],
      id: credentialId,
      type: ['VerifiableCredential', schema.name],
      issuer: request.issuerDid,
      issuanceDate: now,
      expirationDate: request.expirationDate,
      credentialSubject: {
        id: request.subject,
        ...request.claims,
      },
    };

    const proof = await this.signCredential(credential, request.issuerDid, request.issuerPrivateKey);
    credential.proof = proof;

    await this.storage.storeCredential(credential);
    
    return credential;
  }

  async verifyCredential(request: CredentialVerificationRequest): Promise<VerificationResult> {
    const { credential } = request;
    
    const checks = {
      signature: false,
      expiration: false,
      revocation: false,
      schema: false,
    };

    // Fail closed before any signature work: a valid Ed25519 signature must
    // never be enough for a hybrid-only type.
    if (requiresHybridProfile(credential?.type)) {
      return { valid: false, checks, error: HYBRID_ONLY_ERROR };
    }

    try {
      checks.signature = await this.verifySignature(credential);
      checks.expiration = this.checkExpiration(credential);
      checks.revocation = await this.checkRevocation(credential);
      checks.schema = await this.validateCredentialSchema(credential);

      const valid = Object.values(checks).every(check => check);

      return {
        valid,
        checks,
        error: valid ? undefined : 'Credential verification failed',
      };
    } catch (error) {
      return {
        valid: false,
        checks,
        error: error instanceof Error ? error.message : 'Unknown verification error',
      };
    }
  }

  async revokeCredential(credentialId: string, issuerDid: string): Promise<void> {
    const credential = await this.storage.getCredential(credentialId);
    if (!credential) {
      throw new Error('Credential not found');
    }

    const issuer = typeof credential.issuer === 'string' ? credential.issuer : credential.issuer.id;
    if (issuer !== issuerDid) {
      throw new Error('Only the issuer can revoke this credential');
    }

    await this.storage.revokeCredential(credentialId);
  }

  async registerSchema(schema: CredentialSchema): Promise<void> {
    await this.storage.storeSchema(schema);
  }

  async getSchema(schemaId: string): Promise<CredentialSchema | null> {
    return await this.storage.getSchema(schemaId);
  }

  async listSchemas(): Promise<CredentialSchema[]> {
    return await this.storage.listSchemas();
  }

  private async signCredential(credential: VerifiableCredential, issuerDid: string, privateKey: string): Promise<Proof> {
    const canonicalized = this.canonicalizeCredential(credential);
    const signature = await CryptoUtils.sign(canonicalized, privateKey);
    
    return {
      type: 'Ed25519Signature2020',
      created: new Date().toISOString(),
      verificationMethod: `${issuerDid}#key-1`,
      proofPurpose: 'assertionMethod',
      proofValue: signature,
    };
  }

  private async verifySignature(credential: VerifiableCredential): Promise<boolean> {
    if (!credential.proof) {
      return false;
    }

    const { proof, ...credentialWithoutProof } = credential;
    const canonicalized = this.canonicalizeCredential(credentialWithoutProof);
    
    const issuer = typeof credential.issuer === 'string' ? credential.issuer : credential.issuer.id;
    const keys = await this.getIssuerKeys(issuer);
    
    if (!keys) {
      return false;
    }

    // The issuer lists a post-quantum key we could not read. The compat
    // verifier would not see it and would accept an Ed25519 signature, so
    // apply the classical-only policy here: refuse unless it is `allow`.
    if (keys.pqKeyDeclared && !keys.mlDsa65PublicKeyHex && resolveClassicalOnlyPolicy() !== 'allow') {
      return false;
    }

    // Backward-compatible verification: legacy Ed25519Signature2020 proofs
    // still verify for issuers with no ML-DSA-65 key. Passing the issuer's
    // ML-DSA-65 key lets the classical-only policy (ATP_CLASSICAL_ONLY_SIGNATURES,
    // default deny-when-pq-key) refuse an Ed25519-only proof from an issuer
    // that has moved to post-quantum keys.
    const result = await verifySignatureCompat(canonicalized, proof.proofValue, {
      ed25519PublicKeyHex: keys.ed25519PublicKeyHex,
      mlDsa65PublicKeyHex: keys.mlDsa65PublicKeyHex,
    });
    return result.valid;
  }

  private checkExpiration(credential: VerifiableCredential): boolean {
    if (!credential.expirationDate) {
      return true;
    }
    
    return new Date(credential.expirationDate) > new Date();
  }

  private async checkRevocation(credential: VerifiableCredential): Promise<boolean> {
    if (!credential.credentialStatus) {
      return true;
    }

    return !(await this.storage.isCredentialRevoked(credential.id));
  }

  private async validateCredentialSchema(credential: VerifiableCredential): Promise<boolean> {
    const schemaType = credential.type.find(t => t !== 'VerifiableCredential');
    if (!schemaType) {
      return false;
    }

    const schema = await this.storage.getSchemaByName(schemaType);
    if (!schema) {
      return false;
    }

    return this.validateClaims(credential.credentialSubject, schema);
  }

  private validateClaims(claims: Record<string, any>, schema: CredentialSchema): boolean {
    for (const [key, property] of Object.entries(schema.properties)) {
      if (property.required && !(key in claims)) {
        throw new Error(`Required property ${key} missing`);
      }
      
      if (key in claims && !this.validatePropertyType(claims[key], property.type)) {
        throw new Error(`Property ${key} has invalid type`);
      }
    }
    
    return true;
  }

  private validatePropertyType(value: any, type: string): boolean {
    switch (type) {
      case 'string':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number';
      case 'boolean':
        return typeof value === 'boolean';
      case 'array':
        return Array.isArray(value);
      case 'object':
        return typeof value === 'object' && value !== null && !Array.isArray(value);
      default:
        return true;
    }
  }

  /**
   * Signing input: RFC 8785 JCS over the whole credential (minus `proof`).
   *
   * This previously used `JSON.stringify(credential, sortedTopLevelKeys)`. An
   * array replacer is an allow-list applied at every depth, so nested claims
   * (for example `credentialSubject.trustLevel`) were left out of the signing
   * input and could be altered without invalidating the signature. Credentials
   * signed over the old input no longer verify and must be reissued; there is
   * deliberately no fallback to the old input, because it would keep the hole.
   */
  private canonicalizeCredential(credential: Partial<VerifiableCredential>): string {
    return jcsCanonicalize(credential);
  }

  /**
   * Look up the issuer's keys via the Identity Service: the Ed25519 key that
   * legacy proofs verify against, and the ML-DSA-65 key if one is listed, so
   * the caller can refuse a classical-only proof for that issuer. Returns null
   * if the service is unreachable, the DID cannot be resolved, or no
   * verification method is available — in which case `verifySignature`
   * must fail closed (it already does at the call site).
   */
  private async getIssuerKeys(did: string): Promise<IssuerKeys | null> {
    const identityUrl = process.env.ATP_IDENTITY_URL;
    const serviceToken = process.env.ATP_SERVICE_TOKEN;
    if (!identityUrl || !serviceToken) {
      console.warn('[vc-service] ATP_IDENTITY_URL/ATP_SERVICE_TOKEN not configured; refusing to verify credential signatures');
      return null;
    }

    try {
      const response = await fetch(
        `${identityUrl}/identity/resolve/${encodeURIComponent(did)}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${serviceToken}`,
          },
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!response.ok) return null;

      const body = await response.json() as {
        didDocument?: {
          id?: string;
          verificationMethod?: ResolvedVerificationMethod[];
        };
      };

      // Defense in depth: reject responses whose DID does not match the
      // one we asked about (prevents a malicious resolver from substituting
      // its own keys).
      if (!body.didDocument || body.didDocument.id !== did) return null;

      const methods = body.didDocument.verificationMethod;
      const method = Array.isArray(methods) ? methods[0] : undefined;
      if (!method) return null;
      const ed25519PublicKeyHex = method.publicKeyHex ?? method.publicKeyMultibase;
      if (!ed25519PublicKeyHex) return null;

      const pq = readMlDsa65Key(methods as ResolvedVerificationMethod[]);
      return { ed25519PublicKeyHex, mlDsa65PublicKeyHex: pq.hex, pqKeyDeclared: pq.declared };
    } catch (err) {
      console.warn(`[vc-service] public key lookup failed for ${did}:`, (err as Error).message);
      return null;
    }
  }
}