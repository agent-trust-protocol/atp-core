import { createHash, timingSafeEqual } from 'crypto';
import type { Request, Response, NextFunction } from 'express';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Require `Authorization: Bearer <ATP_MONITORING_ADMIN_TOKEN>`. With no token
 * configured the route answers 503 to everyone.
 */
export function requireAdminToken(adminToken: string | undefined) {
  if (!adminToken) {
    console.warn('ATP_MONITORING_ADMIN_TOKEN is not set: resolving alerts is closed (503)');
    return (_req: Request, res: Response, _next: NextFunction): void => {
      res.status(503).json({ success: false, error: 'service_auth_not_configured' });
    };
  }
  const expected = digest(adminToken);
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = /^Bearer (.+)$/i.exec(req.header('authorization') ?? '')?.[1];
    if (!token || !timingSafeEqual(digest(token), expected)) {
      res.status(401).json({ success: false, error: 'invalid_token' });
      return;
    }
    next();
  };
}
