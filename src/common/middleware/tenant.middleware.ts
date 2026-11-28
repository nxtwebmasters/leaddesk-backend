import { Request, Response, NextFunction } from 'express';
import { prisma } from '../prisma';
import { sendError } from '../response';
import { OrgRole } from '../../modules/organizations/organizations.types';
import {
  PermissionKey,
  resolveEffectivePermissions,
} from '../../modules/organizations/rbac.catalog';

declare global {
  namespace Express {
    interface Request {
      orgId?: string;
      orgRole?: OrgRole;
      orgMembership?: any;
      effectivePermissions?: Set<PermissionKey>;
    }
  }
}

export async function tenantContext(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    return next();
  }

  const requestedOrgId = (req.headers['x-org-id'] as string) || (req.query.orgId as string);

  try {
    let membership: any = null;
    if (requestedOrgId) {
      membership = await prisma.orgMembership.findUnique({
        where: {
          orgId_userId: {
            orgId: requestedOrgId,
            userId,
          },
        },
        include: {
          organization: true,
        },
      });
    }

    if (!membership || !membership.isActive) {
      membership = await prisma.orgMembership.findFirst({
        where: { userId, isActive: true },
        orderBy: [{ joinedAt: 'asc' }],
        include: {
          organization: true,
        },
      });
    }

    if (membership) {
      const rolePolicy = await prisma.orgRolePolicy.findUnique({
        where: {
          orgId_role: {
            orgId: membership.orgId,
            role: membership.role,
          },
        },
      });

      const effective = resolveEffectivePermissions(
        membership.role as OrgRole,
        rolePolicy ? rolePolicy.permissions : null,
        membership.grantedPermissions,
        membership.revokedPermissions
      );

      req.orgId = membership.orgId;
      req.orgRole = membership.role as OrgRole;
      req.orgMembership = membership;
      req.effectivePermissions = new Set<PermissionKey>(effective);
    }

    next();
  } catch (error) {
    console.error('tenantContext error:', error);
    next();
  }
}

export function requireOrgRole(...allowedRoles: OrgRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.orgMembership || !req.orgRole) {
      sendError(res, 'FORBIDDEN', 'Organization membership required.', 403);
      return;
    }

    if (req.orgRole === OrgRole.OWNER || allowedRoles.includes(req.orgRole)) {
      return next();
    }

    sendError(
      res,
      'FORBIDDEN',
      `Insufficient permissions. Requires one of: ${allowedRoles.join(', ')}`,
      403
    );
  };
}

export function requirePermission(...requiredPermissions: PermissionKey[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user?.userId) {
      sendError(res, 'UNAUTHORIZED', 'Authentication required.', 401);
      return;
    }

    if (!req.orgMembership) {
      await new Promise<void>((resolve) => {
        tenantContext(req, res, () => resolve());
      });
    }

    if (!req.orgMembership || !req.orgRole) {
      sendError(res, 'FORBIDDEN', 'Active organization membership required.', 403);
      return;
    }

    if (req.orgRole === OrgRole.OWNER) {
      return next();
    }

    const perms = req.effectivePermissions;
    const hasAccess =
      !!perms && requiredPermissions.some((perm) => perms.has(perm));

    if (hasAccess) {
      return next();
    }

    sendError(
      res,
      'FORBIDDEN',
      `Access restricted: requires permission (${requiredPermissions.join(' or ')}).`,
      403
    );
  };
}
