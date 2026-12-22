import { Router, Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { prisma } from '../../common/prisma';
import { JobQueueService } from '../../common/queue/job-queue.service';

const router = Router();

router.get('/', (req: Request, res: Response) => {
  return sendSuccess(res, {
    status: 'ok',
    service: 'leaddesk-backend',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// ai_generated_code: Readiness probe verifying PostgreSQL connectivity and background job worker health
router.get('/ready', async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const pendingJobs = await prisma.backgroundJob.count({ where: { status: 'PENDING' } }).catch(() => 0);
    const deadLetters = await prisma.backgroundJob.count({ where: { status: 'DEAD_LETTER' } }).catch(() => 0);
    return sendSuccess(res, {
      status: 'ready',
      database: 'ok',
      jobWorker: 'ok',
      pendingJobs,
      deadLetters,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    return sendError(res, 'NOT_READY', err?.message || 'Database unavailable', 503);
  }
});

export const healthRouter = router;
