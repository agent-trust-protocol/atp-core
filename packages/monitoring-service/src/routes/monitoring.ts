import { Router } from 'express';
import type { MonitoringController } from '../controllers/monitoring.js';
import { requireAdminToken } from '../middleware/admin-token.js';

/** /api/monitoring. Reads are open; resolving an alert needs the admin token. */
export function createMonitoringRouter(controller: MonitoringController, adminToken: string | undefined): Router {
  const router = Router();
  router.get('/metrics', (req, res) => controller.getCurrentMetrics(req, res));
  router.get('/metrics/history', (req, res) => controller.getMetricsHistory(req, res));
  router.get('/services', (req, res) => controller.getServiceHealth(req, res));
  router.get('/alerts', (req, res) => controller.getAlerts(req, res));
  router.post('/alerts/:id/resolve', requireAdminToken(adminToken), (req, res) => controller.resolveAlert(req, res));
  router.get('/dashboard', (req, res) => controller.getDashboardData(req, res));
  return router;
}
