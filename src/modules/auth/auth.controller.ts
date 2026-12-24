import { Request, Response } from 'express';
import { z } from 'zod';
import { AuthService } from './auth.service';
import { EmailVerificationService } from './email-verification.service';
import { ACCOUNT_LOCKED, ACCOUNT_LOCKED_MESSAGE } from './account-lockout.service';
import { sendSuccess, sendError } from '../../common/response';
import { env } from '../../config/env';
import { prisma } from '../../common/prisma';
import { AuditService } from '../compliance/audit.service';

async function auditAuth(email: string, action: string, userId?: string | null) {
  const user = userId
    ? { id: userId }
    : await prisma.user.findUnique({ where: { email }, select: { id: true } });
  const membership = user
    ? await prisma.orgMembership.findFirst({
        where: { userId: user.id, isActive: true },
        select: { orgId: true },
      })
    : null;
  if (!membership) {
    if (user?.id) {
      const account = await prisma.user.findUnique({
        where: { id: user.id },
        select: { platformRole: true },
      });
      if (account?.platformRole === 'SUPER_ADMIN') {
        await prisma.platformAuditLog.create({
          data: {
            actorId: user.id,
            action,
            entityType: 'User',
            entityId: user.id,
            payload: { email },
          },
        });
      }
    }
    return;
  }
  await AuditService.logSafe({
    orgId: membership.orgId,
    userId: user?.id || null,
    action,
    entityType: 'User',
    entityId: user?.id || null,
    payload: { email },
  });
}

const loginSchema = z.object({
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
  verificationToken: z.string().trim().max(200).optional(),
});

const registerSchema = z.object({
  displayName: z.string().trim().min(2, 'Full name must be at least 2 characters'),
  email: z.string().trim().toLowerCase().email('Please enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters long'),
  timezone: z.string().optional(),
  inviteToken: z.string().trim().optional(),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please enter a valid email address'),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(10, 'Reset token is required'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters long'),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters long'),
});

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
};

export class AuthController {
  public static async login(req: Request, res: Response) {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid credentials supplied', 400, parseResult.error.errors);
    }

    const { email, password, verificationToken } = parseResult.data;
    try {
      const result = await AuthService.login(email, password, req.cookies?.mfaTrustToken, verificationToken);

      if (!result) {
        await auditAuth(email, 'LOGIN_FAILED');
        return sendError(res, 'INVALID_CREDENTIALS', 'Invalid email or password.', 401);
      }

      if (result.mfaRequired) {
        return sendSuccess(res, {
          mfaRequired: true,
          mfaEnrollmentRequired: result.mfaEnrollmentRequired,
          mfaChallengeToken: result.mfaChallengeToken,
          methods: result.mfaEnrollmentRequired ? ['totp_setup'] : ['totp', 'backup_code'],
          rememberDeviceAllowed: result.rememberDeviceAllowed,
          rememberDeviceDays: result.rememberDeviceDays,
        });
      }

      res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);
      await auditAuth(email, 'LOGIN_SUCCESS', result.user.id);

