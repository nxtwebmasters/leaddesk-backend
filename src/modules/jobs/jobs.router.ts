// ai_generated_code: BackgroundJob inspection and dead-letter retry endpoints
import { Router, Request, Response } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { requireVerifiedOrgIdOrSend } from '../../common/utils/org-scope';
import { sendSuccess, sendError } from '../../common/response';
import { JobQueueService } from '../../common/queue/job-queue.service';

export const jobsRouter = Router();

jobsRouter.use(authenticateJwt, requirePermission('org:settings'));

jobsRouter.get('/', async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const jobs = await JobQueueService.listJobs(orgId, status, Number(req.query.limit) || 50);
  return sendSuccess(res, { jobs });
});

jobsRouter.post('/:id/retry', async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const job = await JobQueueService.retryDeadLetter(orgId, req.params.id);
    return sendSuccess(res, job);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to retry job', 400);
  }
});
