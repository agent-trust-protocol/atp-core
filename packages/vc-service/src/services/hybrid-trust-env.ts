/**
 * Environment contract for the hybrid trust endpoints.
 *
 * All-or-nothing: with none of the variables set the endpoints are not
 * mounted; with some but not all set, startup fails. A half-configured issuer
 * must never come up looking healthy.
 *
 * The two issuer secrets are read from the environment here, which is
 * acceptable for a sandbox or staging issuer. A production issuer should hold
 * the Ed25519 and ML-DSA-65 keys in two separate key-management systems and
 * supply a signer instead; that is not implemented in this module.
 */
import * as ed25519 from '@noble/ed25519';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { buildAtpV2Did } from '@atp/shared';
import { z } from 'zod';
import { hybridIssuerVerificationMethods, type HybridIssuerKeys } from './hybrid-credential.js';
import { createTrqpIssuerAuthorizer } from './trqp-authorizer.js';

const hex32 = z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 32 bytes of hex');
const EnvSchema = z.object({
  ATP_VC_SERVICE_JWT_SECRET: z.string().min(32),
  ATP_TRUST_PUBLIC_BASE_URL: z.string().url(),
  ATP_TRUST_ISSUER_DOMAIN: z.string().min(1),
  ATP_TRUST_ISSUER_PATH: z.string().min(1).default('trust'),
  ATP_TRUST_ISSUER_ED25519_SECRET_HEX: hex32,
  ATP_TRUST_ISSUER_MLDSA65_SEED_HEX: hex32,
  TRQP_ENDPOINT_URL: z.string().url(),
  TRQP_AUTHORITY_ID: z.string().min(1),
  TRQP_BEARER_TOKEN: z.string().min(1).optional(),
  TRQP_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).optional(),
  ATP_TRUST_REQUIRE_STATUS_LIST_EXPIRY: z.enum(['true', 'false']).optional(),
  ATP_TRUST_MAX_STATUS_LIST_AGE_SECONDS: z.coerce.number().int().positive().optional(),
});
const KEYS = Object.keys(EnvSchema.shape);
// Shared with other services; their presence alone does not mean "configure trust issuance".
const SHARED_KEYS = new Set(['TRQP_ENDPOINT_URL', 'TRQP_AUTHORITY_ID', 'TRQP_BEARER_TOKEN', 'TRQP_TIMEOUT_MS']);

export interface HybridTrustEnv {
  jwtSecret: string;
  publicBaseUrl: string;
  issuer: HybridIssuerKeys;
  issuerDidDocument: Record<string, unknown>;
  isAuthorizedIssuer: ReturnType<typeof createTrqpIssuerAuthorizer>;
  requireStatusListExpiry: boolean;
  maxStatusListAgeSeconds: number | undefined;
}

/** Returns null when the feature is not configured at all. Throws when it is partly or wrongly configured. */
export async function loadHybridTrustEnv(source: Record<string, string | undefined>): Promise<HybridTrustEnv | null> {
  const present = KEYS.filter((k) => !SHARED_KEYS.has(k) && source[k] !== undefined && source[k] !== '');
  if (present.length === 0) return null;
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid hybrid trust configuration:\n${issues}`);
  }
  const env = parsed.data;
  const ed25519SecretKey = new Uint8Array(Buffer.from(env.ATP_TRUST_ISSUER_ED25519_SECRET_HEX, 'hex'));
  const ed25519PublicKey = await ed25519.getPublicKeyAsync(ed25519SecretKey);
  const pq = ml_dsa65.keygen(new Uint8Array(Buffer.from(env.ATP_TRUST_ISSUER_MLDSA65_SEED_HEX, 'hex')));
  const did = buildAtpV2Did(env.ATP_TRUST_ISSUER_DOMAIN, env.ATP_TRUST_ISSUER_PATH.split(',').map((s) => s.trim()), ed25519PublicKey, pq.publicKey);
  const methods = hybridIssuerVerificationMethods(did, ed25519PublicKey, pq.publicKey);
  return {
    jwtSecret: env.ATP_VC_SERVICE_JWT_SECRET,
    publicBaseUrl: env.ATP_TRUST_PUBLIC_BASE_URL,
    issuer: { did, ed25519SecretKey, mlDsa65SecretKey: pq.secretKey, ed25519VerificationMethod: methods.ed25519VerificationMethod, mlDsa65VerificationMethod: methods.mlDsa65VerificationMethod },
    issuerDidDocument: {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: did,
      verificationMethod: methods.verificationMethod,
      authentication: methods.assertionMethod,
      assertionMethod: methods.assertionMethod,
    },
    isAuthorizedIssuer: createTrqpIssuerAuthorizer({
      endpoint: env.TRQP_ENDPOINT_URL,
      authorityId: env.TRQP_AUTHORITY_ID,
      timeoutMs: env.TRQP_TIMEOUT_MS,
      headers: env.TRQP_BEARER_TOKEN ? { Authorization: `Bearer ${env.TRQP_BEARER_TOKEN}` } : undefined,
    }),
    requireStatusListExpiry: env.ATP_TRUST_REQUIRE_STATUS_LIST_EXPIRY === 'true',
    maxStatusListAgeSeconds: env.ATP_TRUST_MAX_STATUS_LIST_AGE_SECONDS,
  };
}
