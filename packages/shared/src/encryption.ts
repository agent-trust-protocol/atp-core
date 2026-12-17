import { randomBytes, createCipheriv, createDecipheriv, scrypt, timingSafeEqual, createHash, createHmac } from 'crypto';
import { promisify } from 'util';
import * as ed25519 from '@noble/ed25519';

const scryptAsync = promisify(scrypt);

export interface EncryptedData {
  data: string; // Base64 encoded encrypted data
  iv: string; // Base64 encoded initialization vector
  salt: string; // Base64 encoded salt
  tag: string; // Base64 encoded authentication tag
  algorithm: string; // Encryption algorithm used
  keyDerivation: string; // Key derivation method
}

/**
 * ATP™ Enhanced Encryption Service
 * Provides:
 * - AES-256-GCM for symmetric encryption
 * - Ed25519 signatures
 * - HMAC for message authentication
 *
 * It does not provide a key exchange. An earlier `performKeyExchange`, and the
 * `encryptE2E` / `decryptE2E` helpers built on it, were removed: the function
 * XORed a private key with the peer's public key, which is not a key exchange,
 * gives the two sides different values, and reveals the private key to anyone
 * who learns the result. Nothing in this repository called them. For message
 * encryption use the hybrid provider in `crypto/pqc-crypto.ts`.
 */
export class ATPEncryptionService {
  private static readonly ALGORITHM = 'aes-256-gcm';
  private static readonly KEY_LENGTH = 32; // 256 bits
  private static readonly IV_LENGTH = 16; // 128 bits
  private static readonly SALT_LENGTH = 32; // 256 bits
  private static readonly TAG_LENGTH = 16; // 128 bits

  /**
   * Generate a cryptographically secure random key
   */
  static generateKey(): Buffer {
    return randomBytes(this.KEY_LENGTH);
  }

  /**
   * Encrypt data with a specific key (for key manager integration)
   */
  static encryptWithKey(data: string | Buffer, key: Buffer): string {
    const iv = randomBytes(this.IV_LENGTH);
    const cipher = createCipheriv(this.ALGORITHM, key, iv);

    const dataBuffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;

    let encrypted = cipher.update(dataBuffer);
    encrypted = Buffer.concat([encrypted, cipher.final()]);

    const tag = cipher.getAuthTag();

    // Combine IV + tag + encrypted data
    const combined = Buffer.concat([iv, tag, encrypted]);

    return combined.toString('base64');
  }

  /**
   * Decrypt data with a specific key (for key manager integration)
   */
  static decryptWithKey(encryptedData: string, key: Buffer): string {
    const combined = Buffer.from(encryptedData, 'base64');

    // Extract IV, tag, and encrypted data
    const iv = combined.subarray(0, this.IV_LENGTH);
    const tag = combined.subarray(this.IV_LENGTH, this.IV_LENGTH + this.TAG_LENGTH);
    const encrypted = combined.subarray(this.IV_LENGTH + this.TAG_LENGTH);

    const decipher = createDecipheriv(this.ALGORITHM, key, iv);
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(encrypted);
    decrypted = Buffer.concat([decrypted, decipher.final()]);

    return decrypted.toString('utf8');
  }

  /**
   * Generate initialization vector
   */
  static generateIV(): Buffer {
    return randomBytes(this.IV_LENGTH);
  }

  /**
   * Generate salt for key derivation
   */
  static generateSalt(): Buffer {
    return randomBytes(this.SALT_LENGTH);
  }

  /**
   * Derive key from password using scrypt
   */
  static async deriveKey(password: string, salt: Buffer): Promise<Buffer> {
    return (await scryptAsync(password, salt, this.KEY_LENGTH)) as Buffer;
  }

  /**
   * Encrypt data using AES-256-GCM
   */
  static encrypt(data: string, key: Buffer): EncryptedData {
    const iv = this.generateIV();
    const salt = this.generateSalt();

    const cipher = createCipheriv(this.ALGORITHM, key, iv);

    let encrypted = cipher.update(data, 'utf8', 'base64');
    encrypted += cipher.final('base64');

    const tag = cipher.getAuthTag();

    return {
      data: encrypted,
      iv: iv.toString('base64'),
      salt: salt.toString('base64'),
      tag: tag.toString('base64'),
      algorithm: this.ALGORITHM,
      keyDerivation: 'scrypt'
    };
  }