      return sendSuccess(res, {
        user: result.user,
        accessToken: result.accessToken,
      });
    } catch (err: any) {
      if (err.message?.startsWith('SSO_ENFORCED:')) {
        const orgName = err.message.replace('SSO_ENFORCED:', '');
        return sendError(
          res,
          'SSO_ENFORCED',
          `Enterprise Single Sign-On is required for ${orgName}. Please authenticate via your company's SSO portal.`,
          403
        );
      }
      if (err.message === 'ACCOUNT_DEACTIVATED') {
        return sendError(
          res,
          'ACCOUNT_DEACTIVATED',
          'Your account has been deactivated. Please contact your Enterprise Administrator.',
          403
        );
      }
      if (err.message === ACCOUNT_LOCKED) {
        await auditAuth(email, 'LOGIN_BLOCKED_LOCKED');
        return sendError(res, ACCOUNT_LOCKED, ACCOUNT_LOCKED_MESSAGE, 429);
      }
      if (err.message === 'EMAIL_NOT_VERIFIED') {
        return sendError(
          res,
          'EMAIL_NOT_VERIFIED',
          verificationToken
            ? 'This confirmation link is invalid or has expired. Request a new one to continue.'
            : 'Confirm your email address first. Open the link we sent you, then sign in.',
          403
        );
      }
      throw err;
    }
  }

  public static async register(req: Request, res: Response) {
    const parseResult = registerSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parseResult.error.errors[0]?.message || 'Invalid registration details',
        400,
        parseResult.error.errors
      );
    }

    const { displayName, email, password, timezone, inviteToken } = parseResult.data;
    try {
      const result = await AuthService.register(displayName, email, password, timezone, inviteToken);
      if ('verificationRequired' in result) {
        return sendSuccess(res, result, undefined, 201);
      }
      res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);
      return sendSuccess(
        res,
        {
          user: result.user,
          accessToken: result.accessToken,
        },
        undefined,
        201
      );
    } catch (err: any) {
      if (err.message === 'Email already registered') {
        return sendError(res, 'CONFLICT', 'An account with this email already exists.', 409);
      }
      return sendError(res, 'INTERNAL_ERROR', 'Registration failed. Please try again.', 500);
    }
  }

  public static async refresh(req: Request, res: Response) {
    const rawRefreshToken = req.cookies?.refreshToken || req.body?.refreshToken;

    if (!rawRefreshToken) {
      return sendError(res, 'UNAUTHORIZED', 'No refresh token provided.', 401);
    }

    const result = await AuthService.refresh(rawRefreshToken);
    if (!result) {
      res.clearCookie('refreshToken', { path: '/' });
      return sendError(res, 'TOKEN_EXPIRED', 'Refresh token is expired or revoked. Please log in again.', 401);
    }

    res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);

    return sendSuccess(res, {
      accessToken: result.accessToken,
    });
  }

  public static async logout(req: Request, res: Response) {
    const rawRefreshToken = req.cookies?.refreshToken || req.body?.refreshToken;
    if (rawRefreshToken) {
      await AuthService.logout(rawRefreshToken);
    }

    res.clearCookie('refreshToken', { path: '/' });
    return sendSuccess(res, { message: 'Logged out successfully.' });
  }

  public static async getProfile(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const user = await AuthService.getProfile(req.user.userId);
    if (!user) {
      return sendError(res, 'USER_NOT_FOUND', 'User profile not found.', 404);
    }

    return sendSuccess(res, { user });
  }

  public static async changePassword(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const parseResult = changePasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid password parameters.', 400, parseResult.error.errors);
    }

    const { currentPassword, newPassword } = parseResult.data;
    const result = await AuthService.changePassword(req.user.userId, currentPassword, newPassword);

    if (!result.success) {
      return sendError(res, result.code || 'BAD_REQUEST', result.message || 'Could not change password.', 400);
    }

    res.clearCookie('refreshToken', { path: '/' });
    return sendSuccess(res, { message: 'Password updated successfully. Please log in with your new password.' });
  }

  public static async resendVerification(req: Request, res: Response) {
    const parseResult = forgotPasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Please enter a valid email address', 400);
    }
    await EmailVerificationService.resend(parseResult.data.email);
    return sendSuccess(res, {
      message: 'If this account still needs confirmation, a new link has been sent.',
    });
  }

  public static async forgotPassword(req: Request, res: Response) {
    const parseResult = forgotPasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parseResult.error.errors[0]?.message || 'Please enter a valid email address',
        400
      );
    }

    await AuthService.requestPasswordReset(parseResult.data.email);
    return sendSuccess(res, {
      message:
        'If an account exists for that email address, password reset instructions have been sent.',
    });
  }

  public static async resetPassword(req: Request, res: Response) {
    const parseResult = resetPasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parseResult.error.errors[0]?.message || 'Invalid password reset payload',
        400
      );
    }

    const result = await AuthService.resetPassword(parseResult.data.token, parseResult.data.newPassword);
    if (!result.success) {
      return sendError(res, result.code || 'BAD_REQUEST', result.message || 'Invalid or expired reset token', 400);
    }
    if ((result as any).userId) {
      await auditAuth('', 'PASSWORD_RESET', (result as any).userId);
    }

    return sendSuccess(res, {
      message: 'Password reset successfully. You can now sign in with your new password.',
    });
  }

  public static async getExtensionTokenStatus(req: Request, res: Response) {
    const userId = req.user!.userId;
    const { prisma } = await import('../../common/prisma');
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { extensionTokenPrefix: true, extensionTokenHash: true },
    });
    return sendSuccess(res, {
      configured: Boolean(user?.extensionTokenHash),
      prefix: user?.extensionTokenPrefix || null,
    });
  }

  public static async generateExtensionToken(req: Request, res: Response) {
    const userId = req.user!.userId;
    const crypto = await import('crypto');
    const { prisma } = await import('../../common/prisma');
    const rawToken = `ldext_${crypto.randomBytes(24).toString('hex')}`;
    const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const prefix = `${rawToken.slice(0, 12)}...${rawToken.slice(-4)}`;

    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    await prisma.user.update({
      where: { id: userId },
      data: {
        extensionTokenHash: hash,
        extensionTokenPrefix: prefix,
        extensionTokenExpiresAt: expiresAt,
        extensionTokenScopes: ['capture:write', 'meetings:write', 'tasks:read'],
      },
    });

    const memberships = await prisma.orgMembership.findMany({
      where: { userId, isActive: true },
      include: { organization: { select: { id: true, name: true, slug: true } } },
    });

    return sendSuccess(res, {
      token: rawToken,
      prefix,
      expiresAt: expiresAt.toISOString(),
      scopes: ['capture:write', 'meetings:write', 'tasks:read'],
      organizations: memberships.map((m) => m.organization),
    });
  }

  public static async revokeExtensionToken(req: Request, res: Response) {
    const userId = req.user!.userId;
    const { prisma } = await import('../../common/prisma');
    await prisma.user.update({
      where: { id: userId },
      data: { extensionTokenHash: null, extensionTokenPrefix: null },
    });
    return sendSuccess(res, { revoked: true });
  }
}
