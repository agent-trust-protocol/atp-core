import { Router } from 'express';
import { serviceWriteGuard } from '@atp/shared';
import type { IdentityController } from '../controllers/identity.js';

export const IDENTITY_SERVICE_AUDIENCE = 'atp:identity-service';
export const TRUST_LEVEL_SCOPE = 'identity:trust-level';
export const ROTATE_KEYS_SCOPE = 'identity:rotate-keys';

export interface IdentityRouterOptions {
  /** ATP_IDENTITY_SERVICE_JWT_SECRET. Unset: trust-level and rotate-keys answer 503. */
  jwtSecret: string | undefined;
}

/**
 * The /identity routes.
 *
 * Lookups and registration are open. Registration can only add a record, never
 * replace one (see IdentityService.registerDID). Every route that changes an
 * existing record needs a service token with that route's own scope.
 */
export function createIdentityRouter(controller: IdentityController, options: IdentityRouterOptions): Router {
  const guard = (scope: string) =>
    serviceWriteGuard({
      jwtSecret: options.jwtSecret,
      secretName: 'ATP_IDENTITY_SERVICE_JWT_SECRET',
      audience: IDENTITY_SERVICE_AUDIENCE,
      requiredScopes: [scope],
    });
  const trustLevel = guard(TRUST_LEVEL_SCOPE);
  const rotateKeys = guard(ROTATE_KEYS_SCOPE);

  const router = Router();
  router.post('/identity/register', (req, res) => controller.register(req, res));
  router.post('/identity', (req, res) => controller.register(req, res)); // Alternative POST endpoint
  router.post('/identity/register-pairwise', (req, res) => controller.registerPairwise(req, res));

  router.get('/identity/resolve/:did', (req, res) => controller.resolveDidDocument(req, res));
  router.get('/identity/:did', (req, res) => controller.resolve(req, res));
  router.get('/identity/:did/document', (req, res) => controller.getDocument(req, res));
  router.get('/identity/:did/trust-info', (req, res) => controller.getTrustLevelInfo(req, res));
  router.get('/identity', (req, res) => controller.list(req, res));

  router.post('/identity/:did/rotate-keys', rotateKeys, (req, res) => controller.rotateKeys(req, res));
  router.post('/identity/:did/trust-level', trustLevel, (req, res) => controller.updateTrustLevel(req, res));
  router.put('/identity/:did/trust-level', trustLevel, (req, res) => controller.updateTrustLevel(req, res)); // PUT alternative
  return router;
}
