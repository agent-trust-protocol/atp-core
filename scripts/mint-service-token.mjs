#!/usr/bin/env node
/**
 * Mint a short-lived service token for a protected ATP service route.
 * See docs/SERVICE-WRITE-ACCESS.md for the audiences and scopes.
 *
 *   ATP_SERVICE_TOKEN_SECRET="$ATP_IDENTITY_SERVICE_JWT_SECRET" \
 *     node scripts/mint-service-token.mjs \
 *     --audience atp:identity-service --subject ops@example \
 *     --scopes identity:trust-level --ttl-minutes 15
 *
 * The secret comes from the environment, never an argument, so it stays out of
 * shell history and process listings. Only the token is printed on stdout.
 */
import { createHmac } from 'node:crypto';

const fail = (message) => {
  process.stderr.write(`mint-service-token: ${message}\n`);
  process.exit(1);
};
const argument = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

const secret = process.env.ATP_SERVICE_TOKEN_SECRET ?? '';
const aud = argument('audience');
const sub = argument('subject');
const scopes = (argument('scopes') ?? '').split(',').map((scope) => scope.trim()).filter(Boolean);
const ttlMinutes = Number(argument('ttl-minutes'));
const trustLevel = argument('trust-level'); // MCP clients only

if (secret.length < 32) fail('ATP_SERVICE_TOKEN_SECRET must be at least 32 characters');
if (!aud || !sub || scopes.length === 0 || !Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
  fail('usage: --audience <aud> --subject <who> --scopes <a[,b]> --ttl-minutes <n> [--trust-level <level>]');
}

const b64u = (value) => Buffer.from(value).toString('base64url');
const iat = Math.floor(Date.now() / 1000);
const payload = { aud, sub, scopes, iat, exp: iat + Math.round(ttlMinutes * 60), ...(trustLevel ? { trustLevel } : {}) };
const signingInput = `${b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64u(JSON.stringify(payload))}`;
process.stdout.write(`${signingInput}.${b64u(createHmac('sha256', secret).update(signingInput).digest())}\n`);
