import { NextFunction, Request, Response, Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { sendError } from '../../common/response';
import { PrReviewController } from './pr-review.controller';
import { SlidingWindowRateLimiter } from './pr-review-utils';

export const prReviewRouter = Router();

const startReviewLimiter = new SlidingWindowRateLimiter(12, 60_000);
const publishReviewLimiter = new SlidingWindowRateLimiter(20, 60_000);

function applyRateLimit(limiter: SlidingWindowRateLimiter, scopeName: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const orgId = req.orgId || (req.headers['x-org-id'] as string) || 'anon-org';
    const userId = req.user?.userId || req.ip || 'anon-user';
    const result = limiter.check(`${scopeName}:${orgId}:${userId}`);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      sendError(
        res,
        'RATE_LIMITED',
        `Too many ${scopeName} requests. Retry in ${result.retryAfterSeconds}s.`,
        429
      );
      return;
    }
    next();
  };
}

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
  applyRateLimit(startReviewLimiter, 'start-review'),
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
  applyRateLimit(startReviewLimiter, 'run-agent'),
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
  applyRateLimit(publishReviewLimiter, 'publish-review'),
  PrReviewController.publishDecision
);
