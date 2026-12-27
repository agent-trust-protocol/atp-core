import { Router } from 'express';
import { serviceWriteGuard } from '@atp/shared';
import type { WebSocketService } from '../services/websocket.js';

export const GATEWAY_AUDIENCE = 'atp:rpc-gateway';
export const BROADCAST_SCOPE = 'gateway:broadcast';

/** POST /broadcast: push an event to every subscribed client. Service tokens only. */
export function createBroadcastRouter(
  ws: Pick<WebSocketService, 'broadcast'>,
  options: { jwtSecret: string | undefined }
): Router {
  const router = Router();
  router.post(
    '/broadcast',
    serviceWriteGuard({
      jwtSecret: options.jwtSecret,
      secretName: 'ATP_GATEWAY_SERVICE_JWT_SECRET',
      audience: GATEWAY_AUDIENCE,
      requiredScopes: [BROADCAST_SCOPE],
    }),
    (req, res) => {
      const { event, data } = req.body;
      ws.broadcast(event, data);
      res.json({ success: true, message: 'Event broadcasted' });
    }
  );
  return router;
}
