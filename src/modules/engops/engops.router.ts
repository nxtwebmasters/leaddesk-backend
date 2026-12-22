import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { EngOpsController } from './engops.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { prisma } from '../../common/prisma';
import { sendSuccess, sendError } from '../../common/response';
import { EngOpsWebhookService } from './engops-webhook.service';
import { DevExService } from './devex.service';

export const engopsRouter = Router();

// ai_generated_code: Public inbound CI/CD and incident webhooks authenticated by integration webhook secret
engopsRouter.post('/webhooks/:kind/:integrationId', async (req: Request, res: Response) => {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: req.params.integrationId } });
    if (!integration) return sendError(res, 'NOT_FOUND', 'Integration not found', 404);
    const provided = String(req.headers['x-webhook-secret'] || req.headers['x-leaddesk-signature'] || '');
    const expected = integration.webhookSecret || '';
    const providedBuf = Buffer.from(provided);
    const expectedBuf = Buffer.from(expected);
    if (!expected || providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return sendError(res, 'UNAUTHORIZED', 'Invalid webhook secret', 401);
    }
    const kind = String(req.params.kind || '').toLowerCase();
    const result =
      kind === 'incident'
        ? await EngOpsWebhookService.ingestIncident(integration.orgId, integration.provider, req.body)
        : await EngOpsWebhookService.ingestDeployment(integration.orgId, integration.provider, req.body);
    return sendSuccess(res, result);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Webhook ingestion failed', 400);
  }
});

engopsRouter.use(authenticateJwt, requirePermission('engops:access'));

// DORA 4 Metrics Scorecard
engopsRouter.get('/dora', EngOpsController.getDoraScorecard);

// Deployments
engopsRouter.get('/deployments', EngOpsController.listDeployments);
engopsRouter.post('/deployments', EngOpsController.recordDeployment);

// Incidents & MTTR
engopsRouter.get('/incidents', EngOpsController.listIncidents);
engopsRouter.post('/incidents', EngOpsController.recordIncident);

// DevEx & Burnout Radar
engopsRouter.get('/devex/radar', EngOpsController.getDevExRadar);
engopsRouter.post('/devex/pulse', EngOpsController.submitPulse);
engopsRouter.get('/devex/workload', EngOpsController.getWorkloadRadar);
engopsRouter.get('/devex/burnout-radar', async (req, res) => {
  const orgId = (req as any).orgId;
  if (!orgId) return sendError(res, 'FORBIDDEN', 'Active organization context is required.', 403);
  const radar = await DevExService.getBurnoutRadar(orgId);
  return sendSuccess(res, radar);
});
engopsRouter.get('/devex/delivery-risk', async (req, res) => {
  const orgId = (req as any).orgId;
  if (!orgId) return sendError(res, 'FORBIDDEN', 'Active organization context is required.', 403);
  const forecast = await DevExService.getDeliveryRisk(orgId);
  return sendSuccess(res, forecast);
});

// Cascading Team OKRs
engopsRouter.get('/okrs', EngOpsController.listObjectives);
engopsRouter.post('/okrs', EngOpsController.createObjective);
engopsRouter.delete('/okrs/:id', EngOpsController.deleteObjective);
engopsRouter.post('/okrs/:id/key-results', EngOpsController.createKeyResult);
engopsRouter.patch('/key-results/:krId', EngOpsController.updateKeyResult);
engopsRouter.delete('/key-results/:krId', EngOpsController.deleteKeyResult);
