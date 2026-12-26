import {
  DIDDocument,
  DIDRegistrationRequest,
  DIDRegistrationResponse,
  PairwiseDIDRegistrationRequest,
  RegisteredServicesSchema,
  Service,
  servicesProofMessage,
} from '../models/did.js';
import { CryptoUtils, QuantumSafeKeyPair } from '../utils/crypto.js';
import { StorageService } from './storage.js';
import { ConflictError, ValidationError } from '../errors.js';
import {
  TrustLevel,
  TrustLevelManager,
  PQCAlgorithm,
  verifySignatureCompat,
  detectSignatureAlgorithm,
  resolveClassicalOnlyPolicy,
} from '@atp/shared';

/** Environment variable: whether pairwise registration requires the ML-DSA-65 proof. */
export const PAIRWISE_PQ_PROOF_ENV = 'ATP_PAIRWISE_PQ_PROOF';

/**
 * `required` (default): registration needs a proof from each key. `optional`:
 * the single-proof behaviour, for clients that have not been updated. Any
 * other value is treated as `required`, so a typo cannot weaken registration.
 */
export function resolvePairwisePqProofMode(
  env: Record<string, string | undefined> = process.env
): 'required' | 'optional' {
  return env[PAIRWISE_PQ_PROOF_ENV]?.trim().toLowerCase() === 'optional' ? 'optional' : 'required';
}

/** How far `servicesIssuedAt` may be from the server's clock. */
const SERVICES_PROOF_WINDOW_MS = 5 * 60 * 1000;

const sameServices = (a: Service[], b: Service[]): boolean =>
  servicesProofMessage('', a, '') === servicesProofMessage('', b, '');

/** Raw binding public keys split out of a hybrid keypair. */
type HybridBinding = { ed25519PublicKey: Uint8Array; mlDsa65PublicKey: Uint8Array } | null;

export class IdentityService {
  constructor(private storage: StorageService) {}

  async registerDID(request: DIDRegistrationRequest = {}): Promise<DIDRegistrationResponse> {
    // Determine if quantum-safe keys should be generated
    const useQuantumSafe = request.quantumSafe ?? true; // Default to quantum-safe
    const services = this.parseServices(request.services);
    
    let keyPair: QuantumSafeKeyPair;
    
    if (request.publicKey) {
      // Use provided public key (classical mode). Strict hex: a lenient decode
      // stops at the first bad character, so "<someone's key>zz" would name
      // their DID while storing a key that verifies nothing.
      const publicKey = this.decodeHex(request.publicKey, 'publicKey');
      if (publicKey.length !== 32) {
        throw new ValidationError('publicKey must decode to 32 bytes');
      }
      keyPair = {
        publicKey: Buffer.from(publicKey).toString('hex'),
        privateKey: '',
        algorithm: PQCAlgorithm.ED25519,
        isQuantumSafe: false,
        hybridMode: false
      };
    } else {
      // Generate new quantum-safe keys
      keyPair = await CryptoUtils.generateQuantumSafeKeyPair(useQuantumSafe);
    }
    
    // Emit a spec-v2 did:atp identifier (docs/specs/did-atp/index.html): for a
    // hybrid keypair this is a path-type DID carrying both the classical e1_
    // and post-quantum pq1_ binding fingerprints; classical-only keys fall back
    // to the legacy v1 form.
    const binding = CryptoUtils.extractBindingPublicKeys(keyPair);
    const did = CryptoUtils.generateQuantumSafeDID(keyPair, { binding });
    const now = new Date().toISOString();

    // Anyone can know a public key, so a caller who only names one may not
    // attach service endpoints to it: that would let a stranger point somebody
    // else's identity at their own server. A signature proves the key.
    let servicesIssuedAt: string | undefined;
    if (request.publicKey && services.length > 0) {
      servicesIssuedAt = await this.assertSignedServices(did, keyPair.publicKey, services, request);
    }

    const document = await this.registerDocument(
      this.assembleDidDocument(did, keyPair, binding, services, now, servicesIssuedAt ? { servicesIssuedAt } : {}),
      servicesIssuedAt ? { publicKey: keyPair.publicKey, issuedAt: servicesIssuedAt } : undefined
    );
    
    if (!request.publicKey) {
      await this.storage.storeKeyPair({
        did,
        publicKey: keyPair.publicKey,
        privateKey: keyPair.privateKey,
        created: now,
      });
    }

    return {
      did,
      document,
      privateKey: request.publicKey ? undefined : keyPair.privateKey,
      // Quantum-safe response fields
      pqcPrivateKey: request.publicKey ? undefined : keyPair.pqcPrivateKey,
      algorithm: keyPair.algorithm,
      isQuantumSafe: keyPair.isQuantumSafe,
      hybridMode: keyPair.hybridMode,
    };
  }

