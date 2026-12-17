import { JWTPayload, SignJWT, jwtVerify, decodeProtectedHeader } from 'jose';
import { randomBytes, createPrivateKey, createPublicKey, type KeyObject } from 'crypto';
import { initializeCrypto, resolveClassicalOnlyPolicy } from '@atp/shared';
import * as ed25519 from '@noble/ed25519';

initializeCrypto();

/**
 * Claims in a DID-JWT. The agent signs the token itself, so every claim in it is the agent's own
 * statement. `capabilities` and `trustLevel` are kept for compatibility with callers that write
 * them, but the gateway never grants anything on their strength.
 */
export interface DIDJWTPayload extends JWTPayload {
  did: string;
  nonce: string;
  capabilities?: string[];
  trustLevel?: string;
}

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function ed25519PrivateKey(privateKeyHex: string): KeyObject {
  const seed = Buffer.from(privateKeyHex, 'hex');
  if (seed.length !== 32) throw new Error('Ed25519 private key must be 32 bytes (64 hex characters)');
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

function ed25519PublicKey(publicKeyHex: string): KeyObject {
  const raw = Buffer.from(publicKeyHex, 'hex');
  if (raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
}

/** Whether a DID Document lists a post-quantum (ML-DSA) key in any encoding the gateway knows. */
function declaresPostQuantumKey(didDocument: any): boolean {
  const methods: any[] = Array.isArray(didDocument?.verificationMethod) ? didDocument.verificationMethod : [];
  return methods.some((m) =>
    (typeof m?.publicKeyJwk?.alg === 'string' && m.publicKeyJwk.alg.startsWith('ML-DSA')) ||
    m?.type === 'DilithiumVerificationKey2023'
  );
}

export class DIDJWTService {
  constructor() {}

  async createDIDJWT(
    payload: DIDJWTPayload,
    privateKeyHex: string,
    did: string,
    expiresIn: string = '1h'
  ): Promise<string> {
    const privateKey = ed25519PrivateKey(privateKeyHex);

    // Create a JWT with Ed25519 algorithm
    const jwt = await new SignJWT(payload)
      .setProtectedHeader({
        alg: 'EdDSA',
        typ: 'JWT',
        kid: `${did}#key-1`,
      })
      .setIssuedAt()
      .setIssuer(did)
      .setSubject(did)
      .setAudience('atp-gateway')
      .setExpirationTime(expiresIn)
      .sign(privateKey);

    return jwt;
  }

  /**
   * Verify a DID-JWT and return its claims, or null. Only the signing DID is established: the
   * caller must not treat `capabilities` or `trustLevel` in the result as granted.
   */
  async verifyDIDJWT(jwt: string): Promise<DIDJWTPayload | null> {
    try {
      const header = decodeProtectedHeader(jwt);
      if (header.alg !== 'EdDSA' || typeof header.kid !== 'string' || !header.kid.includes('#')) {
        console.warn('JWT must be EdDSA with a kid naming a verification method');
        return null;
      }
      const kid = header.kid;
      const did = kid.split('#')[0];

      const didDocument = await this.resolveDID(did);
      if (!didDocument) {
        console.warn('Could not resolve DID from JWT');
        return null;
      }

      // A DID-JWT is an Ed25519 signature, so the classical-only policy applies to it as it does to
      // a signed auth message (see @atp/shared verify-compat).
      const policy = resolveClassicalOnlyPolicy();
      if (policy === 'deny' || (policy === 'deny-when-pq-key' && declaresPostQuantumKey(didDocument))) {
        console.warn('DID-JWT refused: classical-only (Ed25519) signature not accepted for this identity');
        return null;
      }

      const publicKey = this.extractPublicKey(didDocument, kid);
      if (!publicKey) {
        console.warn('The DID Document has no Ed25519 key with the JWT kid');
        return null;
      }

      const { payload } = await jwtVerify(jwt, ed25519PublicKey(publicKey), {
        algorithms: ['EdDSA'],
        issuer: did,
        audience: 'atp-gateway',
      });

      // The authenticated identity is the DID that signed. A `did` claim naming anyone else is refused.
      if (payload.did !== undefined && payload.did !== did) {
        console.warn('DID-JWT did claim does not match the signing DID');
        return null;
      }

      return { ...(payload as DIDJWTPayload), did };
    } catch (error) {
      console.error('DID-JWT verification failed:', error);
      return null;
    }
  }

  async createAuthChallenge(did: string): Promise<string> {
    const nonce = this.generateNonce();
    const challenge = {
      did,
      nonce,
      timestamp: Date.now(),
      challenge: 'atp-auth-challenge',
    };

    return Buffer.from(JSON.stringify(challenge)).toString('base64url');
  }

  async verifyAuthResponse(
    challenge: string,
    response: string,
    signature: string,
    did: string
  ): Promise<boolean> {
    try {
      // Decode challenge
      const challengeData = JSON.parse(Buffer.from(challenge, 'base64url').toString());
      
      // Verify timestamp (within 5 minutes)
      const now = Date.now();
      if (Math.abs(now - challengeData.timestamp) > 5 * 60 * 1000) {
        console.warn('Challenge timestamp expired');
        return false;
      }

      // Verify DID matches
      if (challengeData.did !== did) {
        console.warn('DID mismatch in challenge');
        return false;
      }

      // Resolve DID to get public key
      const didDocument = await this.resolveDID(did);
      if (!didDocument) {
        return false;
      }

      const publicKey = this.extractPublicKey(didDocument);
      if (!publicKey) {
        return false;
      }

      // Verify signature
      const message = `${challenge}:${response}`;
      const messageBytes = Buffer.from(message, 'utf8');
      const signatureBytes = Buffer.from(signature, 'hex');
      const publicKeyBytes = Buffer.from(publicKey, 'hex');

      return await ed25519.verify(signatureBytes, messageBytes, publicKeyBytes);
    } catch (error) {
      console.error('Auth response verification failed:', error);
      return false;
    }
  }

  private async resolveDID(did: string): Promise<any> {
    try {
      // Call identity service to resolve DID
      const identityUrl = process.env.ATP_IDENTITY_URL ?? 'http://localhost:3001';
      const response = await fetch(`${identityUrl}/identity/${encodeURIComponent(did)}`);
      if (!response.ok) {
        return null;
      }
      
      const result = await response.json() as any;
      return result.success ? result.data : null;
    } catch (error) {
      console.error('Failed to resolve DID:', error);
      return null;
    }
  }

  /**
   * The Ed25519 key of the verification method `kid` names, or, with no kid (the challenge-response
   * path), the first verification method, as before.
   */
  private extractPublicKey(didDocument: any, kid?: string): string | null {
    try {
      const methods: any[] = Array.isArray(didDocument.verificationMethod) ? didDocument.verificationMethod : [];
      const verificationMethod = kid === undefined ? methods[0] : methods.find((m) => m?.id === kid);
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

  private generateNonce(): string {
    try {
      // Use Node.js crypto since this is a server-side service
      const buffer = randomBytes(16);
      return buffer.toString('hex');
    } catch {
      // Fallback to generating pseudo-random bytes
      const bytes = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
      return Buffer.from(bytes).toString('hex');
    }
  }
}