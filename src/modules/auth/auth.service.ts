import bcrypt from 'bcryptjs';
import { prisma } from '../../common/prisma';
import { TokenService } from './token.service';
import { MfaService } from './mfa/mfa.service';

export class AuthService {
  private static async issueSessionTokens(user: {
    id: string;
    email: string;
    displayName: string;
    timezone: string;
    mfaEnabled: boolean;
    createdAt: Date;
  }) {
    const payload = { userId: user.id, email: user.email };
    const accessToken = TokenService.signAccessToken(payload);
    const { rawToken, tokenHash, expiresAt } = TokenService.generateRefreshToken();

    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash,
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
        createdAt: user.createdAt,
      },
      accessToken,
      refreshToken: rawToken,
    };
  }

  public static async login(email: string, password: string, mfaTrustToken?: string) {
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
      const enforcingOrg = await prisma.organization.findFirst({
        where: {
          OR: [{ domain }, { allowedDomains: { has: domain } }],
          ssoEnabled: true,
          enforceSso: true,
        },
      });
      if (enforcingOrg) {
        throw new Error(`SSO_ENFORCED:${enforcingOrg.name}`);
      }
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return null;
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

  public static async register(displayName: string, email: string, password: string, timezone?: string) {
    const normalizedEmail = email.toLowerCase().trim();
    const existing = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existing) {
      throw new Error('Email already registered');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const user = await prisma.user.create({
      data: {
        displayName: displayName.trim(),
        email: normalizedEmail,
        passwordHash,
        timezone: timezone || 'Asia/Karachi',
      },
    });

    // Auto-provision default organization, workspace, and team
    try {
      const orgSlug = `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${user.id.slice(0, 6)}`;
      const org = await prisma.organization.create({
        data: {
          name: `${displayName.trim()}'s Organization`,
          slug: orgSlug,
          domain: normalizedEmail.split('@')[1] || null,
        },
      });

      const workspace = await prisma.workspace.create({
        data: {
          name: 'Core Engineering',
          slug: 'core-eng',
          description: 'Primary engineering and operations workspace',
          orgId: org.id,
        },
      });

      await prisma.team.create({
        data: {
          name: 'Platform Pod',
          description: 'Foundational platform and architecture squad',
          workspaceId: workspace.id,
          leadUserId: user.id,
        },
      });

      await prisma.orgMembership.create({
        data: {
          orgId: org.id,
          userId: user.id,
          role: 'OWNER',
          title: 'Engineering Lead',
          department: 'Engineering',
        },
      });
    } catch (e) {
      console.error('Failed to auto-provision organization:', e);
    }

    return this.issueSessionTokens(user);
  }

  public static async refresh(rawRefreshToken: string) {
    const tokenHash = TokenService.hashToken(rawRefreshToken);

    const tokenRecord = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!tokenRecord) {
      return null;
    }

    // Check revocation and expiration
    if (tokenRecord.revokedAt || tokenRecord.expiresAt < new Date()) {
      return null;
    }

    // Token rotation: Revoke old token and create a new one
    const { rawToken: newRawToken, tokenHash: newTokenHash, expiresAt } =
      TokenService.generateRefreshToken();

    await prisma.$transaction([
      prisma.refreshToken.update({
        where: { id: tokenRecord.id },
        data: { revokedAt: new Date() },
      }),
      prisma.refreshToken.create({
        data: {
          userId: tokenRecord.userId,
          tokenHash: newTokenHash,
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

    return { success: true };
  }
}
