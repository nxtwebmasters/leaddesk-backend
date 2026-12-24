import { Request, Response } from 'express';
import { z } from 'zod';
import { MfaService } from './mfa.service';
import { TokenService } from '../token.service';
import { AuthService } from '../auth.service';
import { ACCOUNT_LOCKED, ACCOUNT_LOCKED_MESSAGE } from '../account-lockout.service';
import { sendSuccess, sendError } from '../../../common/response';
import { env } from '../../../config/env';
import { prisma } from '../../../common/prisma';
import { AuditService } from '../../compliance/audit.service';

async function auditMfa(userId: string, action: string) {
  const membership = await prisma.orgMembership.findFirst({
    where: { userId, isActive: true },
    select: { orgId: true },
  });
  if (!membership) {
    const account = await prisma.user.findUnique({
      where: { id: userId },
      select: { platformRole: true },
    });
    if (account?.platformRole === 'SUPER_ADMIN') {
      await prisma.platformAuditLog.create({
        data: {
          actorId: userId,
          action,
          entityType: 'User',
          entityId: userId,
        },
      });
    }
    return;
  }
  await AuditService.logSafe({
    orgId: membership.orgId,
    userId,
    action,
    entityType: 'User',
    entityId: userId,
  });
}

const MFA_TRUST_COOKIE = 'mfaTrustToken';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

const verifyCodeSchema = z.object({
  code: z.string().trim().min(6, 'Verification code is required').max(32),
  mfaChallengeToken: z.string().optional(),
  rememberDevice: z.boolean().optional(),
  rememberDays: z.number().int().min(1).max(90).optional(),
});

const verifyLoginSchema = z.object({
  mfaChallengeToken: z.string().min(1, 'MFA challenge token is required'),
  code: z.string().trim().min(6, 'Verification or backup code is required').max(32),
  rememberDevice: z.boolean().optional(),
  rememberDays: z.number().int().min(1).max(90).optional(),
});

const passwordAndCodeSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  code: z.string().trim().min(6, 'Verification code is required').max(32),
});

const setupReauthSchema = z.object({
  currentPassword: z.string().optional(),
  code: z.string().trim().max(32).optional(),
});

function sendMfaError(res: Response, err: any, fallback: string) {
  if (err.message === ACCOUNT_LOCKED) return sendError(res, ACCOUNT_LOCKED, ACCOUNT_LOCKED_MESSAGE, 429);
  return sendError(res, 'BAD_REQUEST', err.message || fallback, 400);
}

function resolveSetupIdentity(req: Request): {
  userId: string;
  isForcedEnrollment: boolean;
} | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const payload = TokenService.verifyAccessToken(authHeader.split(' ')[1]);
    if (payload) {
      return { userId: payload.userId, isForcedEnrollment: false };
    }
  }

  const challengeToken = req.body?.mfaChallengeToken;
  if (typeof challengeToken === 'string' && challengeToken.length > 0) {
    const payload = TokenService.verifyMfaChallengeToken(challengeToken, 'mfa_enroll');
    if (payload) {
      return { userId: payload.userId, isForcedEnrollment: true };
    }
  }

  return null;
}

async function applyTrustedDeviceCookieIfRequested(
  req: Request,
  res: Response,
  userId: string,
  rememberDevice?: boolean,
  rememberDays?: number
) {
  if (!rememberDevice) return null;
  const trusted = await MfaService.createTrustedDevice(
    userId,
    rememberDays,
    req.get('user-agent'),
    req.ip
  );
  if (!trusted) return null;

  res.cookie(MFA_TRUST_COOKIE, trusted.rawToken, {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    expires: trusted.expiresAt,
  });
  return trusted;
}

export class MfaController {
  public static async getStatus(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    try {
      const status = await MfaService.getStatus(req.user.userId, req.cookies?.[MFA_TRUST_COOKIE]);
      return sendSuccess(res, status);
    } catch (err: any) {
      return sendError(res, 'NOT_FOUND', err.message || 'User not found.', 404);
    }
  }

  public static async initiateSetup(req: Request, res: Response) {
    const identity = resolveSetupIdentity(req);
    if (!identity) {
      return sendError(res, 'UNAUTHORIZED', 'Valid session or MFA enrollment token required.', 401);
    }

    const reauth = setupReauthSchema.safeParse(req.body ?? {});
    if (!reauth.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid password or verification code.', 400);
    }

    try {
      const result = await MfaService.initiateSetup(identity.userId, {
        forcedEnrollment: identity.isForcedEnrollment,
        ...reauth.data,
      });
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendMfaError(res, err, 'Failed to initiate MFA setup.');
    }
  }