  /**
   * Decrypt data using AES-256-GCM
   */
  static decrypt(encryptedData: EncryptedData, key: Buffer): string {
    const iv = Buffer.from(encryptedData.iv, 'base64');
    const tag = Buffer.from(encryptedData.tag, 'base64');

    const decipher = createDecipheriv(this.ALGORITHM, key, iv);
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(encryptedData.data, 'base64', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }

  /**
   * Encrypt data with password-based encryption
   */
  static async encryptWithPassword(data: string, password: string): Promise<EncryptedData> {
    const salt = this.generateSalt();
    const key = await this.deriveKey(password, salt);

    const result = this.encrypt(data, key);
    result.salt = salt.toString('base64');

    return result;
  }

  /**
   * Decrypt data with password-based encryption
   */
  static async decryptWithPassword(encryptedData: EncryptedData, password: string): Promise<string> {
    const salt = Buffer.from(encryptedData.salt, 'base64');
    const key = await this.deriveKey(password, salt);

    return this.decrypt(encryptedData, key);
  }

  /**
   * Generate Ed25519 key pair for asymmetric operations
   */
  static async generateKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
    const privateKeyBytes = ed25519.utils.randomPrivateKey();
    const publicKeyBytes = await ed25519.getPublicKey(privateKeyBytes);

    return {
      privateKey: Buffer.from(privateKeyBytes).toString('hex'),
      publicKey: Buffer.from(publicKeyBytes).toString('hex')
    };
  }

  /**
   * Sign data using Ed25519
   */
  static async sign(data: string, privateKeyHex: string): Promise<string> {
    const dataBytes = Buffer.from(data, 'utf8');
    const privateKeyBytes = Buffer.from(privateKeyHex, 'hex');

    const signature = await ed25519.sign(dataBytes, privateKeyBytes);
    return Buffer.from(signature).toString('hex');
  }

  /**
   * Verify signature using Ed25519
   */
  static async verify(data: string, signatureHex: string, publicKeyHex: string): Promise<boolean> {
    try {
      const dataBytes = Buffer.from(data, 'utf8');
      const signatureBytes = Buffer.from(signatureHex, 'hex');
      const publicKeyBytes = Buffer.from(publicKeyHex, 'hex');

      return await ed25519.verify(signatureBytes, dataBytes, publicKeyBytes);
    } catch {
      return false;
    }
  }

  /**
   * Generate secure message ID
   */
  static generateMessageId(): string {
    return randomBytes(16).toString('hex');
  }

  /**
   * Constant-time comparison for security-sensitive operations
   */
  static constantTimeEqual(a: Buffer, b: Buffer): boolean {
    if (a.length !== b.length) {
      return false;
    }
    return timingSafeEqual(a, b);
  }

  /**
   * Generate secure session key for real-time communication
   */
  static generateSessionKey(): {
    key: string;
    keyId: string;
    expiresAt: string;
    } {
    const key = this.generateKey();
    const keyId = randomBytes(8).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours

    return {
      key: key.toString('base64'),
      keyId,
      expiresAt
    };
  }

  /**
   * Encrypt data for storage (at rest)
   */
  static async encryptForStorage(
    data: string,
    masterKey: string
  ): Promise<EncryptedData> {
    const key = Buffer.from(masterKey, 'base64');
    return this.encrypt(data, key);
  }

  /**
   * Decrypt data from storage
   */
  static async decryptFromStorage(
    encryptedData: EncryptedData,
    masterKey: string
  ): Promise<string> {
    const key = Buffer.from(masterKey, 'base64');
    return this.decrypt(encryptedData, key);
  }

  /**
   * Hash data using SHA-256 for integrity verification
   */
  static hash(data: string): string {
    return createHash('sha256').update(data).digest('hex');
  }

  /**
   * Generate HMAC for message authentication
   */
  static generateHMAC(data: string, key: Buffer): string {
    return createHmac('sha256', key).update(data).digest('hex');
  }

  /**
   * Verify HMAC
   */
  static verifyHMAC(data: string, hmac: string, key: Buffer): boolean {
    const expectedHmac = this.generateHMAC(data, key);
    const expectedBuffer = Buffer.from(expectedHmac, 'hex');
    const actualBuffer = Buffer.from(hmac, 'hex');

    return this.constantTimeEqual(expectedBuffer, actualBuffer);
  }
}
