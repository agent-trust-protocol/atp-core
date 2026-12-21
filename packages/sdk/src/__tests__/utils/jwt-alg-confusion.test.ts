/**
 * DID-JWT verification accepts only EdDSA under the signer's Ed25519 key.
 * Before this, the hex public key was handed to jose as raw bytes, which jose
 * treats as an HMAC secret: anyone who knew the public key could sign an HS256
 * token with it and verifyDIDJWT returned valid.
 */
import { SignJWT } from 'jose';
import { JWTUtils } from '../../utils/jwt';
import { CryptoUtils } from '../../utils/crypto';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const did = 'did:atp:localhost:agent:e1_x:pq1_y';

async function keys() {
  const kp = await CryptoUtils.generateHybridKeyPair();
  return {
    publicKey: hex(kp.ed25519.publicKey),
    secretKey: hex(kp.ed25519.secretKey),
    hybridPublic: hex(Buffer.concat([kp.ed25519.publicKey, kp.mlDsa65.publicKey])),
    hybridSecret: hex(Buffer.concat([kp.ed25519.secretKey, kp.mlDsa65.secretKey])),
  };
}

describe('verifyDIDJWT', () => {
  test('rejects an HS256 token signed with the public key', async () => {
    const k = await keys();
    const forged = await new SignJWT({ sub: did, admin: true })
      .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1h')
      .sign(Buffer.from(k.publicKey, 'hex'));
    const result = await JWTUtils.verifyDIDJWT(forged, k.publicKey);
    expect(result.valid).toBe(false);
  });

  test('rejects an unsigned (alg none) token', async () => {
    const k = await keys();
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const unsigned = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub: did, exp: Math.floor(Date.now() / 1000) + 3600 })}.`;
    expect((await JWTUtils.verifyDIDJWT(unsigned, k.publicKey)).valid).toBe(false);
  });

  test('a token the SDK signs verifies, with a bare or a hybrid key', async () => {
    const k = await keys();
    for (const [secret, pub] of [[k.secretKey, k.publicKey], [k.hybridSecret, k.hybridPublic], [k.hybridSecret, k.publicKey]]) {
      const token = await JWTUtils.createDIDJWT({ purpose: 'test' }, secret, did);
      expect(JWTUtils.decodeJWT(token)!.header.alg).toBe('EdDSA');
      const result = await JWTUtils.verifyDIDJWT(token, pub);
      expect(result.valid).toBe(true);
      expect(result.payload!.sub).toBe(did);
    }
  });

  test('a token signed by another key does not verify', async () => {
    const signer = await keys();
    const other = await keys();
    const token = await JWTUtils.createDIDJWT({}, signer.secretKey, did);
    expect((await JWTUtils.verifyDIDJWT(token, other.publicKey)).valid).toBe(false);
  });

  test('a capability token round-trips and a forged one is refused', async () => {
    const k = await keys();
    const token = await JWTUtils.createDIDJWT({ tokenType: 'capability', capabilities: ['read'] }, k.secretKey, did);
    expect(await JWTUtils.verifyCapabilityToken(token, k.publicKey, 'read')).toMatchObject({ valid: true, capabilities: ['read'] });
    const forged = await new SignJWT({ sub: did, tokenType: 'capability', capabilities: ['admin'] })
      .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(Buffer.from(k.publicKey, 'hex'));
    expect((await JWTUtils.verifyCapabilityToken(forged, k.publicKey, 'admin')).valid).toBe(false);
  });

  test('malformed keys are refused, not guessed at', async () => {
    const k = await keys();
    const token = await JWTUtils.createDIDJWT({}, k.secretKey, did);
    expect((await JWTUtils.verifyDIDJWT(token, 'not hex')).valid).toBe(false);
    expect((await JWTUtils.verifyDIDJWT(token, k.publicKey.slice(0, 40))).valid).toBe(false);
    await expect(JWTUtils.createDIDJWT({}, k.secretKey.slice(0, 40), did)).rejects.toThrow(/32-byte Ed25519 key/);
  });
});
