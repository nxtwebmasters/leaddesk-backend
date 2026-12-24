// ai_generated_code: daily removal of expired security records, finished jobs, expired export files and deleted tasks
import { prisma } from '../../common/prisma';
import { ComplianceService } from '../compliance/compliance.service';
import { TasksService } from '../tasks/tasks.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const COMPLETED_JOB_DAYS = 14;
const DEAD_JOB_DAYS = 60;
const COACH_CACHE_DAYS = 30;

export class CleanupService {
  public static async run(): Promise<void> {
    const now = new Date();
    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const expired = { where: { expiresAt: { lt: now } } };

    const steps: Array<[string, () => Promise<unknown>]> = [
      ['refresh tokens', () => prisma.refreshToken.deleteMany(expired)],
      ['password reset tokens', () => prisma.passwordResetToken.deleteMany(expired)],
      ['email verification tokens', () => prisma.emailVerificationToken.deleteMany(expired)],
      ['trusted devices', () => prisma.mfaTrustedDevice.deleteMany(expired)],
      ['SAML requests', () => prisma.samlAuthRequest.deleteMany(expired)],
      ['SAML assertions', () => prisma.samlAssertionReplay.deleteMany(expired)],
      ['SSO codes', () => prisma.ssoAuthCode.deleteMany(expired)],
      ['PR context cache', () => prisma.aiPrReviewContextCache.deleteMany(expired)],
      ['rate limits', () => prisma.rateLimitBucket.deleteMany({ where: { resetAt: { lt: now } } })],
      ['coach cache', () => prisma.dailyCoachCache.deleteMany({ where: { updatedAt: { lt: daysAgo(COACH_CACHE_DAYS) } } })],
      [
        'finished jobs',
        () =>
          prisma.backgroundJob.deleteMany({
            where: {
              OR: [
                { status: 'COMPLETED', completedAt: { lt: daysAgo(COMPLETED_JOB_DAYS) } },
                { status: 'DEAD_LETTER', updatedAt: { lt: daysAgo(DEAD_JOB_DAYS) } },
              ],
            },
          }),
      ],
      ['export files', () => ComplianceService.removeExpiredExports(now)],
      ['deleted tasks', () => TasksService.purgeDeleted()],
    ];

    const failed: string[] = [];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (err: any) {
        failed.push(`${name}: ${err.message}`);
      }
    }
    // One failing step does not stop the others, but the job is still tried again
    if (failed.length > 0) throw new Error(`Cleanup failed for ${failed.join('; ')}`);
  }
}