  /**
   * Register a pairwise (per-peer, unlinkable) did:atp.
   *
   * The per-peer hybrid keypair and the pseudonymous "p_<hex>" path segment
   * MUST be derived client-side (e.g. via `DidAtp.generatePairwise` in
   * `atp-sdk`) from the agent's master secret — the master secret and the
   * derived private keys never leave the caller and are never transmitted to
   * or seen by this service. The caller submits only the resulting public
   * keys plus a signature (`proof`) over the recomputed DID proving control
   * of the matching private key(s). This method independently recomputes the
   * did:atp identifier from the submitted public material, verifies the
   * proof against it (reusing `verifySignatureCompat` — no bespoke crypto),
   * and persists only the public DID Document.
   */
  async registerPairwiseDID(
    request: PairwiseDIDRegistrationRequest
  ): Promise<DIDRegistrationResponse> {
    if (typeof request.peerId !== 'string' || request.peerId.length === 0) {
      throw new ValidationError('peerId must be a non-empty string');
    }
    if (!/^p_[0-9a-fA-F]+$/.test(request.peerSegment || '')) {
      throw new ValidationError('peerSegment must be a "p_<hex>" pseudonym segment');
    }
    const services = this.parseServices(request.services);
    const edPub = this.decodeHex(request.ed25519PublicKey, 'ed25519PublicKey');
    if (edPub.length !== 32) {
      throw new ValidationError('ed25519PublicKey must decode to 32 bytes');
    }
    const mlPub = this.decodeHex(request.mlDsa65PublicKey, 'mlDsa65PublicKey');
    if (mlPub.length !== 1952) {
      throw new ValidationError('mlDsa65PublicKey must decode to 1952 bytes');
    }
    const proofs = [Buffer.from(this.decodeHex(request.proof, 'proof')).toString('hex')];
    if (request.pqProof !== undefined) {
      proofs.push(Buffer.from(this.decodeHex(request.pqProof, 'pqProof')).toString('hex'));
    }

    // Shape the submitted public bytes into the QuantumSafeKeyPair encoding
    // the rest of the service understands. No private key material is ever
    // present here.
    const keyPair: QuantumSafeKeyPair = {
      publicKey: Buffer.from(edPub).toString('hex'),
      privateKey: '',
      pqcPublicKey: Buffer.concat([Buffer.from(edPub), Buffer.from(mlPub)]).toString('hex'),
      algorithm: PQCAlgorithm.CRYSTALS_DILITHIUM,
      isQuantumSafe: true,
      hybridMode: true,
    };

    const binding = CryptoUtils.extractBindingPublicKeys(keyPair);
    // The pseudonym is the single path segment, so the DID is unlinkable.
    const did = CryptoUtils.generateQuantumSafeDID(keyPair, {
      domain: request.domain,
      path: [request.peerSegment],
      binding,
    });

    // Proof of possession: one signature per key over the recomputed DID.
    // Without the ML-DSA-65 proof, a registrant could bind a post-quantum key
    // they do not hold, and the identity's post-quantum binding would rest on
    // a classical signature alone. Each key is checked only with its own
    // algorithm, and every proof that was sent must verify.
    const edKeyHex = keyPair.publicKey;
    const mlKeyHex = Buffer.from(mlPub).toString('hex');
    const proven = { ed25519: false, 'ml-dsa-65': false };
    for (const proofHex of proofs) {
      const algorithm = detectSignatureAlgorithm(proofHex);
      if (algorithm === null || proven[algorithm]) {
        throw new ValidationError(
          'each proof must be one Ed25519 or one ML-DSA-65 signature, at most one per key'
        );
      }
      const result = await verifySignatureCompat(
        did,
        proofHex,
        algorithm === 'ed25519' ? { ed25519PublicKeyHex: edKeyHex } : { mlDsa65PublicKeyHex: mlKeyHex },
        // The Ed25519 key is being proven on its own here; the classical-only
        // policy is applied to the pair below, not to this single check.
        { algorithm, classicalOnly: 'allow' }
      );
      if (!result.valid) {
        throw new ValidationError('proof does not verify against the submitted public keys');
      }
      proven[algorithm] = true;
    }

    if (resolvePairwisePqProofMode() === 'required') {
      if (!proven.ed25519 || !proven['ml-dsa-65']) {
        throw new ValidationError(
          'registration needs two proofs over the DID: an Ed25519 signature and an ML-DSA-65 ' +
            'signature (pqProof), one for each submitted key'
        );
      }
    } else {
      // Migration mode (ATP_PAIRWISE_PQ_PROOF=optional): one proof is enough,
      // as before. Which single proof is acceptable follows the classical-only
      // policy, which on this path defaults to accepting Ed25519.
      const classicalOnly = resolveClassicalOnlyPolicy(undefined, 'allow');
      if (!proven['ml-dsa-65'] && classicalOnly !== 'allow') {
        throw new ValidationError('proof does not verify against the submitted public keys');
      }
    }

    const now = new Date().toISOString();

    // Persist only the public document — private keys are never seen here.
    const document = await this.registerDocument(
      this.assembleDidDocument(did, keyPair, binding, services, now, {
        pairwise: true,
        peerSegment: request.peerSegment,
      })
    );

    return {
      did,
      document,
      algorithm: keyPair.algorithm,
      isQuantumSafe: true,
      hybridMode: true,
      peerSegment: request.peerSegment,
    };
  }

