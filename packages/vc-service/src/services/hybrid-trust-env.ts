/**
 * Environment contract for the hybrid trust endpoints.
 *
 * All-or-nothing: with none of the variables set the endpoints are not
 * mounted; with some but not all set, startup fails. A half-configured issuer
 * must never come up looking healthy.
 *
 * Issuer keys come from one of two sources, chosen by ATP_TRUST_ISSUER_KEY_SOURCE:
 *
 *   gcp-kms  The Ed25519 and ML-DSA-65 keys stay in Google Cloud KMS, in
 *            different key rings (or projects), each used through its own
 *            service account. This is the production source.
 *   env      Both secrets are read from environment variables. For sandboxes
 *            and throwaway staging issuers. With NODE_ENV=production this is
 *            refused unless ATP_TRUST_ALLOW_ENV_ISSUER_KEYS=true, and then a
 *            warning is printed at every start.
 *
 * With NODE_ENV=production the public base URL and the TRQP endpoint must both
 * be https. There is no opt-out: the status list URL is written into every
 * credential, and the TRQP answer is protected only by its transport.
 *
 * ATP_TRUST_EXPERIMENTAL_PQ_ALGS (EXPERIMENTAL, PRE-STANDARD, verification only):
 * comma-separated ML-DSA parameter sets accepted on presented credentials,
 * their status lists and fetched issuer DID Documents. Unset means ML-DSA-65
 * only, the draft as written. 'ML-DSA-65,ML-DSA-87' also accepts ML-DSA-87
 * issuers for CNSA 2.0 evaluation; a warning is printed at every start. This
 * issuer itself keeps signing with ML-DSA-65.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { buildAtpV2Did } from '@atp/shared';
import { z } from 'zod';
import {
  ATP_CONTEXT_TERM,
  hybridIssuerVerificationMethods,
  isHybridPqAlgorithm,
  localHybridSigner,
  signHybridDidDocument,
  type HybridIssuerSigner,
  type HybridPqAlgorithm,
} from './hybrid-credential.js';
import { createGcpKmsHybridSigner, type AccessTokenSource, type FetchLike } from './gcp-kms-signer.js';
import { createDidAtpResolver, createStatusListFetcher, type DidAtpResolverOptions } from './did-atp-resolver.js';
import { createTrqpIssuerAuthorizer } from './trqp-authorizer.js';
import { MIN_STATUS_LIST_TTL_SECONDS, MAX_STATUS_LIST_TTL_SECONDS } from './trust-credential.js';

const hex32 = z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 32 bytes of hex');
const flag = z.enum(['true', 'false']).optional();
const EnvSchema = z.object({
  ATP_VC_SERVICE_JWT_SECRET: z.string().min(32),
  ATP_TRUST_PUBLIC_BASE_URL: z.string().url(),
  ATP_TRUST_ISSUER_DOMAIN: z.string().min(1),
  ATP_TRUST_ISSUER_PATH: z.string().min(1).default('trust'),
  ATP_TRUST_ISSUER_KEY_SOURCE: z.enum(['gcp-kms', 'env']).optional(),
  ATP_TRUST_ISSUER_ED25519_SECRET_HEX: hex32.optional(),
  ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: hex32.optional(),
  ATP_TRUST_ALLOW_ENV_ISSUER_KEYS: flag,
  ATP_TRUST_KMS_ED25519_KEY_VERSION: z.string().min(1).optional(),
  ATP_TRUST_KMS_ED25519_SERVICE_ACCOUNT: z.string().min(1).optional(),
  ATP_TRUST_KMS_MLDSA65_KEY_VERSION: z.string().min(1).optional(),
  ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT: z.string().min(1).optional(),
  ATP_TRUST_RESOLVE_EXTERNAL_ISSUERS: flag,
  TRQP_ENDPOINT_URL: z.string().url(),
  TRQP_AUTHORITY_ID: z.string().min(1),
  TRQP_BEARER_TOKEN: z.string().min(1).optional(),
  TRQP_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).optional(),
  ATP_TRUST_REQUIRE_STATUS_LIST_EXPIRY: flag,
  ATP_TRUST_MAX_STATUS_LIST_AGE_SECONDS: z.coerce.number().int().positive().optional(),
  ATP_TRUST_STATUS_LIST_TTL_SECONDS: z.coerce.number().int().min(MIN_STATUS_LIST_TTL_SECONDS).max(MAX_STATUS_LIST_TTL_SECONDS).optional(),
  ATP_TRUST_EXPERIMENTAL_PQ_ALGS: z
    .string()
    .refine((v) => {
      const parts = v.split(',').map((p) => p.trim());
      return parts.length > 0 && parts.every(isHybridPqAlgorithm);
    }, 'must be a comma-separated list of ML-DSA-65 and/or ML-DSA-87')
    .optional(),
});
const KEYS = Object.keys(EnvSchema.shape);
// Shared with other services, or verification tuning; their presence alone does not mean
// "configure trust issuance".
const SHARED_KEYS = new Set(['TRQP_ENDPOINT_URL', 'TRQP_AUTHORITY_ID', 'TRQP_BEARER_TOKEN', 'TRQP_TIMEOUT_MS', 'ATP_TRUST_EXPERIMENTAL_PQ_ALGS']);
const ENV_KEY_VARS = ['ATP_TRUST_ISSUER_ED25519_SECRET_HEX', 'ATP_TRUST_ISSUER_MLDSA65_SEED_HEX'] as const;
const KMS_VARS = ['ATP_TRUST_KMS_ED25519_KEY_VERSION', 'ATP_TRUST_KMS_ED25519_SERVICE_ACCOUNT', 'ATP_TRUST_KMS_MLDSA65_KEY_VERSION', 'ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT'] as const;

export interface HybridTrustEnv {
  jwtSecret: string;
  publicBaseUrl: string;
  issuer: HybridIssuerSigner;
  issuerKeySource: 'gcp-kms' | 'env';
  /** Hybrid-signed did:atp DID Document for the issuer. */
  issuerDidDocument: Record<string, unknown>;
  isAuthorizedIssuer: ReturnType<typeof createTrqpIssuerAuthorizer>;
  /** Present unless ATP_TRUST_RESOLVE_EXTERNAL_ISSUERS=false. */
  resolveExternalDid?: (did: string) => Promise<Record<string, unknown> | undefined>;
  fetchExternalStatusList?: (url: string) => Promise<string | undefined>;
  requireStatusListExpiry: boolean;
  maxStatusListAgeSeconds: number | undefined;
  /** Lifetime of the status lists this issuer signs. Undefined: DEFAULT_STATUS_LIST_TTL_SECONDS (10 minutes). */
  statusListTtlSeconds?: number;
  /** Present only when ATP_TRUST_EXPERIMENTAL_PQ_ALGS is set. EXPERIMENTAL, PRE-STANDARD. */
  experimentalPqAlgorithms?: readonly HybridPqAlgorithm[];
}

