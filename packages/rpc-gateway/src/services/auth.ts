import { AuthMessage } from '../models/rpc.js';
import { DIDJWTService, DIDJWTPayload } from './did-jwt.js';
import { MTLSService, ClientCertificate } from './mtls.js';
import { IncomingMessage } from 'http';
import { nonceService, verifySignatureCompat } from '@atp/shared';
import { IDENTITY_URL } from './endpoints.js';

export interface AuthContext {
  did?: string;
  trustLevel?: string;
  capabilities?: string[];
  authenticated: boolean;
  authMethod: 'did-signature' | 'did-jwt' | 'mtls' | 'none';
  certificate?: ClientCertificate;
  jwt?: DIDJWTPayload;
}

export class AuthService {
  private didJWTService: DIDJWTService;
  private mtlsService?: MTLSService;

  constructor(mtlsService?: MTLSService) {
    this.didJWTService = new DIDJWTService();
    this.mtlsService = mtlsService;
  }

  async authenticateRequest(req: IncomingMessage, authHeader?: string): Promise<AuthContext> {
    const context: AuthContext = {
      authenticated: false,
      authMethod: 'none',
    };

    // Try mTLS authentication first
    if (this.mtlsService) {
      const certificate = this.mtlsService.extractClientCertificate(req);
      if (certificate) {
        const isValid = await this.mtlsService.validateClientCertificate(certificate);
        if (isValid) {
          context.authenticated = true;
          context.authMethod = 'mtls';
          context.certificate = certificate;
          context.did = certificate.did;
          await this.enrichContextWithDIDInfo(context);
          return context;
        }
      }
    }

    // Try DID-JWT authentication
    if (authHeader?.startsWith('Bearer ')) {
      const jwt = authHeader.substring(7);
      const payload = await this.didJWTService.verifyDIDJWT(jwt);
      if (payload) {
        context.authenticated = true;
        context.authMethod = 'did-jwt';
        context.jwt = payload;
        context.did = payload.did;
        // The agent signed this token itself. Capabilities and trust level written into it are its
        // own claims, so none are granted here; the trust level comes from the resolved DID Document.
        context.capabilities = [];
        await this.enrichContextWithDIDInfo(context);
        return context;
      }
    }

    return context;
  }

  async verifyAuth(authData: AuthMessage): Promise<boolean> {
    try {
      // Validate nonce to prevent replay attacks
      if (!authData.nonce || !await nonceService.validateNonce(authData.did, authData.nonce, authData.timestamp)) {
        console.warn('Invalid or replayed nonce');
        return false;
      }

      // Verify timestamp window: tight ±10s window to bound the replay
      // attempt surface even when nonce persistence is briefly unavailable.
      // Future-dated timestamps beyond clock-skew tolerance are also rejected.
      const now = Date.now();
      const age = now - authData.timestamp;
      const maxAgeMs = 10 * 1000;
      const clockSkewToleranceMs = 2 * 1000;
      if (age < -clockSkewToleranceMs || age > maxAgeMs) {
        console.warn(`Authentication timestamp outside window: ${age}ms`);
        return false;
      }

      // Create challenge message
      const challenge = `${authData.did}:${authData.timestamp}`;
      
      // Verify signature against DID document
      const didDocument = await this.resolveDID(authData.did);
      if (!didDocument) {
        console.warn('Could not resolve DID document');
        return false;
      }

      const publicKey = this.extractPublicKey(didDocument);
      if (!publicKey) {
        console.warn('Could not extract public key from DID document');
        return false;
      }

      // Post-quantum key, when the DID Document lists one. Passing it lets
      // an ML-DSA-65 proof verify, and lets the classical-only policy refuse
      // an Ed25519-only proof from an identity that already has ML-DSA-65.
      const postQuantumKey = this.extractMlDsa65PublicKey(didDocument);
      if (postQuantumKey.declared && !postQuantumKey.hex) {
        console.warn('DID document declares an ML-DSA-65 key that could not be decoded');
        return false;
      }

      const isValid = await this.verifySignature(challenge, authData.proof, publicKey, postQuantumKey.hex);
      return isValid;
    } catch (error) {
      console.error('Authentication verification failed:', error);
      return false;
    }
  }

  async createAuthChallenge(did: string): Promise<string> {
    return await this.didJWTService.createAuthChallenge(did);
  }

  async verifyAuthResponse(challenge: string, response: string, signature: string, did: string): Promise<boolean> {
    return await this.didJWTService.verifyAuthResponse(challenge, response, signature, did);
  }

  private async enrichContextWithDIDInfo(context: AuthContext): Promise<void> {
    if (!context.did) {
      return;
    }

    try {
      const didDocument = await this.resolveDID(context.did);
      if (didDocument?.metadata) {
        context.trustLevel = didDocument.metadata.trustLevel;
      }
    } catch (error) {
      console.warn('Could not enrich auth context with DID info:', error);
    }
  }

  private async resolveDID(did: string): Promise<any> {
    try {
      // Call identity service to resolve DID
      const response = await fetch(`${IDENTITY_URL}/identity/${encodeURIComponent(did)}`);
      if (!response.ok) {
        return null;
      }
      
      const result = await response.json() as any;
      return (result as any).success ? (result as any).data : null;
    } catch (error) {
      console.error('Failed to resolve DID:', error);
      return null;
    }
  }