  /**
   * Store a newly registered document without ever replacing one. Registering
   * the same thing again returns the stored record unchanged, so an agent that
   * registers on every start keeps its trust level. `signed` is set when the
   * caller proved the key and signed the endpoints: only then may a repeat
   * registration change the stored endpoints, and it changes nothing else.
   */
  private async registerDocument(
    document: DIDDocument,
    signed?: { publicKey: string; issuedAt: string }
  ): Promise<DIDDocument> {
    if (await this.storage.insertDIDDocument(document)) return document;

    const stored = await this.modifyDocument(document.id, (existing) => {
      if (document.service.length === 0 || sameServices(document.service, existing.service ?? [])) return null;

      // After a rotation the original key no longer speaks for the identity.
      const holdsCurrentKey =
        signed && existing.verificationMethod.some((method) => method.publicKeyHex === signed.publicKey);
      const lastIssuedAt = existing.metadata?.additionalInfo?.servicesIssuedAt;
      if (!signed || !holdsCurrentKey || (typeof lastIssuedAt === 'string' && signed.issuedAt <= lastIssuedAt)) {
        throw new ConflictError(`${document.id} is already registered; this request cannot change it`);
      }
      return {
        ...existing,
        service: document.service,
        updated: document.updated,
        metadata: {
          ...(existing.metadata ?? document.metadata!),
          additionalInfo: { ...existing.metadata?.additionalInfo, servicesIssuedAt: signed.issuedAt },
        },
      };
    });
    if (!stored) throw new ConflictError(`${document.id} was removed during registration; try again`);
    return stored;
  }

