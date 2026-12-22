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

// ai_generated_code: Resolve and strictly verify active organization membership for the authenticated user
export async function tenantContext(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    return next();
  }

  const rawRequestedOrgId =
    (typeof req.headers['x-org-id'] === 'string' ? req.headers['x-org-id'].trim() : '') ||
    (typeof req.query.orgId === 'string' ? req.query.orgId.trim() : '');
  const requestedOrgId = rawRequestedOrgId || undefined;

  try {
    let membership: any = null;
    if (requestedOrgId) {
      // ai_generated_code: Reject invalid UUID format before querying Prisma UUID column
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(requestedOrgId)) {
        sendError(res, 'FORBIDDEN', 'Invalid organization context identifier.', 403);
        return;
      }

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

      // ai_generated_code: Strictly deny cross-tenant access instead of silently falling back to another organization
      if (!membership || !membership.isActive) {
        sendError(res, 'FORBIDDEN', 'Access denied: you do not have active membership in the requested organization.', 403);
        return;
      }
    } else {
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
    // ai_generated_code: Fail closed on tenant context DB errors rather than swallowing them
    console.error('tenantContext error:', error);
    sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to resolve organization context.', 500);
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
      // ai_generated_code: Run tenantContext and abort immediately if it already rejected the request
      let proceeded = false;
      await tenantContext(req, res, () => {
        proceeded = true;
      });
      if (!proceeded || res.headersSent) {
        return;
      }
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
