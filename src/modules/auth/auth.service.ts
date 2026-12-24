import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../../common/prisma';
import { TokenService } from './token.service';
import { MfaService } from './mfa/mfa.service';
import { EmailService } from '../email/email.service';
import { PlatformSettingsService } from '../platform/platform-settings.service';
import { OrgDomainsService } from '../organizations/org-domains.service';
import { AccountLockoutService } from './account-lockout.service';
import { EmailVerificationService } from './email-verification.service';
import { env } from '../../config/env';

const REFRESH_REUSE_GRACE_MS = 30_000;

export class AuthService {
  private static async issueSessionTokens(user: {
    id: string;
    email: string;
    displayName: string;
    timezone: string;
    mfaEnabled: boolean;
    platformRole?: string;
    createdAt: Date;
  }) {
    await AccountLockoutService.clear(user.id);
    const payload = { userId: user.id, email: user.email };
    const accessToken = TokenService.signAccessToken(payload);
    const { rawToken, tokenHash, expiresAt } = TokenService.generateRefreshToken();
    const familyId = crypto.randomUUID();

    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash,
        familyId,
        expiresAt,
      },
    });

    return {
      mfaRequired: false as const,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        timezone: user.timezone,
        mfaEnabled: user.mfaEnabled,
        platformRole: user.platformRole || 'NONE',
        createdAt: user.createdAt,
      },
      accessToken,
      refreshToken: rawToken,
    };
  }

  public static async login(email: string, password: string, mfaTrustToken?: string, verificationToken?: string) {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
    });

    if (!user) {
      return null;
    }

    if (!user.isActive) {
      throw new Error('ACCOUNT_DEACTIVATED');
    }

    const domain = user.email.split('@')[1];
    if (domain) {
      if (user.platformRole === 'SUPER_ADMIN') {
        const platform = await PlatformSettingsService.getOrCreate();
        const platformDomainMatch =
          platform.domain?.toLowerCase() === domain.toLowerCase() ||
          (platform.allowedDomains || []).some((d) => d.toLowerCase() === domain.toLowerCase());
        if (platform.ssoEnabled && platform.enforceSso && platform.domainVerifiedAt && platformDomainMatch) {
          throw new Error('SSO_ENFORCED:Platform Administration');
        }
      }

      // ai_generated_code: Only enforce domain-wide SSO lockout for DNS-verified organization domains
      const enforcingOrg = await OrgDomainsService.findSsoOrgForDomain(domain);
      if (enforcingOrg?.enforceSso && user.platformRole === 'NONE') {
        throw new Error(`SSO_ENFORCED:${enforcingOrg.name}`);
      }
    }

    AccountLockoutService.assertNotLocked(user);
    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      await AccountLockoutService.recordFailure(user.id);
      return null;
    }

    if (!user.emailVerifiedAt && env.REQUIRE_EMAIL_VERIFICATION) {
      const confirmed = verificationToken && (await EmailVerificationService.confirm(user.id, verificationToken));
      if (!confirmed) throw new Error('EMAIL_NOT_VERIFIED');
    }

    if (user.mfaEnabled) {
      const isTrusted = await MfaService.verifyTrustedDevice(user.id, mfaTrustToken);
      if (isTrusted) {
        return this.issueSessionTokens(user);
      }

      const rememberDeviceDays = await MfaService.getAllowedRememberDays(user.id);
      return {
        mfaRequired: true as const,
        mfaEnrollmentRequired: false,
        mfaChallengeToken: TokenService.signMfaChallengeToken(user.id, user.email, 'mfa_verify'),
        rememberDeviceAllowed: rememberDeviceDays > 0,
        rememberDeviceDays,
      };
    }

    if (await MfaService.userOrgRequiresMfa(user.id)) {
      const rememberDeviceDays = await MfaService.getAllowedRememberDays(user.id);
      return {
        mfaRequired: true as const,
        mfaEnrollmentRequired: true,
        mfaChallengeToken: TokenService.signMfaChallengeToken(user.id, user.email, 'mfa_enroll'),
        rememberDeviceAllowed: rememberDeviceDays > 0,
        rememberDeviceDays,
      };
    }

    return this.issueSessionTokens(user);
  }

  public static async completeMfaLogin(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return null;
    }

    if (!user.isActive) {
      throw new Error('ACCOUNT_DEACTIVATED');
    }

    return this.issueSessionTokens(user);
  }

  public static async register(
    displayName: string,
    email: string,
    password: string,
    timezone?: string,
    inviteToken?: string
  ) {
    const normalizedEmail = email.toLowerCase().trim();
    const existing = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existing) {
      throw new Error('Email already registered');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const { user, primaryOrgId } = await prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          displayName: displayName.trim(),
          email: normalizedEmail,
          passwordHash,
          timezone: timezone || 'Asia/Karachi',
        },
      });

      let orgId: string | null = null;

      if (inviteToken) {
        const invitation = await tx.orgInvitation.findUnique({
          where: { tokenHash: TokenService.hashToken(inviteToken) },
        });
        if (
          invitation &&
          invitation.expiresAt > new Date() &&
          invitation.email.toLowerCase() === normalizedEmail
        ) {
          await tx.orgMembership.create({
            data: {
              orgId: invitation.orgId,
              userId: createdUser.id,
              role: invitation.role,
              title: invitation.title || 'Team Member',
              department: invitation.department || null,
            },
          });
          await tx.orgInvitation.delete({ where: { id: invitation.id } });
          orgId = invitation.orgId;
        }
      }

      // Auto-provision default organization, workspace, and team if user did not join via invite
      if (!orgId) {
        const slugBase = displayName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '');
        const orgSlug = `${slugBase || 'org'}-${createdUser.id.slice(0, 6)}`;
        const org = await tx.organization.create({
          data: {
            name: `${displayName.trim()}'s Organization`,
            slug: orgSlug,
            // ai_generated_code: Do not auto-claim unverified email domains on self-registration
            domain: null,
          },
        });

        const workspace = await tx.workspace.create({
          data: {
            name: 'Core Engineering',
            slug: 'core-eng',
            description: 'Primary engineering and operations workspace',
            orgId: org.id,
          },
        });

        await tx.team.create({
          data: {
            name: 'Platform Pod',
            description: 'Foundational platform and architecture squad',
            workspaceId: workspace.id,
            leadUserId: createdUser.id,
          },
        });

        await tx.orgMembership.create({
          data: {
            orgId: org.id,
            userId: createdUser.id,
            role: 'OWNER',
            title: 'Engineering Lead',
            department: 'Engineering',
          },
        });
        orgId = org.id;
      }

      return { user: createdUser, primaryOrgId: orgId };
    });

    // ai_generated_code: no session until the address is confirmed. Invited users too, because the inviter also has the link.
    if (env.REQUIRE_EMAIL_VERIFICATION) {
      const emailSent = await EmailVerificationService.send(user, primaryOrgId);
      return { verificationRequired: true as const, email: user.email, emailSent };
    }

    EmailService.sendWelcomeEmail({
      toEmail: user.email,
      displayName: user.displayName,
      userId: user.id,
      orgId: primaryOrgId,
    }).catch(() => {});

    return this.issueSessionTokens(user);
  }

  public static async refresh(rawRefreshToken: string) {
    const tokenHash = TokenService.hashToken(rawRefreshToken);

    const tokenRecord = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!tokenRecord || !tokenRecord.user.isActive) {
      return null;
    }

    // ai_generated_code: two tabs or a retried request can present the same token moments apart. That is accepted for a
    // short time after rotation, as long as the session was not signed out in between.
    let reusedWithinGrace = false;
    if (
      tokenRecord.revokedAt &&
      tokenRecord.replacedByTokenHash &&
      Date.now() - tokenRecord.revokedAt.getTime() < REFRESH_REUSE_GRACE_MS
    ) {
      const successor = await prisma.refreshToken.findUnique({
        where: { tokenHash: tokenRecord.replacedByTokenHash },
        select: { revokedAt: true, replacedByTokenHash: true },
      });
      reusedWithinGrace = Boolean(successor && (!successor.revokedAt || successor.replacedByTokenHash));
    }

    // ai_generated_code: Refresh token reuse detection — presenting an already-revoked token revokes the entire token family
    if (tokenRecord.revokedAt && !reusedWithinGrace) {
      if (tokenRecord.familyId) {
        await prisma.refreshToken.updateMany({
          where: { userId: tokenRecord.userId, familyId: tokenRecord.familyId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      } else {
        await prisma.refreshToken.updateMany({
          where: { userId: tokenRecord.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      return null;
    }

    if (tokenRecord.expiresAt < new Date()) {
      return null;
    }

    if (
      tokenRecord.user.platformRole === 'SUPER_ADMIN' &&
      tokenRecord.user.mfaEnabled &&
      tokenRecord.user.mfaVerifiedAt &&
      tokenRecord.createdAt < tokenRecord.user.mfaVerifiedAt
    ) {
      await prisma.refreshToken.updateMany({
        where: { userId: tokenRecord.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return null;
    }

    // Token rotation: Revoke old token and create a new one within the same token family
    const { rawToken: newRawToken, tokenHash: newTokenHash, expiresAt } =
      TokenService.generateRefreshToken();
    const familyId = tokenRecord.familyId || crypto.randomUUID();

    await prisma.$transaction([
      prisma.refreshToken.updateMany({
        where: { id: tokenRecord.id, revokedAt: null },
        data: { revokedAt: new Date(), replacedByTokenHash: newTokenHash },
      }),
      prisma.refreshToken.create({
        data: {
          userId: tokenRecord.userId,
          tokenHash: newTokenHash,
          familyId,
          expiresAt,
        },
      }),
    ]);

    const payload = { userId: tokenRecord.user.id, email: tokenRecord.user.email };
    const newAccessToken = TokenService.signAccessToken(payload);

    return {
      accessToken: newAccessToken,
      refreshToken: newRawToken,
    };
  }

  public static async logout(rawRefreshToken?: string) {
    if (!rawRefreshToken) return;

    const tokenHash = TokenService.hashToken(rawRefreshToken);
    await prisma.refreshToken
      .update({
        where: { tokenHash },
        data: { revokedAt: new Date() },
      })
      .catch(() => {
        // Ignore if token not found
      });
  }

  public static async getProfile(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        timezone: true,
        mfaEnabled: true,
        platformRole: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return user;
  }

  public static async changePassword(userId: string, currentPass: string, newPass: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return { success: false, code: 'USER_NOT_FOUND', message: 'User not found.' };
    }

    const isMatch = await bcrypt.compare(currentPass, user.passwordHash);
    if (!isMatch) {
      return { success: false, code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect.' };
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPass, salt);

    // Update password, revoke all refresh tokens, and clear trusted MFA devices
    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: { passwordHash },
      }),
      prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      prisma.mfaTrustedDevice.deleteMany({
        where: { userId },
      }),
    ]);

    EmailService.sendSecurityAlertEmail({
      toEmail: user.email,
      displayName: user.displayName,
      userId: user.id,
      eventTitle: 'Your Password Was Changed',
      eventDetails: 'Your Nxt Work Suite account password was updated from Account Settings.',
    }).catch(() => {});

    return { success: true };
  }

  public static async requestPasswordReset(email: string): Promise<void> {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      select: { id: true, email: true, displayName: true, isActive: true },
    });

    if (!user || !user.isActive) {
      return;
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = TokenService.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    await EmailService.sendPasswordResetEmail({
      toEmail: user.email,
      displayName: user.displayName,
      token: rawToken,
      userId: user.id,
    });
  }

  public static async resetPassword(rawToken: string, newPassword: string) {
    const tokenHash = TokenService.hashToken(rawToken);
    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, email: true, displayName: true, emailVerifiedAt: true } } },
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return {
        success: false,
        code: 'INVALID_RESET_TOKEN',
        message: 'This password reset link is invalid or has expired.',
      };
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: record.userId },
        data: {
          passwordHash,
          // The reset link reached the mailbox, so it also proves the address
          emailVerifiedAt: record.user.emailVerifiedAt ?? new Date(),
          failedLoginCount: 0,
          lockedUntil: null,
        },
      }),
      prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      prisma.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      prisma.mfaTrustedDevice.deleteMany({
        where: { userId: record.userId },
      }),
    ]);

    EmailService.sendSecurityAlertEmail({
      toEmail: record.user.email,
      displayName: record.user.displayName,
      userId: record.user.id,
      eventTitle: 'Your Password Was Reset',
      eventDetails: 'Your Nxt Work Suite password was reset via an email recovery link.',
    }).catch(() => {});

    return { success: true, userId: record.userId };
  }
}
