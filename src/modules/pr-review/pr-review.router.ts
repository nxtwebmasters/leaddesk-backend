import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { sendError, sendSuccess } from '../../common/response';
import { prisma } from '../../common/prisma';
import { revealSensitiveValue } from '../../common/crypto';
import { PrReviewController } from './pr-review.controller';
import { createRateLimiter } from '../../common/middleware/rate-limit.middleware';
import { DeterministicSastService } from './deterministic-sast.service';

export const prReviewRouter = Router();

const startReviewLimiter = createRateLimiter({ name: 'pr-review-start', maxRequests: 12, windowMs: 60_000 });
const publishReviewLimiter = createRateLimiter({ name: 'pr-review-publish', maxRequests: 20, windowMs: 60_000 });

function applyRateLimit(limiter: ReturnType<typeof createRateLimiter>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const orgId = req.orgId;
    if (!orgId) {
      sendError(res, 'FORBIDDEN', 'Active organization context is required.', 403);
      return;
    }
    void limiter(req, res, next);
  };
}

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ai_generated_code: Optional CI SARIF/ESLint/Semgrep report ingestion authenticated by the integration webhook secret
prReviewRouter.post('/webhooks/sarif/:integrationId', async (req: Request, res: Response) => {
  try {
    const integration = await prisma.integration.findUnique({ where: { id: req.params.integrationId } });
    if (!integration) return sendError(res, 'NOT_FOUND', 'Integration not found', 404);
    const provided = String(req.headers['x-webhook-secret'] || req.headers['x-leaddesk-signature'] || '');
    const webhookSecret = revealSensitiveValue(integration.webhookSecret);
    if (!webhookSecret || !secretsMatch(provided, webhookSecret)) {
      return sendError(res, 'UNAUTHORIZED', 'Invalid webhook secret', 401);
    }
    const sarif = req.body?.sarif || req.body;
    const facts = DeterministicSastService.parseSarif(sarif);
    const event = await prisma.integrationEvent.create({
      data: {
        orgId: integration.orgId,
        integrationId: integration.id,
        provider: integration.provider,
        eventType: 'SARIF_REPORT',
        payload: {
          repository: req.body?.repository || null,
          prNumber: req.body?.prNumber || null,
          sarif,
          factCount: facts.length,
        },
        status: 'PROCESSED',
        processedAt: new Date(),
      },
    });
    return sendSuccess(res, { eventId: event.id, factCount: facts.length });
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'SARIF ingestion failed', 400);
  }
});

prReviewRouter.use(authenticateJwt, requirePermission('integrations:manage'));

// Analytics & Policies
prReviewRouter.get('/analytics', PrReviewController.getAnalytics);
prReviewRouter.get('/policies', PrReviewController.getPolicies);
prReviewRouter.put('/policies', PrReviewController.upsertPolicy);

// Solution & Business Knowledge Base (must precede /:sessionId)
prReviewRouter.get('/knowledge', PrReviewController.listKnowledge);
prReviewRouter.post('/knowledge', PrReviewController.upsertKnowledge);
prReviewRouter.delete('/knowledge/:docId', PrReviewController.deleteKnowledge);
prReviewRouter.post('/knowledge/sync-repo', PrReviewController.syncRepoKnowledge);

// PR-scoped lookup & start
prReviewRouter.get('/by-pr/:pullRequestWatchId', PrReviewController.getByPullRequest);
prReviewRouter.post(
  '/by-pr/:pullRequestWatchId/start',
  applyRateLimit(startReviewLimiter),
  PrReviewController.startReviewForPr
);

// Session inspection & sub-resources
prReviewRouter.get('/:sessionId', PrReviewController.getSession);
prReviewRouter.get('/:sessionId/status', PrReviewController.getStatus);
prReviewRouter.get('/:sessionId/diff', PrReviewController.getDiff);
prReviewRouter.get('/:sessionId/findings', PrReviewController.getFindings);
prReviewRouter.get('/:sessionId/criteria', PrReviewController.getCriteria);
prReviewRouter.get('/:sessionId/tests', PrReviewController.getTests);
prReviewRouter.get('/:sessionId/history', PrReviewController.getHistory);
prReviewRouter.get('/:sessionId/branch-status', PrReviewController.getBranchStatus);

// Jira correlation
prReviewRouter.post('/:sessionId/jira', PrReviewController.linkJira);

// Manual single-agent execution (bypasses automatic iteration token budget)
prReviewRouter.post(
  '/:sessionId/agents/:agentName/run',
  applyRateLimit(startReviewLimiter),
  PrReviewController.runSingleAgent
);

// Human-in-the-loop editing, draft, cancel & Bitbucket publication
prReviewRouter.patch('/:sessionId/findings/:findingId', PrReviewController.updateFinding);
prReviewRouter.post('/:sessionId/comments', PrReviewController.addComment);
prReviewRouter.patch('/:sessionId/comments/:commentId', PrReviewController.editComment);
prReviewRouter.delete('/:sessionId/comments/:commentId', PrReviewController.deleteComment);
prReviewRouter.post('/:sessionId/draft', PrReviewController.saveDraft);
prReviewRouter.post('/:sessionId/cancel', PrReviewController.cancelReview);
prReviewRouter.post(
  '/:sessionId/publish',
  applyRateLimit(publishReviewLimiter),
  PrReviewController.publishDecision
);
