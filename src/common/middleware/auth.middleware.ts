import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { TokenService } from '../../modules/auth/token.service';
import { prisma } from '../prisma';
import { sendError } from '../response';

export async function authenticateJwt(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  const extHeader = req.headers['x-extension-token'] as string | undefined;

  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;
  const rawExtToken = extHeader || (bearerToken?.startsWith('ldext_') ? bearerToken : undefined);

  if (rawExtToken) {
    try {
      const hash = crypto.createHash('sha256').update(rawExtToken.trim()).digest('hex');
      const user = await prisma.user.findUnique({
        where: { extensionTokenHash: hash },
        select: { id: true, email: true, isActive: true },
      });

      if (!user || !user.isActive) {
        sendError(res, 'TOKEN_EXPIRED', 'Extension token is invalid or revoked.', 401);
        return;
      }

      req.user = { userId: user.id, email: user.email };
      next();
      return;
    } catch {
      sendError(res, 'UNAUTHORIZED', 'Failed to validate extension token.', 401);
      return;
    }
  }

  if (!bearerToken) {
    sendError(res, 'UNAUTHORIZED', 'Authentication token is required.', 401);
    return;
  }

  const payload = TokenService.verifyAccessToken(bearerToken);

  if (!payload) {
    sendError(res, 'TOKEN_EXPIRED', 'Authentication token is invalid or expired.', 401);
    return;
  }

  req.user = payload;
  next();
}
