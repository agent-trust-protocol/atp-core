/**
 * ML-DSA-87 (FIPS 204, category 5) as a selectable parameter set.
 *
 * Additive: signing, verification and key generation only. The did:atp v2
 * identifier and the hybrid key pair stay ML-DSA-65.
 */
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import {
  CryptoUtils,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES
} from '../../utils/crypto';

describe('ML-DSA-87', () => {
  const pair = CryptoUtils.generateMlDsa87KeyPair();
  const message = 'an audit record hash';

  it('generates a key pair with the FIPS 204 ML-DSA-87 public key size', () => {
    expect(ML_DSA_87_PUBLIC_KEY_BYTES).toBe(2592);
    expect(pair.publicKey.length).toBe(2592);
    expect(CryptoUtils.generateMlDsa87KeyPair().publicKey).not.toEqual(pair.publicKey);
  });

  it('signs with a 4627-byte signature that verifies', () => {
    const signature = CryptoUtils.signMlDsa87(message, pair.secretKey);
    expect(ML_DSA_87_SIGNATURE_BYTES).toBe(4627);
    expect(signature.length).toBe(4627);
    expect(CryptoUtils.verifyMlDsa87(message, signature, pair.publicKey)).toBe(true);
    expect(CryptoUtils.verifyMlDsa87(new TextEncoder().encode(message), signature, pair.publicKey)).toBe(true);
  });

  it('interoperates with the reference implementation in both directions, empty context', () => {
    const ours = CryptoUtils.signMlDsa87(message, pair.secretKey);
    expect(ml_dsa87.verify(ours, new TextEncoder().encode(message), pair.publicKey)).toBe(true);
    const theirs = ml_dsa87.sign(new TextEncoder().encode(message), pair.secretKey);
    expect(CryptoUtils.verifyMlDsa87(message, theirs, pair.publicKey)).toBe(true);
    const withContext = ml_dsa87.sign(new TextEncoder().encode(message), pair.secretKey, { context: new TextEncoder().encode('ctx') });
    expect(CryptoUtils.verifyMlDsa87(message, withContext, pair.publicKey)).toBe(false);
  });

  it('rejects an altered message, an altered signature and another key', () => {
    const signature = CryptoUtils.signMlDsa87(message, pair.secretKey);
    expect(CryptoUtils.verifyMlDsa87(`${message}.`, signature, pair.publicKey)).toBe(false);
    const altered = Uint8Array.from(signature);
    altered[10] ^= 1;
    expect(CryptoUtils.verifyMlDsa87(message, altered, pair.publicKey)).toBe(false);
    expect(CryptoUtils.verifyMlDsa87(message, signature, CryptoUtils.generateMlDsa87KeyPair().publicKey)).toBe(false);
  });

  it('never accepts ML-DSA-65 material as ML-DSA-87, or the reverse', async () => {
    const hybrid = await CryptoUtils.generateHybridKeyPair();
    const sig65 = CryptoUtils.signMlDsa65(message, hybrid.mlDsa65.secretKey);
    const sig87 = CryptoUtils.signMlDsa87(message, pair.secretKey);
    expect(sig65.length).toBe(ML_DSA_65_SIGNATURE_BYTES);
    expect(CryptoUtils.verifyMlDsa87(message, sig65, pair.publicKey)).toBe(false);
    expect(CryptoUtils.verifyMlDsa87(message, sig87, hybrid.mlDsa65.publicKey)).toBe(false);
    expect(CryptoUtils.verifyMlDsa87(message, sig65, hybrid.mlDsa65.publicKey)).toBe(false);
    expect(CryptoUtils.verifyMlDsa65(message, sig87, pair.publicKey)).toBe(false);
    expect(() => CryptoUtils.signMlDsa87(message, hybrid.mlDsa65.secretKey)).toThrow(/ML-DSA-87/);
  });
});
