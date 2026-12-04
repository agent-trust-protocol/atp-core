/**
 * Hybrid issuer signing through Google Cloud KMS.
 *
 * The Ed25519 key and the ML-DSA-65 key stay inside Cloud KMS. This process
 * only ever asks for a signature, and it asks as TWO different identities: one
 * service account that may use the Ed25519 key and another that may use the
 * ML-DSA-65 key. A leaked credential, or a role granted by mistake, for one of
 * them cannot produce a hybrid credential.
 *
 * What that split does NOT cover: this process can request both signatures, so
 * an attacker who controls this process can obtain both for a message of their
 * choosing. The keys still cannot be copied out. Guarding against a hijacked
 * issuer needs two separate signing services, which is outside this module.
 *
 * Cloud KMS facts this relies on (Google Cloud documentation, checked 2026-12-03):
 *   - Ed25519:   algorithm EC_SIGN_ED25519, PureEdDSA over the raw `data` field,
 *                public key returned as SPKI PEM.
 *   - ML-DSA-65: algorithm PQ_SIGN_ML_DSA_65 (general availability 2026-07-16),
 *                pure and hedged over the raw `data` field, public key returned
 *                only when `publicKeyFormat=NIST_PQC` is requested (raw 1952 bytes).
 *   - Both are SOFTWARE protection level only.
 *   - Not stated in Google's documentation, so checked here at run time: Cloud
 *     KMS signs ML-DSA with an EMPTY context, which is what RFC 9964 and this
 *     profile require. Every signature is verified locally against the public
 *     key before it is used; a context mismatch fails that check loudly.
 *
 * Uses the REST API directly, the same approach as ATP Studio's KMS signer, so
 * there is no SDK dependency and no service-account key file: identity comes
 * from the runtime's metadata server.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { buildAtpV2Did } from '@atp/shared';
import { hybridIssuerVerificationMethods, type HybridIssuerSigner } from './hybrid-credential.js';

const KMS_API = 'https://cloudkms.googleapis.com';
const IAM_CREDENTIALS_API = 'https://iamcredentials.googleapis.com';
const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const KMS_SCOPE = 'https://www.googleapis.com/auth/cloudkms';
const DEFAULT_TIMEOUT_MS = 10_000;
/** Cloud KMS documents no limit for `data`; Google's own integration code treats 64 KiB as the ceiling. */
const MAX_SIGN_DATA_BYTES = 64 * 1024;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const VERSION_NAME = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/locations\/([a-z0-9-]+)\/keyRings\/([A-Za-z0-9_-]{1,63})\/cryptoKeys\/([A-Za-z0-9_-]{1,63})\/cryptoKeyVersions\/([1-9][0-9]*)$/;
const SERVICE_ACCOUNT = /^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type AccessTokenSource = () => Promise<string>;

export class GcpKmsError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'GcpKmsError';
  }
}

/** CRC32C (Castagnoli), as the unsigned value Cloud KMS uses for integrity checks. */
export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32C_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    for (let bit = 0; bit < 8; bit++) v = (v >>> 1) ^ (v & 1 ? 0x82f63b78 : 0);
    table[i] = v >>> 0;
  }
  return table;
})();

function cached(fetchToken: () => Promise<{ token: string; expiresAtMs: number }>): AccessTokenSource {
  let current: { token: string; expiresAtMs: number } | undefined;
  return async () => {
    if (current && current.expiresAtMs - 60_000 > Date.now()) return current.token;
    current = await fetchToken();
    return current.token;
  };
}

/** The runtime's own identity, from the metadata server (Cloud Run, GKE, Compute Engine). */
export function metadataTokenSource(fetchImpl: FetchLike = fetch, timeoutMs = DEFAULT_TIMEOUT_MS): AccessTokenSource {
  return cached(async () => {
    const response = await fetchImpl(METADATA_TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new GcpKmsError(`metadata token request failed with HTTP ${response.status}`, response.status);
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || body.access_token === '') throw new GcpKmsError('metadata token response contained no access token');
    const lifetime = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 300;
    return { token: body.access_token, expiresAtMs: Date.now() + lifetime * 1000 };
  });
}

/**
 * A short-lived token for `serviceAccount`, obtained by impersonation through
 * the IAM Credentials API. The runtime identity needs
 * roles/iam.serviceAccountTokenCreator on that one service account, and the
 * token is scoped to Cloud KMS only.
 */
