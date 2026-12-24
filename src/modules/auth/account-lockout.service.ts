// ai_generated_code: temporary account lock after repeated wrong passwords or authenticator codes
import { prisma } from '../../common/prisma';

const MAX_FAILED_ATTEMPTS = 10;
const LOCK_MINUTES = 15;

export const ACCOUNT_LOCKED = 'ACCOUNT_LOCKED';
export const ACCOUNT_LOCKED_MESSAGE = `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes or reset your password.`;

export class AccountLockoutService {
  public static assertNotLocked(user: { lockedUntil: Date | null }): void {
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new Error(ACCOUNT_LOCKED);
    }
  }

  public static async recordFailure(userId: string): Promise<void> {
    const { failedLoginCount } = await prisma.user.update({
      where: { id: userId },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    if (failedLoginCount >= MAX_FAILED_ATTEMPTS) {
      await prisma.user.update({
        where: { id: userId },
        data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60 * 1000) },
      });
    }
  }

  /** Called when a session is issued, so a correct password alone does not reset the count before MFA. */
  public static async clear(userId: string): Promise<void> {
    await prisma.user.updateMany({
      where: { id: userId, OR: [{ failedLoginCount: { gt: 0 } }, { lockedUntil: { not: null } }] },
      data: { failedLoginCount: 0, lockedUntil: null },
    });
  }
}
