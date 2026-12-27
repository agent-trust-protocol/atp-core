import { randomUUID } from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import type WebSocket from 'ws';
import { MIN_SERVICE_SECRET_LENGTH, TrustLevelManager, verifyServiceToken } from '@atp/shared';
import type { MCPAuthContext } from '../types/mcp.js';

export const MCP_AUDIENCE = 'atp:mcp-server';
export const MCP_CONNECT_SCOPE = 'mcp:connect';
export const MCP_REGISTER_TOOL_SCOPE = 'mcp:register-tool';

/**
 * Who is connecting, taken only from a verified service token: `sub` is the
 * client's DID and `trustLevel` the level the operator granted it. The
 * `x-atp-did` and `x-atp-trust-level` headers are the client's own words and
 * are not read. Returns null, and the server closes the connection, when the
 * secret is missing or too short, or the token does not verify.
 */
export function authenticateMcpClient(
  headers: IncomingHttpHeaders,
  jwtSecret: string | undefined
): (Omit<MCPAuthContext, 'capabilities'> & { expiresAt: number }) | null {
  if (!jwtSecret || jwtSecret.length < MIN_SERVICE_SECRET_LENGTH) {
    console.warn(`ATP_INTEGRATIONS_JWT_SECRET must be at least ${MIN_SERVICE_SECRET_LENGTH} characters; refusing MCP client`);
    return null;
  }
  const token = /^Bearer (.+)$/i.exec(headers.authorization ?? '')?.[1];
  if (!token) return null;

  const result = verifyServiceToken(token, {
    jwtSecret,
    audience: MCP_AUDIENCE,
    requiredScopes: [MCP_CONNECT_SCOPE],
  });
  if (!result.ok) return null;

  const { sub, trustLevel, exp } = result.claims;
  if (typeof trustLevel !== 'string' || !TrustLevelManager.validateTrustLevel(trustLevel)) return null;

  return {
    clientDID: sub,
    trustLevel,
    authenticated: true,
    authMethod: 'did-jwt',
    sessionId: randomUUID(),
    expiresAt: exp! * 1000, // verifyServiceToken requires exp
  };
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** Close the connection when the token it was opened with expires. */
export function closeAtExpiry(ws: WebSocket, expiresAt: number): void {
  let timer: NodeJS.Timeout;
  const arm = () => {
    const left = expiresAt - Date.now();
    if (left <= 0) {
      ws.close(1008, 'Token expired');
      return;
    }
    timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
    timer.unref();
  };
  arm();
  ws.once('close', () => clearTimeout(timer));
}