  public static async verifySetup(req: Request, res: Response) {
    const identity = resolveSetupIdentity(req);
    if (!identity) {
      return sendError(res, 'UNAUTHORIZED', 'Valid session or MFA enrollment token required.', 401);
    }

    const parsed = verifyCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parsed.error.errors[0]?.message || 'Invalid verification code.',
        400
      );
    }

    try {
      const result = await MfaService.confirmSetup(
        identity.userId,
        parsed.data.code,
        identity.isForcedEnrollment
      );
      await auditMfa(identity.userId, 'MFA_ENABLED');

      if (identity.isForcedEnrollment) {
        const session = await AuthService.completeMfaLogin(identity.userId);
        if (!session) {
          return sendError(res, 'UNAUTHORIZED', 'Account unavailable.', 401);
        }
        res.cookie('refreshToken', session.refreshToken, COOKIE_OPTIONS);
        const trusted = await applyTrustedDeviceCookieIfRequested(
          req,
          res,
          identity.userId,
          parsed.data.rememberDevice,
          parsed.data.rememberDays
        );
        return sendSuccess(res, {
          ...result,
          user: session.user,
          accessToken: session.accessToken,
          deviceRememberedDays: trusted?.days ?? 0,
        });
      }

      return sendSuccess(res, result);
    } catch (err: any) {
      return sendMfaError(res, err, 'Failed to verify MFA setup.');
    }
  }

  public static async verifyLogin(req: Request, res: Response) {
    const parsed = verifyLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parsed.error.errors[0]?.message || 'Invalid MFA verification payload.',
        400
      );
    }

    const challenge = TokenService.verifyMfaChallengeToken(
      parsed.data.mfaChallengeToken,
      'mfa_verify'
    );
    if (!challenge) {
      return sendError(
        res,
        'MFA_CHALLENGE_EXPIRED',
        'MFA verification session has expired. Please sign in again.',
        401
      );
    }

    try {
      const verification = await MfaService.verifyUserSecondFactor(
        challenge.userId,
        parsed.data.code
      );
      const session = await AuthService.completeMfaLogin(challenge.userId);
      if (!session) {
        return sendError(res, 'UNAUTHORIZED', 'User not found.', 401);
      }

      res.cookie('refreshToken', session.refreshToken, COOKIE_OPTIONS);
      const trusted = await applyTrustedDeviceCookieIfRequested(
        req,
        res,
        challenge.userId,
        parsed.data.rememberDevice,
        parsed.data.rememberDays
      );

      return sendSuccess(res, {
        user: session.user,
        accessToken: session.accessToken,
        method: verification.method,
        backupCodesRemaining: verification.backupCodesRemaining,
        deviceRememberedDays: trusted?.days ?? 0,
      });
    } catch (err: any) {
      if (err.message === ACCOUNT_LOCKED) return sendMfaError(res, err, 'Invalid MFA code.');
      const status = err.message === 'ACCOUNT_DEACTIVATED' ? 403 : 401;
      const code = err.message === 'ACCOUNT_DEACTIVATED' ? 'ACCOUNT_DEACTIVATED' : 'INVALID_MFA_CODE';
      const message =
        err.message === 'ACCOUNT_DEACTIVATED'
          ? 'Your account has been deactivated. Please contact your Enterprise Administrator.'
          : err.message || 'Invalid MFA code.';
      return sendError(res, code, message, status);
    }
  }

  public static async regenerateBackupCodes(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const parsed = passwordAndCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parsed.error.errors[0]?.message || 'Password and authenticator code are required.',
        400
      );
    }

    try {
      const result = await MfaService.regenerateBackupCodes(
        req.user.userId,
        parsed.data.currentPassword,
        parsed.data.code
      );
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendMfaError(res, err, 'Failed to regenerate backup codes.');
    }
  }

  public static async disable(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const parsed = passwordAndCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parsed.error.errors[0]?.message || 'Password and verification code are required.',
        400
      );
    }

    try {
      const result = await MfaService.disableMfa(
        req.user.userId,
        parsed.data.currentPassword,
        parsed.data.code
      );
      await auditMfa(req.user.userId, 'MFA_DISABLED');
      res.clearCookie(MFA_TRUST_COOKIE, { path: '/' });
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendMfaError(res, err, 'Failed to disable MFA.');
    }
  }

  public static async revokeTrustedDevice(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    try {
      const { revokedCurrent } = await MfaService.revokeTrustedDevice(
        req.user.userId,
        req.params.id,
        req.cookies?.[MFA_TRUST_COOKIE]
      );
      if (revokedCurrent) {
        res.clearCookie(MFA_TRUST_COOKIE, { path: '/' });
      }
      return sendSuccess(res, { revoked: true, revokedCurrent });
    } catch (err: any) {
      return sendError(res, 'NOT_FOUND', err.message || 'Trusted device not found.', 404);
    }
  }

  public static async revokeAllTrustedDevices(req: Request, res: Response) {
    if (!req.user) {
      return sendError(res, 'UNAUTHORIZED', 'Not authenticated.', 401);
    }

    await MfaService.revokeAllTrustedDevices(req.user.userId);
    res.clearCookie(MFA_TRUST_COOKIE, { path: '/' });
    return sendSuccess(res, { revokedAll: true });
  }
}