export interface HybridTrustEnvDeps {
  /** HTTP used for Cloud KMS and the metadata server. */
  kmsFetch?: FetchLike;
  kmsRuntimeToken?: AccessTokenSource;
  /** HTTP and DNS used to resolve other issuers. */
  resolver?: Pick<DidAtpResolverOptions, 'fetch' | 'lookup'>;
  warn?: (message: string) => void;
  log?: (line: string) => void;
}

function isHttps(value: string): boolean {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}

/** Returns null when the feature is not configured at all. Throws when it is partly or wrongly configured. */
export async function loadHybridTrustEnv(source: Record<string, string | undefined>, deps: HybridTrustEnvDeps = {}): Promise<HybridTrustEnv | null> {
  const present = KEYS.filter((k) => !SHARED_KEYS.has(k) && source[k] !== undefined && source[k] !== '');
  if (present.length === 0) return null;
  const cleaned = Object.fromEntries(KEYS.map((k) => [k, source[k] === '' ? undefined : source[k]]));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid hybrid trust configuration:\n${issues}`);
  }
  const env = parsed.data;
  const production = source.NODE_ENV === 'production';
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const problems: string[] = [];

  const hasEnvKeys = ENV_KEY_VARS.some((k) => env[k] !== undefined);
  const hasKmsVars = KMS_VARS.some((k) => env[k] !== undefined);
  if (hasEnvKeys && hasKmsVars) problems.push('set issuer keys from one source only: either the two ATP_TRUST_ISSUER_*_HEX variables or the four ATP_TRUST_KMS_* variables');
  const keySource = env.ATP_TRUST_ISSUER_KEY_SOURCE ?? (hasKmsVars ? 'gcp-kms' : 'env');
  if (keySource === 'env') {
    for (const k of ENV_KEY_VARS) if (env[k] === undefined) problems.push(`${k}: required when the issuer key source is "env"`);
    if (hasKmsVars) problems.push('ATP_TRUST_KMS_* variables are set but the issuer key source is "env"');
    if (production && env.ATP_TRUST_ALLOW_ENV_ISSUER_KEYS !== 'true') {
      problems.push('issuer keys in environment variables are refused when NODE_ENV=production. Use ATP_TRUST_ISSUER_KEY_SOURCE=gcp-kms, or set ATP_TRUST_ALLOW_ENV_ISSUER_KEYS=true for a throwaway issuer');
    }
  } else {
    for (const k of KMS_VARS) if (env[k] === undefined) problems.push(`${k}: required when the issuer key source is "gcp-kms"`);
    if (hasEnvKeys) problems.push('ATP_TRUST_ISSUER_*_HEX variables are set but the issuer key source is "gcp-kms"');
  }
  if (production && !isHttps(env.ATP_TRUST_PUBLIC_BASE_URL)) problems.push('ATP_TRUST_PUBLIC_BASE_URL: must be an https URL when NODE_ENV=production');
  if (production && !isHttps(env.TRQP_ENDPOINT_URL)) problems.push('TRQP_ENDPOINT_URL: must be an https URL when NODE_ENV=production');
  if (problems.length > 0) throw new Error(`Invalid hybrid trust configuration:\n${problems.map((p) => `  ${p}`).join('\n')}`);

  const path = env.ATP_TRUST_ISSUER_PATH.split(',').map((s) => s.trim());
  let issuer: HybridIssuerSigner;
  let ed25519PublicKey: Uint8Array;
  let mlDsa65PublicKey: Uint8Array;
  if (keySource === 'gcp-kms') {
    const kms = await createGcpKmsHybridSigner({
      domain: env.ATP_TRUST_ISSUER_DOMAIN,
      path,
      ed25519: { keyVersion: env.ATP_TRUST_KMS_ED25519_KEY_VERSION as string, serviceAccount: env.ATP_TRUST_KMS_ED25519_SERVICE_ACCOUNT as string },
      mlDsa65: { keyVersion: env.ATP_TRUST_KMS_MLDSA65_KEY_VERSION as string, serviceAccount: env.ATP_TRUST_KMS_MLDSA65_SERVICE_ACCOUNT as string },
      fetch: deps.kmsFetch,
      runtimeToken: deps.kmsRuntimeToken,
    });
    ({ signer: issuer, ed25519PublicKey, mlDsa65PublicKey } = kms);
  } else {
    if (production) {
      warn('SECURITY WARNING: hybrid trust issuer keys are being read from environment variables with NODE_ENV=production (ATP_TRUST_ALLOW_ENV_ISSUER_KEYS=true). Use this for a throwaway issuer only; a real issuer must use ATP_TRUST_ISSUER_KEY_SOURCE=gcp-kms.');
    }
    const ed25519SecretKey = new Uint8Array(Buffer.from(env.ATP_TRUST_ISSUER_ED25519_SECRET_HEX as string, 'hex'));
    ed25519PublicKey = await ed25519.getPublicKeyAsync(ed25519SecretKey);
    const pq = ml_dsa65.keygen(new Uint8Array(Buffer.from(env.ATP_TRUST_ISSUER_MLDSA65_SEED_HEX as string, 'hex')));
    mlDsa65PublicKey = pq.publicKey;
    const did = buildAtpV2Did(env.ATP_TRUST_ISSUER_DOMAIN, path, ed25519PublicKey, mlDsa65PublicKey);
    const m = hybridIssuerVerificationMethods(did, ed25519PublicKey, mlDsa65PublicKey);
    issuer = localHybridSigner({ did, ed25519SecretKey, mlDsa65SecretKey: pq.secretKey, ed25519VerificationMethod: m.ed25519VerificationMethod, mlDsa65VerificationMethod: m.mlDsa65VerificationMethod });
  }

  const methods = hybridIssuerVerificationMethods(issuer.did, ed25519PublicKey, mlDsa65PublicKey);
  // Signed once at startup. With Cloud KMS this is also the proof that both keys can sign.
  const issuerDidDocument = await signHybridDidDocument({
    '@context': ['https://www.w3.org/ns/did/v1', ATP_CONTEXT_TERM],
    id: issuer.did,
    verificationMethod: methods.verificationMethod,
    authentication: methods.assertionMethod,
    assertionMethod: methods.assertionMethod,
  }, issuer);

  const experimentalPqAlgorithms = env.ATP_TRUST_EXPERIMENTAL_PQ_ALGS
    ? ([...new Set(env.ATP_TRUST_EXPERIMENTAL_PQ_ALGS.split(',').map((p) => p.trim()))] as HybridPqAlgorithm[])
    : undefined;
  if (experimentalPqAlgorithms?.includes('ML-DSA-87')) {
    warn(`EXPERIMENTAL: ATP_TRUST_EXPERIMENTAL_PQ_ALGS=${experimentalPqAlgorithms.join(',')}. ML-DSA-87 hybrid credentials are pre-standard (the did:atp draft defines pq1_ over ML-DSA-65 only; w3c-cg/atp #12). Not a conformance claim.`);
  }
  const resolveExternal = env.ATP_TRUST_RESOLVE_EXTERNAL_ISSUERS !== 'false';
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const onFailure = (type: string) => (target: string, reason: string) => log(JSON.stringify({ type, target, reason, at: new Date().toISOString() }));
  return {
    jwtSecret: env.ATP_VC_SERVICE_JWT_SECRET,
    publicBaseUrl: env.ATP_TRUST_PUBLIC_BASE_URL,
    issuer,
    issuerKeySource: keySource,
    issuerDidDocument,
    isAuthorizedIssuer: createTrqpIssuerAuthorizer({
      endpoint: env.TRQP_ENDPOINT_URL,
      authorityId: env.TRQP_AUTHORITY_ID,
      timeoutMs: env.TRQP_TIMEOUT_MS,
      headers: env.TRQP_BEARER_TOKEN ? { Authorization: `Bearer ${env.TRQP_BEARER_TOKEN}` } : undefined,
    }),
    ...(resolveExternal
      ? {
          resolveExternalDid: createDidAtpResolver({ ...deps.resolver, onFailure: onFailure('trust.did_resolution_failed'), ...(experimentalPqAlgorithms ? { experimentalPqAlgorithms } : {}) }),
          fetchExternalStatusList: createStatusListFetcher({ ...deps.resolver, onFailure: onFailure('trust.status_list_fetch_failed') }),
        }
      : {}),
    requireStatusListExpiry: env.ATP_TRUST_REQUIRE_STATUS_LIST_EXPIRY === 'true',
    maxStatusListAgeSeconds: env.ATP_TRUST_MAX_STATUS_LIST_AGE_SECONDS,
    ...(env.ATP_TRUST_STATUS_LIST_TTL_SECONDS !== undefined ? { statusListTtlSeconds: env.ATP_TRUST_STATUS_LIST_TTL_SECONDS } : {}),
    ...(experimentalPqAlgorithms ? { experimentalPqAlgorithms } : {}),
  };
}