  private extractPublicKey(didDocument: any): string | null {
    try {
      const verificationMethod = didDocument.verificationMethod?.[0];
      if (!verificationMethod) {
        return null;
      }

      // Extract public key from multibase encoding
      const multibase = verificationMethod.publicKeyMultibase;
      if (!multibase || !multibase.startsWith('z')) {
        return null;
      }

      // Decode base58 and remove ed25519 prefix
      const decoded = this.base58decode(multibase.slice(1));
      if (decoded.length < 2) {
        return null;
      }

      // Remove ed25519 prefix (0xed, 0x01)
      const publicKeyBytes = decoded.slice(2);
      return Buffer.from(publicKeyBytes).toString('hex');
    } catch (error) {
      console.error('Failed to extract public key:', error);
      return null;
    }
  }

  /**
   * Find the ML-DSA-65 verification key in a DID Document.
   *
   * `declared` is true when the document lists a post-quantum method at all;
   * `hex` is set only when its key decodes to exactly 1952 bytes. A key that
   * is declared but undecodable must fail authentication, never fall back to
   * Ed25519, so the caller checks both fields.
   */
  private extractMlDsa65PublicKey(didDocument: any): { declared: boolean; hex?: string } {
    const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
    const ED25519_PUBLIC_KEY_BYTES = 32;
    const methods: any[] = Array.isArray(didDocument?.verificationMethod) ? didDocument.verificationMethod : [];
    let declared = false;

    for (const method of methods) {
      try {
        // did:atp v2: a JsonWebKey with kty AKP and alg ML-DSA-65.
        const jwk = method?.publicKeyJwk;
        if (jwk && jwk.alg === 'ML-DSA-65') {
          declared = true;
          if (jwk.kty === 'AKP' && typeof jwk.pub === 'string' && /^[A-Za-z0-9_-]+$/.test(jwk.pub)) {
            const bytes = Buffer.from(jwk.pub, 'base64url');
            if (bytes.length === ML_DSA_65_PUBLIC_KEY_BYTES) {
              return { declared, hex: bytes.toString('hex') };
            }
          }
          continue;
        }

        // Older hybrid encoding: a multibase key holding the ML-DSA-65 key,
        // optionally preceded by the 32-byte Ed25519 key.
        if (method?.type === 'DilithiumVerificationKey2023') {
          declared = true;
          const multibase = method.publicKeyMultibase;
          if (typeof multibase === 'string' && multibase.startsWith('z')) {
            const decoded = this.base58decode(multibase.slice(1)).slice(2);
            if (decoded.length === ML_DSA_65_PUBLIC_KEY_BYTES) {
              return { declared, hex: Buffer.from(decoded).toString('hex') };
            }
            if (decoded.length === ED25519_PUBLIC_KEY_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES) {
              return { declared, hex: Buffer.from(decoded.slice(ED25519_PUBLIC_KEY_BYTES)).toString('hex') };
            }
          }
        }
      } catch {
        // An undecodable entry leaves `declared` true and `hex` unset.
      }
    }

    return { declared };
  }

  private async verifySignature(
    message: string,
    signatureHex: string,
    publicKeyHex: string,
    mlDsa65PublicKeyHex?: string
  ): Promise<boolean> {
    try {
      // Legacy Ed25519 signatures verify for identities that have no
      // post-quantum key. An identity whose DID Document lists an ML-DSA-65
      // key must present an ML-DSA-65 signature, unless the deployment sets
      // ATP_CLASSICAL_ONLY_SIGNATURES=allow (see @atp/shared verify-compat).
      const result = await verifySignatureCompat(message, signatureHex, {
        ed25519PublicKeyHex: publicKeyHex,
        mlDsa65PublicKeyHex,
      });
      return result.valid;
    } catch (error) {
      console.error('Signature verification failed:', error);
      return false;
    }
  }

  private base58decode(str: string): Uint8Array {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let num = BigInt(0);
    let multi = BigInt(1);
    
    for (let i = str.length - 1; i >= 0; i--) {
      const char = str[i];
      const charIndex = alphabet.indexOf(char);
      if (charIndex === -1) {
        throw new Error('Invalid base58 character');
      }
      num += BigInt(charIndex) * multi;
      multi *= 58n;
    }
    
    // Convert to bytes
    const bytes: number[] = [];
    while (num > 0) {
      bytes.unshift(Number(num % 256n));
      num = num / 256n;
    }
    
    // Add leading zeros
    for (let i = 0; i < str.length && str[i] === '1'; i++) {
      bytes.unshift(0);
    }
    
    return new Uint8Array(bytes);
  }

  isAuthorized(context: AuthContext, requiredCapability?: string, minimumTrustLevel?: string): boolean {
    if (!context.authenticated) {
      return false;
    }

    // A requirement the context cannot show it meets is not met.
    if (requiredCapability && !(context.capabilities ?? []).includes(requiredCapability)) {
      return false;
    }

    if (minimumTrustLevel) {
      const trustLevels = ['untrusted', 'basic', 'verified', 'premium', 'enterprise'];
      const currentLevel = context.trustLevel ? trustLevels.indexOf(context.trustLevel.toLowerCase()) : -1;
      const requiredLevel = trustLevels.indexOf(minimumTrustLevel.toLowerCase());
      if (currentLevel < 0 || requiredLevel < 0 || currentLevel < requiredLevel) {
        return false;
      }
    }

    return true;
  }
}