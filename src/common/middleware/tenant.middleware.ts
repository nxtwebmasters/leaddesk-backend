import { Request, Response, NextFunction } from 'express';
import { prisma } from '../prisma';
import { sendError } from '../response';
import { OrgRole } from '../../modules/organizations/organizations.types';
import {
  PermissionKey,
  resolveEffectivePermissions,
} from '../../modules/organizations/rbac.catalog';
import { orgParamMatches } from '../utils/org-scope-pure';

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    // ai_generated_code: Fail closed when tenant APIs omit x-org-id instead of falling back to another membership
    if (!requestedOrgId) {
      sendError(res, 'FORBIDDEN', 'Active organization context is required. Provide x-org-id.', 403);
      return;
    }

    if (!UUID_RE.test(requestedOrgId)) {
      sendError(res, 'FORBIDDEN', 'Invalid organization context identifier.', 403);
      return;
    }

    const membership = await prisma.orgMembership.findUnique({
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

    if (!membership || !membership.isActive) {
      sendError(res, 'FORBIDDEN', 'Access denied: you do not have active membership in the requested organization.', 403);
      return;
    }

    if (membership.organization?.status === 'SUSPENDED') {
      sendError(res, 'FORBIDDEN', 'This organization is suspended.', 403);
      return;
    }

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

    next();
  } catch (error) {
    // ai_generated_code: Fail closed on tenant context DB errors rather than swallowing them
    console.error('tenantContext error:', error);
    sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to resolve organization context.', 500);
  }
}

// ai_generated_code: Bind /orgs/:id routes to the verified tenant so URL org cannot target another organization
export function requireMatchingOrgParam(paramName = 'id') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const paramOrgId = typeof req.params[paramName] === 'string' ? req.params[paramName].trim() : '';
    if (!req.orgId || !req.orgMembership || !req.orgMembership.isActive) {
      sendError(res, 'FORBIDDEN', 'Active organization membership required.', 403);
      return;
    }
    if (!orgParamMatches(req.orgId, paramOrgId)) {
      sendError(res, 'FORBIDDEN', 'Organization URL does not match the active organization context.', 403);
      return;
    }
    next();
  };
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
