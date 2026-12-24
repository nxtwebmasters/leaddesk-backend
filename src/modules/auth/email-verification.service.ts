// ai_generated_code: confirm that a new account owns its email address before it can sign in
import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { EmailService } from '../email/email.service';
import { TokenService } from './token.service';

const TOKEN_TTL_HOURS = 24;
const RESEND_INTERVAL_MS = 60 * 1000;

export class EmailVerificationService {
  public static async send(
    user: { id: string; email: string; displayName: string },
    orgId?: string | null
  ): Promise<boolean> {
    const rawToken = crypto.randomBytes(32).toString('hex');
    await prisma.emailVerificationToken.create({
      data: {
        userId: user.id,
        tokenHash: TokenService.hashToken(rawToken),
        expiresAt: new Date(Date.now() + TOKEN_TTL_HOURS * 60 * 60 * 1000),
      },
    });
    const result = await EmailService.sendEmailVerificationEmail({
      toEmail: user.email,
      displayName: user.displayName,
      token: rawToken,
      userId: user.id,
      orgId,
    });
    return result.sent;
  }

  /** Silent for unknown or already confirmed accounts, so it cannot be used to discover who has an account. */
  public static async resend(email: string): Promise<void> {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      select: {
        id: true,
        email: true,
        displayName: true,
        isActive: true,
        emailVerifiedAt: true,
        orgMemberships: { select: { orgId: true }, orderBy: { joinedAt: 'asc' }, take: 1 },
      },
    });
    if (!user || !user.isActive || user.emailVerifiedAt) return;

    const recent = await prisma.emailVerificationToken.findFirst({
      where: { userId: user.id, createdAt: { gt: new Date(Date.now() - RESEND_INTERVAL_MS) } },
      select: { id: true },
    });
    if (recent) return;
    await this.send(user, user.orgMemberships[0]?.orgId);
  }

  /** The caller must have checked the password first: the link alone does not confirm an account. */
  public static async confirm(userId: string, rawToken: string): Promise<boolean> {
    const consumed = await prisma.emailVerificationToken.updateMany({
      where: {
        userId,
        tokenHash: TokenService.hashToken(rawToken),
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) return false;
    await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    return true;
  }
}
