import { createApp } from './app';
import { env } from './config/env';
import { prisma } from './common/prisma';
import { JobQueueService } from './common/queue/job-queue.service';
import { SchedulerWorker } from './modules/scheduler/scheduler.worker';
import { IntegrationsService } from './modules/integrations/integrations.service';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(`🚀 Nxt Work Suite Backend running on http://localhost:${env.PORT}`);
  console.log(`📡 Environment: ${env.NODE_ENV}`);
  console.log(`🩺 Health check: http://localhost:${env.PORT}/api/v1/health`);

  IntegrationsService.encryptStoredWebhookSecrets()
    .then((count) => {
      if (count > 0) console.log(`Encrypted ${count} stored webhook secret(s).`);
    })
    .catch((err) => console.error('Failed to encrypt stored webhook secrets:', err));

  // Start background periodic scheduler worker
  SchedulerWorker.start();
});

let shuttingDown = false;

// ai_generated_code: open event streams never end by themselves, so remaining connections are closed after a grace period
function shutdown(reason: string, exitCode: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${reason} received. Closing HTTP server gracefully.`);
  SchedulerWorker.stop();
  const forceClose = setTimeout(() => server.closeAllConnections(), SHUTDOWN_TIMEOUT_MS);
  server.close(async () => {
    clearTimeout(forceClose);
    await JobQueueService.releaseOwnedJobs().catch((err) => console.error('Could not release running jobs:', err));
    await prisma.$disconnect().catch(() => undefined);
    console.log('HTTP server closed.');
    process.exit(exitCode);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM signal', 0));
process.on('SIGINT', () => shutdown('SIGINT signal', 0));

// ai_generated_code: a failed background promise is logged; an uncaught exception restarts the process cleanly
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  shutdown('Uncaught exception', 1);
});
