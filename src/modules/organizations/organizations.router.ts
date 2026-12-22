import { Router } from 'express';
import { OrganizationsController } from './organizations.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { tenantContext, requirePermission } from '../../common/middleware/tenant.middleware';

export const organizationsRouter = Router();

// Public invitation preview (before auth so new/unauthenticated invitees can inspect invite link)
organizationsRouter.get('/invitations/preview/:token', OrganizationsController.previewInvitation);

organizationsRouter.use(authenticateJwt);

// User Organizations
organizationsRouter.get('/my', OrganizationsController.getMyOrganizations);
organizationsRouter.post('/', OrganizationsController.createOrganization);
organizationsRouter.post('/invitations/accept', OrganizationsController.acceptInvitation);

// Organization Specific
organizationsRouter.get('/:id', tenantContext, OrganizationsController.getOrganizationDetails);
organizationsRouter.patch(
  '/:id',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.updateOrganization
);

// Workspaces & Teams
organizationsRouter.post(
  '/:id/workspaces',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.createWorkspace
);

organizationsRouter.post(
  '/:id/teams',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.createTeam
);

// Member Invites & RBAC Management
organizationsRouter.post(
  '/:id/invitations',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  OrganizationsController.inviteMember
);

organizationsRouter.post(
  '/:id/invitations/:inviteId/resend',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  OrganizationsController.resendInvitation
);

organizationsRouter.delete(
  '/:id/invitations/:inviteId',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  OrganizationsController.revokeInvitation
);

// Centralized Enterprise Email / SMTP Configuration
organizationsRouter.get(
  '/:id/email',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.getEmailConfig
);
organizationsRouter.put(
  '/:id/email',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.updateEmailConfig
);
organizationsRouter.post(
  '/:id/email/test',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.testEmailConfig
);
organizationsRouter.get(
  '/:id/email/logs',
  tenantContext,
  requirePermission('org:settings'),
  OrganizationsController.getEmailLogs
);

organizationsRouter.patch(
  '/:id/members/:memberId',
  tenantContext,
  requirePermission('rbac:manage'),
  OrganizationsController.updateMember
);

organizationsRouter.delete(
  '/:id/members/:memberId',
  tenantContext,
  requirePermission('rbac:manage'),
  OrganizationsController.removeMember
);

// Role Definitions & Component Permission Matrix
organizationsRouter.get(
  '/:id/rbac',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  OrganizationsController.getRbacMatrix
);
organizationsRouter.put(
  '/:id/rbac/roles/:role',
  tenantContext,
  requirePermission('rbac:manage'),
  OrganizationsController.updateRolePolicy
);
organizationsRouter.post(
  '/:id/rbac/roles/:role/reset',
  tenantContext,
  requirePermission('rbac:manage'),
  OrganizationsController.resetRolePolicy
);

// Visual Hierarchy Tree
organizationsRouter.get(
  '/:id/hierarchy',
  tenantContext,
  requirePermission('hierarchy:view'),
  OrganizationsController.getHierarchyTree
);

// Enterprise SSO & SCIM Configuration
organizationsRouter.get(
  '/:id/sso',
  tenantContext,
  requirePermission('sso:manage'),
  OrganizationsController.getSsoConfig
);
organizationsRouter.patch(
  '/:id/sso',
  tenantContext,
  requirePermission('sso:manage'),
  OrganizationsController.updateSsoConfig
);
organizationsRouter.post(
  '/:id/domain/start-verification',
  tenantContext,
  requirePermission('sso:manage', 'org:settings'),
  OrganizationsController.startDomainVerification
);
organizationsRouter.post(
  '/:id/domain/verify',
  tenantContext,
  requirePermission('sso:manage', 'org:settings'),
  OrganizationsController.verifyDomainDns
);
organizationsRouter.post(
  '/:id/scim/token',
  tenantContext,
  requirePermission('sso:manage'),
  OrganizationsController.generateScimToken
);
organizationsRouter.delete(
  '/:id/scim/token',
  tenantContext,
  requirePermission('sso:manage'),
  OrganizationsController.revokeScimToken
);
