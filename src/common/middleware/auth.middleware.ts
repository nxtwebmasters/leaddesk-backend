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
        select: {
          id: true,
          email: true,
          isActive: true,
          extensionTokenExpiresAt: true,
          extensionTokenScopes: true,
        },
      });

      if (!user || !user.isActive) {
        sendError(res, 'TOKEN_EXPIRED', 'Extension token is invalid or revoked.', 401);
        return;
      }

      // ai_generated_code: Enforce extension token expiration and allowed route scopes
      if (user.extensionTokenExpiresAt && user.extensionTokenExpiresAt < new Date()) {
        sendError(res, 'TOKEN_EXPIRED', 'Extension token has expired. Please regenerate it in Settings.', 401);
        return;
      }

      const scopes = user.extensionTokenScopes?.length
        ? user.extensionTokenScopes
        : ['capture:write', 'meetings:write', 'tasks:read'];
      const fullPath = `${req.baseUrl}${req.path}`;
      const isAllowedForExtension =
        fullPath.startsWith('/api/v1/inbox') ||
        fullPath.startsWith('/api/v1/meetings') ||
        fullPath.startsWith('/api/v1/tasks') ||
        fullPath.startsWith('/api/v1/notes') ||
        fullPath.startsWith('/api/v1/auth/me') ||
        fullPath.startsWith('/api/v1/orgs');

      if (!isAllowedForExtension) {
        sendError(res, 'FORBIDDEN', 'Extension tokens are restricted to capture, meetings, tasks, and notes endpoints.', 403);
        return;
      }

      (req as any).extensionScopes = scopes;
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

  req.user = {
    userId: payload.userId,
    email: payload.email,
    iat: payload.iat,
  };
  next();
}
