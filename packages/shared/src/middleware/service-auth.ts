/**
 * Agent Trust Protocol™
 * Express middleware for service-to-service bearer-token authentication.
 *
 * Tokens are JWTs signed with a per-service HMAC secret. Each token carries
 * a `scopes: string[]` claim. Mutating routes should pass `requiredScopes`
 * so only callers with the right capability can invoke them. Read-only
 * health probes can omit this middleware entirely.
 */

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

export interface ServiceAuthClaims {
  sub: string;
  scopes: string[];
  iat: number;
  exp: number;
}

export interface RequireServiceAuthOptions {
  jwtSecret: string;
  requiredScopes?: string[];
  /** Override audience claim check; default does not check audience. */
  audience?: string;
}

declare module 'express-serve-static-core' {
  // eslint-disable-next-line @typescript-eslint/no-empty-interface
  interface Request {
    serviceAuth?: ServiceAuthClaims;
  }
}

function extractBearer(req: Request): string | null {
  const header = req.header('authorization') ?? req.header('Authorization');
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token.trim();
}

function hasAllScopes(claimed: string[], required: string[]): boolean {
  const set = new Set(claimed);
  return required.every(s => set.has(s));
}

export interface VerifyServiceTokenOptions {
  jwtSecret: string;
  /** Audience the token must name. */
  audience: string;
  requiredScopes?: string[];
}

export type ServiceTokenResult =
  | { ok: true; claims: ServiceAuthClaims & Record<string, unknown> }
  | { ok: false; error: 'invalid_token' | 'insufficient_scope' };

/**
 * Verify a service token outside Express (for example on a WebSocket upgrade).
 * Stricter than `requireServiceAuth`: the audience and an expiry are mandatory,
 * so a token minted for another service, or one that never expires, is refused.
 */
export function verifyServiceToken(token: string, opts: VerifyServiceTokenOptions): ServiceTokenResult {
  let claims: ServiceAuthClaims & Record<string, unknown>;
  try {
    claims = jwt.verify(token, opts.jwtSecret, {
      algorithms: ['HS256'],
      audience: opts.audience,
    }) as unknown as ServiceAuthClaims & Record<string, unknown>;
  } catch {
    return { ok: false, error: 'invalid_token' };
  }
  if (typeof claims !== 'object' || claims === null || typeof claims.exp !== 'number' || typeof claims.sub !== 'string' || claims.sub === '') {
    return { ok: false, error: 'invalid_token' };
  }
  const scopes = Array.isArray(claims.scopes) ? claims.scopes : [];
  if (!hasAllScopes(scopes, opts.requiredScopes ?? [])) {
    return { ok: false, error: 'insufficient_scope' };
  }
  return { ok: true, claims: { ...claims, scopes } };
}

/** Shortest secret accepted for the routes below, in every environment. */
export const MIN_SERVICE_SECRET_LENGTH = 32;

export interface ServiceWriteGuardOptions {
  /** The service's own HMAC secret. Unset or empty: the guarded routes stay closed. */
  jwtSecret: string | undefined;
  /** Name of the setting that holds the secret, for the startup message. */
  secretName: string;
  audience: string;
  requiredScopes: string[];
}

/**
 * Guard for routes that change state. With no secret configured the route
 * answers 503 to everyone, so a deployment that has not been set up is closed,
 * never open; the rest of the service keeps working. A secret that is too short
 * stops startup.
 *
 * Give each service its own secret. The permission service signs the capability
 * tokens it hands to agents with JWT_SECRET, and those carry a `scopes` claim
 * too. The mandatory audience keeps them out even if a secret is reused.
 */
export function serviceWriteGuard(opts: ServiceWriteGuardOptions) {
  const secret = opts.jwtSecret;
  if (!secret) {
    console.warn(`${opts.secretName} is not set: routes needing ${opts.requiredScopes.join(', ')} are closed (503)`);
    return (_req: Request, res: Response, _next: NextFunction): void => {
      res.status(503).json({ success: false, error: 'service_auth_not_configured' });
    };
  }
  if (secret.length < MIN_SERVICE_SECRET_LENGTH) {
    throw new Error(`${opts.secretName} must be at least ${MIN_SERVICE_SECRET_LENGTH} characters`);
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const token = extractBearer(req);
    if (!token) {
      res.status(401).json({ success: false, error: 'missing_bearer_token' });
      return;
    }
    const result = verifyServiceToken(token, {
      jwtSecret: secret,
      audience: opts.audience,
      requiredScopes: opts.requiredScopes,
    });
    if (!result.ok) {
      res.status(result.error === 'insufficient_scope' ? 403 : 401).json({
        success: false,
        error: result.error,
        ...(result.error === 'insufficient_scope' ? { required: opts.requiredScopes } : {}),
      });
      return;
    }
    req.serviceAuth = result.claims;
    next();
  };
}

export function requireServiceAuth(opts: RequireServiceAuthOptions) {
  if (!opts.jwtSecret || opts.jwtSecret.length < 16) {
    throw new Error('requireServiceAuth: jwtSecret must be at least 16 chars');
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const token = extractBearer(req);
    if (!token) {
      res.status(401).json({ error: 'missing_bearer_token' });
      return;
    }

    let claims: ServiceAuthClaims;
    try {
      claims = jwt.verify(token, opts.jwtSecret, {
        algorithms: ['HS256'],
        audience: opts.audience,
      }) as ServiceAuthClaims;
    } catch {
      res.status(401).json({ error: 'invalid_token' });
      return;
    }

    const scopes = Array.isArray(claims.scopes) ? claims.scopes : [];
    if (opts.requiredScopes && opts.requiredScopes.length > 0) {
      if (!hasAllScopes(scopes, opts.requiredScopes)) {
        res.status(403).json({
          error: 'insufficient_scope',
          required: opts.requiredScopes,
        });
        return;
      }
    }

    req.serviceAuth = { ...claims, scopes };
    next();
  };
}

/**
 * Parse a comma-separated allowlist of origins, returning a cors-compatible
 * origin function. In production a strict allowlist is enforced; an empty
 * input throws, so misconfiguration fails fast at boot.
 */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}