  /**
   * Read a record, apply `change` and store the result only if nothing else
   * changed the record meanwhile; otherwise start again from the new state.
   * `change` returns null to leave it as it is. Null when there is no record.
   */
  private async modifyDocument(
    did: string,
    change: (existing: DIDDocument) => DIDDocument | null
  ): Promise<DIDDocument | null> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const existing = await this.storage.getDIDDocument(did);
      if (!existing) return null;
      const next = change(existing);
      if (!next) return existing;
      if (await this.storage.replaceDIDDocument(existing, next)) return next;
    }
    throw new ConflictError(`${did} is being changed by other requests; try again`);
  }

  private parseServices(services: unknown): Service[] {
    const parsed = RegisteredServicesSchema.safeParse(services ?? []);
    if (!parsed.success) {
      throw new ValidationError('services must be a list of at most 20 {id, type, serviceEndpoint} objects');
    }
    return parsed.data;
  }

  /** Require the key's signature over exactly these endpoints. Returns the signed time. */
  private async assertSignedServices(
    did: string,
    publicKey: string,
    services: Service[],
    request: DIDRegistrationRequest
  ): Promise<string> {
    const { servicesProof, servicesIssuedAt } = request;
    if (!servicesProof || typeof servicesIssuedAt !== 'string') {
      throw new ValidationError(
        'services need servicesProof and servicesIssuedAt: see docs/SERVICE-WRITE-ACCESS.md'
      );
    }
    const issuedAt = new Date(servicesIssuedAt);
    // Only the exact toISOString() form, so later comparisons order by time.
    if (Number.isNaN(issuedAt.getTime()) || issuedAt.toISOString() !== servicesIssuedAt) {
      throw new ValidationError('servicesIssuedAt must look like 2026-12-22T16:00:00.000Z');
    }
    if (Math.abs(Date.now() - issuedAt.getTime()) > SERVICES_PROOF_WINDOW_MS) {
      throw new ValidationError('servicesIssuedAt must be within 5 minutes of now');
    }
    const proofHex = Buffer.from(this.decodeHex(servicesProof, 'servicesProof')).toString('hex');
    const result = await verifySignatureCompat(
      servicesProofMessage(did, services, servicesIssuedAt),
      proofHex,
      { ed25519PublicKeyHex: publicKey },
      { algorithm: 'ed25519', classicalOnly: 'allow' }
    );
    if (!result.valid) {
      throw new ValidationError('servicesProof does not verify against publicKey');
    }
    return servicesIssuedAt;
  }

  /** Strictly decode a hex string (even length, hex chars only). */
  private decodeHex(hex: string, field: string): Uint8Array {
    if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new ValidationError(`${field} must be a non-empty, even-length hex string`);
    }
    return new Uint8Array(Buffer.from(hex, 'hex'));
  }

  /**
   * Assemble a did:atp DID Document for a (preferably hybrid) keypair. Shared by
   * standard and pairwise registration so the dual-binding verification-method
   * and proof structure has a single implementation. `extraInfo` is merged into
   * `metadata.additionalInfo` (used e.g. to flag pairwise DIDs).
   */
  private assembleDidDocument(
    did: string,
    keyPair: QuantumSafeKeyPair,
    binding: HybridBinding,
    services: Service[] | undefined,
    now: string,
    extraInfo: Record<string, unknown> = {}
  ): DIDDocument {
    const verificationMethodId = `${did}#key-ed25519`;
    const pqcVerificationMethodId = `${did}#key-mldsa65`;

    const verificationMethods = [];

    // Classical Ed25519 verification method (the did:wba e1_ binding).
    verificationMethods.push({
      id: verificationMethodId,
      type: 'Ed25519VerificationKey2020',
      controller: did,
      publicKeyMultibase: CryptoUtils.encodeMultibase(Buffer.from(keyPair.publicKey, 'hex')),
      // Same key in hex, so hex-verifying consumers need not decode multibase.
      publicKeyHex: keyPair.publicKey,
    });

    // Add the post-quantum ML-DSA-65 binding as an RFC 9964 AKP JWK, so the
    // verification method's RFC 7638 thumbprint matches the pq1_ segment of
    // the v2 identifier.
    if (binding) {
      verificationMethods.push({
        id: pqcVerificationMethodId,
        type: 'JsonWebKey',
        controller: did,
        publicKeyJwk: {
          kty: 'AKP',
          alg: 'ML-DSA-65',
          pub: CryptoUtils.base64url(binding.mlDsa65PublicKey),
        },
      });
    } else if (keyPair.isQuantumSafe && keyPair.pqcPublicKey) {
      // Defensive fallback for any non-standard hybrid encoding.
      verificationMethods.push({
        id: pqcVerificationMethodId,
        type: 'DilithiumVerificationKey2023',
        controller: did,
        publicKeyMultibase: CryptoUtils.encodeMultibase(Buffer.from(keyPair.pqcPublicKey, 'hex')),
      });
    }

    return {
      '@context': [
        'https://www.w3.org/ns/did/v1',
        'https://w3id.org/security/suites/ed25519-2020/v1',
        ...(keyPair.isQuantumSafe ? ['https://w3id.org/security/suites/dilithium-2023/v1'] : [])
      ],
      id: did,
      verificationMethod: verificationMethods,
      authentication: [
        verificationMethodId,
        ...(keyPair.isQuantumSafe ? [pqcVerificationMethodId] : [])
      ],
      assertionMethod: [
        verificationMethodId,
        ...(keyPair.isQuantumSafe ? [pqcVerificationMethodId] : [])
      ],
      keyAgreement: [verificationMethodId],
      capabilityInvocation: [
        verificationMethodId,
        ...(keyPair.isQuantumSafe ? [pqcVerificationMethodId] : [])
      ],
      capabilityDelegation: [
        verificationMethodId,
        ...(keyPair.isQuantumSafe ? [pqcVerificationMethodId] : [])
      ],
      service: services || [],
      created: now,
      updated: now,
      metadata: {
        protocol: 'Agent Trust Protocol™',
        version: '2.0.0',
        trustLevel: TrustLevel.UNTRUSTED,
        additionalInfo: {
          createdBy: 'ATP Identity Service',
          initialTrustLevel: TrustLevel.UNTRUSTED,
          // did:atp identifier syntax version: 'v2' = spec path-type DID with
          // e1_/pq1_ binding fingerprints; 'v1' = legacy did:atp:<multibase>.
          didMethodVersion: binding ? 'v2' : 'v1',
          // Quantum-safe metadata
          algorithm: keyPair.algorithm,
          isQuantumSafe: keyPair.isQuantumSafe,
          hybridMode: keyPair.hybridMode,
          supportedAlgorithms: keyPair.isQuantumSafe
            ? [PQCAlgorithm.ED25519, PQCAlgorithm.CRYSTALS_DILITHIUM]
            : [PQCAlgorithm.ED25519],
          ...extraInfo,
        },
      },
    };
  }

  async resolveDID(did: string): Promise<DIDDocument | null> {
    // 1. Always check local storage first (covers did:atp: DIDs and cached externals)
    const local = await this.storage.getDIDDocument(did);
    if (local) return local;

    // 2. For non-ATP DIDs, try the universal resolver or a configured external resolver
    if (!did.startsWith('did:atp:')) {
      return this.resolveExternalDID(did);
    }

    return null;
  }

  private async resolveExternalDID(did: string): Promise<DIDDocument | null> {
    const resolverUrl = process.env.DID_UNIVERSAL_RESOLVER_URL;
    if (!resolverUrl) {
      console.warn('[IdentityService] DID_UNIVERSAL_RESOLVER_URL not configured; refusing to resolve external DIDs');
      return null;
    }

    let parsed: URL;
    try {
      parsed = new URL(resolverUrl);
    } catch {
      console.warn('[IdentityService] DID_UNIVERSAL_RESOLVER_URL is not a valid URL');
      return null;
    }
    // Require HTTPS for any non-localhost resolver to prevent MITM-injected
    // DID documents from being cached and trusted.
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      console.warn('[IdentityService] external DID resolver must use HTTPS');
      return null;
    }

    try {
      const response = await fetch(
        `${resolverUrl.replace(/\/+$/, '')}/1.0/identifiers/${encodeURIComponent(did)}`,
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!response.ok) return null;

      const body = await response.json() as { didDocument?: DIDDocument };
      const doc = body.didDocument;
      if (!doc) return null;

      // Trust boundary: the resolver is external and may be malicious. At a
      // minimum, require the returned document to identify itself as the
      // DID we asked about. Until the resolver response is itself
      // cryptographically verified (e.g. DNSSEC or blockchain anchor), tag
      // the cached document as unverified so callers can decide whether to
      // trust it for signature verification.
      if (doc.id !== did) {
        console.warn(`[IdentityService] resolver returned mismatched DID: expected ${did}, got ${doc.id}`);
        return null;
      }

      // Copy only what a DID document says about itself. `metadata` holds this
      // service's own trust level, which an outsider must not bring along.
      const now = new Date().toISOString();
      const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);
      const taggedDoc: DIDDocument & { _verification?: string } = {
        '@context': list(doc['@context']),
        id: did,
        verificationMethod: list(doc.verificationMethod),
        authentication: list(doc.authentication),
        assertionMethod: list(doc.assertionMethod),
        keyAgreement: list(doc.keyAgreement),
        capabilityInvocation: list(doc.capabilityInvocation),
        capabilityDelegation: list(doc.capabilityDelegation),
        service: list(doc.service),
        created: now,
        updated: now,
        metadata: { protocol: 'external', version: '1.0.0', trustLevel: TrustLevel.UNTRUSTED },
        _verification: 'unverified-external',
      };
      // Never over a record: an operator may have set a level meanwhile.
      if (await this.storage.insertDIDDocument(taggedDoc)) return taggedDoc;
      return await this.storage.getDIDDocument(did);
    } catch (error) {
      console.warn(`[IdentityService] External DID resolution failed for ${did}:`, (error as Error).message);
      return null;
    }
  }

  async rotateKeys(did: string): Promise<DIDDocument | null> {
    const existingDoc = await this.storage.getDIDDocument(did);
    if (!existingDoc) {
      return null;
    }

    // A spec-v2 did:atp binds the identifier to its key fingerprints
    // (…:e1_<thumbprint>:pq1_<thumbprint>), so rotating a binding key changes
    // the DID itself (docs/specs/did-atp/index.html, "Method Operations"). An
    // in-place rotation that keeps the same DID would leave the document's keys
    // inconsistent with the identifier — and previously dropped the ML-DSA-65
    // verification method entirely. Reject it explicitly rather than emit a
    // broken dual-binding document; a v2 agent rotates by re-registering.
    if (/:e1_[A-Za-z0-9_-]+:pq1_[A-Za-z0-9_-]+$/.test(did)) {
      throw new Error(
        `Cannot rotate keys in place for spec-v2 did:atp identifier ${did}: ` +
          'rotating a binding key changes the DID. Re-register to obtain a new did:atp.'
      );
    }

    const newKeyPair = await this.storage.rotateKey(did);
    const now = new Date().toISOString();
    
    const verificationMethodId = `${did}#key-1`;
    
    return this.modifyDocument(did, (current) => ({
      ...current,
      verificationMethod: [{
        id: verificationMethodId,
        type: 'Ed25519VerificationKey2020',
        controller: did,
        publicKeyMultibase: CryptoUtils.encodeMultibase(Buffer.from(newKeyPair.publicKey, 'hex')),
        // Same key in hex, so hex-verifying consumers need not decode multibase.
        publicKeyHex: newKeyPair.publicKey,
      }],
      updated: now,
    }));
  }

  async addService(did: string, service: Service): Promise<DIDDocument | null> {
    const existingDoc = await this.storage.getDIDDocument(did);
    if (!existingDoc) {
      return null;
    }

    const updatedDocument: DIDDocument = {
      ...existingDoc,
      service: [...existingDoc.service, service],
      updated: new Date().toISOString(),
    };

    await this.storage.storeDIDDocument(updatedDocument);
    return updatedDocument;
  }

  async listDIDs(): Promise<string[]> {
    return await this.storage.listDIDs();
  }

  /** `changedBy` is the authenticated caller, recorded with the change. */
  async updateTrustLevel(did: string, trustLevel: string, changedBy?: string): Promise<DIDDocument | null> {
    if (!TrustLevelManager.validateTrustLevel(trustLevel)) {
      throw new ValidationError(`Invalid trust level: ${trustLevel}`);
    }

    return this.modifyDocument(did, (existingDoc) => ({
      ...existingDoc,
      metadata: {
        ...(existingDoc.metadata || {
          protocol: 'Agent Trust Protocol™',
          version: '1.0.0',
        }),
        trustLevel: trustLevel as TrustLevel,
        additionalInfo: {
          ...existingDoc.metadata?.additionalInfo,
          lastTrustLevelUpdate: new Date().toISOString(),
          lastTrustLevelUpdateBy: changedBy ?? null,
          previousTrustLevel: existingDoc.metadata?.trustLevel,
        },
      },
      updated: new Date().toISOString(),
    }));
  }

  async getTrustLevelInfo(did: string): Promise<{
    currentLevel: TrustLevel;
    capabilities: string[];
    nextLevel: TrustLevel | null;
    upgradeRequirements: string[];
  } | null> {
    const document = await this.storage.getDIDDocument(did);
    if (!document || !document.metadata?.trustLevel) {
      return null;
    }

    const currentLevel = document.metadata.trustLevel as TrustLevel;
    const nextLevel = TrustLevelManager.getNextLevel(currentLevel);
    const upgradeRequirements = nextLevel 
      ? TrustLevelManager.getUpgradeRequirements(currentLevel, nextLevel)
      : [];

    return {
      currentLevel,
      capabilities: TrustLevelManager.hasCapability(currentLevel, 'read-public') ? ['read-public'] : [],
      nextLevel,
      upgradeRequirements,
    };
  }
}