import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../common/prisma';
import { sendError } from '../../common/response';

export async function requireSuperAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    sendError(res, 'UNAUTHORIZED', 'Authentication required.', 401);
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isActive: true, platformRole: true, mfaEnabled: true, mfaVerifiedAt: true },
    });

    if (!user || !user.isActive || user.platformRole !== 'SUPER_ADMIN') {
      sendError(res, 'FORBIDDEN', 'Platform super admin access required.', 403);
      return;
    }

    // ai_generated_code: After MFA is enabled, a password-only session issued before enrollment cannot use platform APIs
    if (user.mfaEnabled) {
      const verifiedAtMs = user.mfaVerifiedAt ? user.mfaVerifiedAt.getTime() : 0;
      const issuedAtMs = req.user?.iat ? req.user.iat * 1000 : 0;
      if (!verifiedAtMs || issuedAtMs + 1000 < verifiedAtMs) {
        sendError(res, 'MFA_REQUIRED', 'Multi-factor authentication is required for platform access.', 403);
        return;
      }
    }

    next();
  } catch (error) {
    console.error('requireSuperAdmin error:', error);
    sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to verify platform access.', 500);
  }
}
