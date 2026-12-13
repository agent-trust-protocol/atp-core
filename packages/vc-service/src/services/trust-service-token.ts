/**
 * Mint a service token for the hybrid trust endpoints.
 *
 * Same format `requireServiceAuth` in @atp/shared verifies: an HS256 JWT with
 * `sub`, `scopes`, `iat` and `exp`. Written against node:crypto only, so the
 * compiled CLI (dist/cli/mint-trust-token.js) runs without other packages.
 *
 * Give each caller the narrowest scope set it needs. A relying party such as
 * ATP Studio gets `trust:verify` alone: it can ask whether a credential is
 * valid but can neither issue nor revoke one.
 */
import { createHmac } from 'crypto';

export const TRUST_SCOPES = ['trust:issue', 'trust:verify', 'trust:revoke'] as const;
export type TrustScope = (typeof TRUST_SCOPES)[number];

export interface MintTrustServiceTokenInput {
  /** The HMAC secret the service was started with (ATP_VC_SERVICE_JWT_SECRET). */
  secret: string;
  /** Who the token is for; recorded in the service's audit events. */
  subject: string;
  scopes: readonly TrustScope[];
  /** Lifetime in seconds. Required: a service token must expire. */
  ttlSeconds: number;
  now?: Date;
}

const b64u = (value: Buffer | string): string => Buffer.from(value).toString('base64url');

export function mintTrustServiceToken(input: MintTrustServiceTokenInput): string {
  if (!input.secret || input.secret.length < 32) throw new Error('secret must be at least 32 characters');
  if (!input.subject) throw new Error('subject is required');
  if (input.scopes.length === 0) throw new Error('at least one scope is required');
  for (const scope of input.scopes) {
    if (!TRUST_SCOPES.includes(scope)) throw new Error(`unknown scope: ${String(scope)}`);
  }
  if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds <= 0) throw new Error('ttlSeconds must be a positive integer');
  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const signingInput = `${b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64u(
    JSON.stringify({ sub: input.subject, scopes: [...new Set(input.scopes)], iat, exp: iat + input.ttlSeconds })
  )}`;
  return `${signingInput}.${b64u(createHmac('sha256', input.secret).update(signingInput).digest())}`;
}
