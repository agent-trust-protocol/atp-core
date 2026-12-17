// ML-DSA-87 as a third audit signing key, and the key statement that ties it
// to an identity.
//
// A did:atp identifier names two keys: Ed25519 and ML-DSA-65. It has no place
// for a third, and changing the identifier is a standards matter outside this
// CLI. So an ML-DSA-87 key is attached to an identity by a key statement: a
// small object naming the DID, the algorithm, the public key and a creation
// time, signed with BOTH keys the DID names.
//
//   { type: 'atp-key-statement', v: 1, did, alg: 'ML-DSA-87',
//     publicKey: <base64url, 2592 bytes>, created: <ISO 8601>,
//     sig: <Ed25519 signature>, pqSig: <ML-DSA-65 signature> }
//
// Both signatures are over the text `atp-key-statement:v1:<sha256 hex of the
// canonical JSON of the first six fields>`. The prefix keeps a statement
// signature from ever being a record signature (those are over a bare hash)
// and the reverse. The statement does not repeat the two signing keys: it is
// always checked against the Ed25519 and ML-DSA-65 keys of a record whose
// keys have already been shown to be the ones the DID names.
//
// What this does and does not give: the link from the identity to the
// ML-DSA-87 key rests on an Ed25519 and an ML-DSA-65 signature. Whoever can
// forge both can make a statement for a key of their own. The chain is
// therefore no stronger than ML-DSA-65 unless the reader already knows the
// ML-DSA-87 key's fingerprint and checks it (`audit verify --expect-ml-dsa-87`).
//
// All cryptography here is atp-sdk's: SHA-256, Ed25519, ML-DSA-65, ML-DSA-87.
import { CryptoUtils } from 'atp-sdk';
import { canonical } from './canonical.mjs';

export const ML_DSA_87 = 'ML-DSA-87';
export const KEY_STATEMENT_TYPE = 'atp-key-statement';
export const KEY_STATEMENT_VERSION = 1;
const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
const ML_DSA_87_SIGNATURE_BYTES = 4627;
const STATEMENT_KEYS = ['alg', 'created', 'did', 'pqSig', 'publicKey', 'sig', 'type', 'v'];

const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64 = (text) => new Uint8Array(Buffer.from(text, 'base64url'));
const isB64 = (text) => typeof text === 'string' && /^[A-Za-z0-9_-]+$/.test(text);

/** A fingerprint is the SHA-256 of the public key, base64url: 43 characters. */
export const FINGERPRINT_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** SHA-256 of an ML-DSA-87 public key, base64url. This is what an administrator pins. */
export function mlDsa87Fingerprint(publicKeyB64) {
  return Buffer.from(CryptoUtils.hash(unb64(publicKeyB64)), 'hex').toString('base64url');
}

function signingInput(statement) {
  const { type, v, did, alg, publicKey, created } = statement;
  return `${KEY_STATEMENT_TYPE}:v${KEY_STATEMENT_VERSION}:${CryptoUtils.hash(canonical({ type, v, did, alg, publicKey, created }))}`;
}

/** What a record's `pq87Stmt` holds: SHA-256 (hex) of the whole statement, signatures included. */
export function keyStatementHash(statement) {
  return CryptoUtils.hash(canonical(statement));
}

/** Generate an ML-DSA-87 key pair (base64url). */
export function generateMlDsa87Key() {
  const pair = CryptoUtils.generateMlDsa87KeyPair();
  return { publicKey: b64(pair.publicKey), secretKey: b64(pair.secretKey) };
}

/** A key statement for `publicKey`, signed with the identity's Ed25519 and ML-DSA-65 secret keys. */
export async function createKeyStatement({ did, publicKey, ed25519SecretKey, mlDsa65SecretKey, created = new Date().toISOString() }) {
  const statement = { type: KEY_STATEMENT_TYPE, v: KEY_STATEMENT_VERSION, did, alg: ML_DSA_87, publicKey, created };
  const input = signingInput(statement);
  statement.sig = b64(await CryptoUtils.signEd25519(input, unb64(ed25519SecretKey)));
  statement.pqSig = b64(CryptoUtils.signMlDsa65(input, unb64(mlDsa65SecretKey)));
  return statement;
}

/**
 * Check a key statement against an identity's two keys. The caller must
 * already have shown that `signer` (Ed25519) and `pqSigner` (ML-DSA-65) are
 * the keys `did` names. Returns null when the statement is valid, otherwise
 * the reason it is not.
 */
export async function keyStatementProblem(statement, { did, signer, pqSigner }) {
  if (!statement || typeof statement !== 'object' || Array.isArray(statement)) return 'not an object';
  if (statement.type !== KEY_STATEMENT_TYPE || statement.v !== KEY_STATEMENT_VERSION) return 'not a version 1 key statement';
  if (statement.alg !== ML_DSA_87) return `names ${typeof statement.alg === 'string' ? statement.alg.slice(0, 32) : 'no algorithm'}, not ${ML_DSA_87}`;
  if (typeof statement.did !== 'string' || statement.did !== did) return 'made for another identity';
  if (!isB64(statement.publicKey) || unb64(statement.publicKey).length !== ML_DSA_87_PUBLIC_KEY_BYTES) return `publicKey is not an ${ML_DSA_87} public key`;
  if (typeof statement.created !== 'string' || Number.isNaN(Date.parse(statement.created))) return 'has no creation time';
  if (!isB64(statement.sig)) return 'not signed by the identity\'s Ed25519 key';
  if (!isB64(statement.pqSig)) return 'not signed by the identity\'s ML-DSA-65 key';
  if (Object.keys(statement).sort().join() !== STATEMENT_KEYS.join()) return 'has fields a key statement does not have';
  const input = signingInput(statement);
  let classical = false;
  try { classical = await CryptoUtils.verifyEd25519(input, unb64(statement.sig), unb64(signer)); } catch { /* not valid */ }
  if (classical !== true) return 'not signed by the identity\'s Ed25519 key';
  let postQuantum = false;
  try { postQuantum = CryptoUtils.verifyMlDsa65(input, unb64(statement.pqSig), unb64(pqSigner)); } catch { /* not valid */ }
  if (postQuantum !== true) return 'not signed by the identity\'s ML-DSA-65 key';
  return null;
}

/** Sign a UTF-8 string with an ML-DSA-87 secret key (base64url in, base64url out). */
export function signMlDsa87(text, secretKeyB64) {
  return b64(CryptoUtils.signMlDsa87(text, unb64(secretKeyB64)));
}

/**
 * True only for a valid ML-DSA-87 signature under an ML-DSA-87 public key.
 * Key and signature lengths are checked first, so ML-DSA-65 material is
 * refused before it reaches the verifier.
 */
export function verifyMlDsa87Signature(text, publicKeyB64, sigB64) {
  try {
    if (!isB64(publicKeyB64) || !isB64(sigB64)) return false;
    const publicKey = unb64(publicKeyB64);
    const signature = unb64(sigB64);
    if (publicKey.length !== ML_DSA_87_PUBLIC_KEY_BYTES || signature.length !== ML_DSA_87_SIGNATURE_BYTES) return false;
    return CryptoUtils.verifyMlDsa87(text, signature, publicKey) === true;
  } catch {
    return false;
  }
}
