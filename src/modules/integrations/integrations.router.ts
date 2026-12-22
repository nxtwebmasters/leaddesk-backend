import { Router } from 'express';
import { IntegrationsController } from './integrations.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';

export const integrationsRouter = Router();

// ==========================================
// 1. PUBLIC WEBHOOK INGRESS (Event Mesh)
// (Verified via Provider HMAC Signature)
// ==========================================
integrationsRouter.post('/webhooks/:provider/:integrationId', IntegrationsController.handleWebhook);

// ai_generated_code: Public Slack/Teams briefing action callbacks with provider signature verification
integrationsRouter.post('/actions/slack', async (req, res) => {
  try {
    const { InteractiveActionsService } = await import('./interactive-actions.service');
    const result = await InteractiveActionsService.handleSlack(req.headers, (req as any).rawBody || Buffer.from(JSON.stringify(req.body || {})), req.body);
    return res.status(200).json({ success: true, data: result });
  } catch (err: any) {
    const isAuthError = String(err?.message || '').startsWith('WEBHOOK_AUTH_FAILED:');
    return res.status(isAuthError ? 401 : 400).json({ success: false, error: { message: err.message || 'Slack action failed' } });
  }
});
integrationsRouter.post('/actions/teams', async (req, res) => {
  try {
    const { InteractiveActionsService } = await import('./interactive-actions.service');
    const result = await InteractiveActionsService.handleTeams(req.headers, (req as any).rawBody || Buffer.from(JSON.stringify(req.body || {})), req.body);
    return res.status(200).json({ success: true, data: result });
  } catch (err: any) {
    const isAuthError = String(err?.message || '').startsWith('WEBHOOK_AUTH_FAILED:');
    return res.status(isAuthError ? 401 : 400).json({ success: false, error: { message: err.message || 'Teams action failed' } });
  }
});

// ==========================================
// 2. AUTHENTICATED MANAGEMENT ENDPOINTS
// ==========================================
integrationsRouter.use(authenticateJwt, requirePermission('integrations:manage'));

// PR Watchdog & Health
integrationsRouter.get('/pr-watchdog', IntegrationsController.getPrWatchdogStats);
integrationsRouter.get('/pull-requests', IntegrationsController.listPullRequests);
integrationsRouter.post('/pull-requests/archive', IntegrationsController.archivePullRequests);
integrationsRouter.post('/pull-requests/restore', IntegrationsController.restorePullRequests);
integrationsRouter.post('/pr-watchdog/scan', IntegrationsController.triggerPrScan);

// Event Mesh Logs
integrationsRouter.get('/events', IntegrationsController.listEvents);

// Integration CRUD & Active Sync
integrationsRouter.get('/', IntegrationsController.listIntegrations);
integrationsRouter.post('/', IntegrationsController.createIntegration);
integrationsRouter.get('/:id', IntegrationsController.getIntegration);
integrationsRouter.patch('/:id', IntegrationsController.updateIntegration);
integrationsRouter.delete('/:id', IntegrationsController.deleteIntegration);
integrationsRouter.post('/:id/test', IntegrationsController.testIntegration);
integrationsRouter.post('/:id/sync', IntegrationsController.syncIntegration);
integrationsRouter.post('/:id/simulate', IntegrationsController.simulateIntegration);
