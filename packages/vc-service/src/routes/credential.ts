import { Router } from 'express';
import { serviceWriteGuard } from '@atp/shared';
import type { CredentialController } from '../controllers/credential.js';

export const VC_LEGACY_AUDIENCE = 'atp:vc-service';
export const VC_ISSUE_SCOPE = 'vc:issue';
export const VC_REVOKE_SCOPE = 'vc:revoke';
export const VC_SCHEMA_SCOPE = 'vc:schemas';

export interface CredentialRouterOptions {
  /** ATP_VC_LEGACY_JWT_SECRET. Unset: the routes that write answer 503. */
  jwtSecret: string | undefined;
}

/**
 * The single-key /vc routes. Verifying and reading schemas are open. Issuing,
 * revoking and registering a schema need a service token: naming the issuer's
 * DID in a revocation proves nothing, because the DID is printed on the credential.
 */
export function createCredentialRouter(controller: CredentialController, options: CredentialRouterOptions): Router {
  const guard = (scope: string) =>
    serviceWriteGuard({
      jwtSecret: options.jwtSecret,
      secretName: 'ATP_VC_LEGACY_JWT_SECRET',
      audience: VC_LEGACY_AUDIENCE,
      requiredScopes: [scope],
    });

  const router = Router();
  router.post('/vc/issue', guard(VC_ISSUE_SCOPE), (req, res) => controller.issue(req, res));
  router.post('/vc/verify', (req, res) => controller.verify(req, res));
  router.post('/vc/revoke/:credentialId', guard(VC_REVOKE_SCOPE), (req, res) => controller.revoke(req, res));
  router.post('/vc/schemas', guard(VC_SCHEMA_SCOPE), (req, res) => controller.registerSchema(req, res));
  router.get('/vc/schemas/:schemaId', (req, res) => controller.getSchema(req, res));
  router.get('/vc/schemas', (req, res) => controller.listSchemas(req, res));
  return router;
}