export function impersonatedTokenSource(
  runtime: AccessTokenSource,
  serviceAccount: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
): AccessTokenSource {
  if (!SERVICE_ACCOUNT.test(serviceAccount)) throw new GcpKmsError('service account must be an email ending in gserviceaccount.com');
  return cached(async () => {
    const response = await fetchImpl(`${IAM_CREDENTIALS_API}/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await runtime()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: [KMS_SCOPE], lifetime: '3600s' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new GcpKmsError(`impersonating ${serviceAccount} failed with HTTP ${response.status}`, response.status);
    const body = (await response.json()) as { accessToken?: unknown; expireTime?: unknown };
    if (typeof body.accessToken !== 'string' || body.accessToken === '') throw new GcpKmsError('impersonation response contained no access token');
    const expires = typeof body.expireTime === 'string' ? Date.parse(body.expireTime) : NaN;
    return { token: body.accessToken, expiresAtMs: Number.isFinite(expires) ? expires : Date.now() + 300_000 };
  });
}

interface KmsCall {
  versionName: string;
  token: AccessTokenSource;
  fetchImpl: FetchLike;
  timeoutMs: number;
}

async function kmsJson<T>(call: KmsCall, method: 'GET' | 'POST', suffix: string, body?: unknown): Promise<T> {
  const response = await call.fetchImpl(`${KMS_API}/v1/${call.versionName}${suffix}`, {
    method,
    headers: { Authorization: `Bearer ${await call.token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(call.timeoutMs),
  });
  if (!response.ok) {
    // The response body can name resources; keep it short and out of client-facing errors.
    throw new GcpKmsError(`Cloud KMS ${method} ${suffix || '(version)'} failed with HTTP ${response.status}`, response.status);
  }
  return (await response.json()) as T;
}

function checkCrc(what: string, bytes: Uint8Array, expected: unknown): void {
  if ((typeof expected !== 'string' && typeof expected !== 'number') || String(crc32c(bytes)) !== String(expected)) {
    throw new GcpKmsError(`Cloud KMS ${what} integrity checksum did not verify`);
  }
}

async function kmsEd25519PublicKey(call: KmsCall): Promise<Uint8Array> {
  const pk = await kmsJson<{ name?: string; algorithm?: string; pem?: string; pemCrc32c?: unknown }>(call, 'GET', '/publicKey');
  if (pk.name !== call.versionName) throw new GcpKmsError('Cloud KMS returned a public key for a different key version');
  if (pk.algorithm !== 'EC_SIGN_ED25519') throw new GcpKmsError(`Ed25519 key version has algorithm ${String(pk.algorithm)}, expected EC_SIGN_ED25519`);
  if (typeof pk.pem !== 'string') throw new GcpKmsError('Cloud KMS returned no PEM public key');
  checkCrc('public key', Buffer.from(pk.pem, 'utf8'), pk.pemCrc32c);
  const der = Buffer.from(pk.pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''), 'base64');
  if (der.length !== ED25519_SPKI_PREFIX.length + 32 || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new GcpKmsError('Cloud KMS public key is not an Ed25519 SubjectPublicKeyInfo');
  }
  return new Uint8Array(der.subarray(ED25519_SPKI_PREFIX.length));
}

async function kmsMlDsa65PublicKey(call: KmsCall): Promise<Uint8Array> {
  const pk = await kmsJson<{ name?: string; algorithm?: string; publicKeyFormat?: string; publicKey?: { data?: string; crc32cChecksum?: unknown } }>(
    call, 'GET', '/publicKey?publicKeyFormat=NIST_PQC');
  if (pk.name !== call.versionName) throw new GcpKmsError('Cloud KMS returned a public key for a different key version');
  // The pure variant only: the external-mu variant signs a digest and must not be used here.
  if (pk.algorithm !== 'PQ_SIGN_ML_DSA_65') throw new GcpKmsError(`ML-DSA key version has algorithm ${String(pk.algorithm)}, expected PQ_SIGN_ML_DSA_65`);
  if (pk.publicKeyFormat !== 'NIST_PQC' || typeof pk.publicKey?.data !== 'string') throw new GcpKmsError('Cloud KMS returned no NIST_PQC public key');
  const raw = new Uint8Array(Buffer.from(pk.publicKey.data, 'base64'));
  checkCrc('public key', raw, pk.publicKey.crc32cChecksum);
  if (raw.length !== 1952) throw new GcpKmsError(`ML-DSA-65 public key has ${raw.length} bytes, expected 1952`);
  return raw;
}

async function kmsSign(call: KmsCall, message: Uint8Array, expectedLength: number): Promise<Uint8Array> {
  if (message.length > MAX_SIGN_DATA_BYTES) throw new GcpKmsError(`message of ${message.length} bytes exceeds the ${MAX_SIGN_DATA_BYTES}-byte Cloud KMS signing limit`);
  const response = await kmsJson<{ name?: string; signature?: string; signatureCrc32c?: unknown; verifiedDataCrc32c?: boolean }>(
    call, 'POST', ':asymmetricSign', { data: Buffer.from(message).toString('base64'), dataCrc32c: String(crc32c(message)) });
  if (response.name !== call.versionName) throw new GcpKmsError('Cloud KMS signed with a different key version than requested');
  if (response.verifiedDataCrc32c !== true) throw new GcpKmsError('Cloud KMS did not confirm the integrity of the data it signed');
  if (typeof response.signature !== 'string') throw new GcpKmsError('Cloud KMS returned no signature');
  const signature = new Uint8Array(Buffer.from(response.signature, 'base64'));
  checkCrc('signature', signature, response.signatureCrc32c);
  if (signature.length !== expectedLength) throw new GcpKmsError(`Cloud KMS signature has ${signature.length} bytes, expected ${expectedLength}`);
  return signature;
}

export interface GcpKmsHybridSignerOptions {
  /** Issuer DID host and path segments; the two fingerprints are appended from the KMS public keys. */
  domain: string;
  path: string[];
  ed25519: { keyVersion: string; serviceAccount: string };
  mlDsa65: { keyVersion: string; serviceAccount: string };
  /** The runtime identity used to impersonate the two signer service accounts. Defaults to the metadata server. */
  runtimeToken?: AccessTokenSource;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export interface GcpKmsHybridSigner {
  signer: HybridIssuerSigner;
  ed25519PublicKey: Uint8Array;
  mlDsa65PublicKey: Uint8Array;
}

/**
 * Enforce the split before any key is touched: the two key versions must be in
 * different key rings (different projects is better, and also passes), and the
 * two signing identities must be different service accounts.
 */
export function assertKmsKeysAreSplit(options: Pick<GcpKmsHybridSignerOptions, 'ed25519' | 'mlDsa65'>): void {
  const ed = VERSION_NAME.exec(options.ed25519.keyVersion);
  const pq = VERSION_NAME.exec(options.mlDsa65.keyVersion);
  if (!ed) throw new GcpKmsError('Ed25519 key version must be a full resource name: projects/…/locations/…/keyRings/…/cryptoKeys/…/cryptoKeyVersions/N');
  if (!pq) throw new GcpKmsError('ML-DSA-65 key version must be a full resource name: projects/…/locations/…/keyRings/…/cryptoKeys/…/cryptoKeyVersions/N');
  const ring = (m: RegExpExecArray) => `${m[1]}/${m[2]}/${m[3]}`;
  if (ring(ed) === ring(pq)) throw new GcpKmsError('the Ed25519 and ML-DSA-65 keys must be in different key rings (or different projects)');
  for (const sa of [options.ed25519.serviceAccount, options.mlDsa65.serviceAccount]) {
    if (!SERVICE_ACCOUNT.test(sa)) throw new GcpKmsError('each signing service account must be an email ending in gserviceaccount.com');
  }
  if (options.ed25519.serviceAccount === options.mlDsa65.serviceAccount) {
    throw new GcpKmsError('the Ed25519 and ML-DSA-65 keys must be used through two different service accounts');
  }
}

/**
 * Build the issuer's signer from two Cloud KMS key versions. Reads both public
 * keys, derives the issuer DID from them, and returns a signer whose every
 * signature is verified locally before it is handed back.
 */
export async function createGcpKmsHybridSigner(options: GcpKmsHybridSignerOptions): Promise<GcpKmsHybridSigner> {
  assertKmsKeysAreSplit(options);
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runtime = options.runtimeToken ?? metadataTokenSource(fetchImpl, timeoutMs);
  const edCall: KmsCall = { versionName: options.ed25519.keyVersion, token: impersonatedTokenSource(runtime, options.ed25519.serviceAccount, fetchImpl, timeoutMs), fetchImpl, timeoutMs };
  const pqCall: KmsCall = { versionName: options.mlDsa65.keyVersion, token: impersonatedTokenSource(runtime, options.mlDsa65.serviceAccount, fetchImpl, timeoutMs), fetchImpl, timeoutMs };

  const [ed25519PublicKey, mlDsa65PublicKey] = await Promise.all([kmsEd25519PublicKey(edCall), kmsMlDsa65PublicKey(pqCall)]);
  const did = buildAtpV2Did(options.domain, options.path, ed25519PublicKey, mlDsa65PublicKey);
  const methods = hybridIssuerVerificationMethods(did, ed25519PublicKey, mlDsa65PublicKey);

  const signer: HybridIssuerSigner = {
    did,
    ed25519VerificationMethod: methods.ed25519VerificationMethod,
    mlDsa65VerificationMethod: methods.mlDsa65VerificationMethod,
    async signEd25519(message) {
      const signature = await kmsSign(edCall, message, 64);
      if (!(await ed25519.verifyAsync(signature, message, ed25519PublicKey))) {
        throw new GcpKmsError('Cloud KMS Ed25519 signature did not verify against the key version\'s public key');
      }
      return signature;
    },
    async signMlDsa65(message) {
      const signature = await kmsSign(pqCall, message, 3309);
      // Verified with an EMPTY context. If Cloud KMS ever signed with another context this fails here,
      // before a credential no relying party could verify is issued.
      if (!ml_dsa65.verify(signature, message, mlDsa65PublicKey)) {
        throw new GcpKmsError('Cloud KMS ML-DSA-65 signature did not verify against the key version\'s public key with an empty context');
      }
      return signature;
    },
  };
  return { signer, ed25519PublicKey, mlDsa65PublicKey };
}
