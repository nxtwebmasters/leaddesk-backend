import { Router } from 'express';
import { OrganizationsController } from './organizations.controller';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { tenantContext, requirePermission, requireMatchingOrgParam } from '../../common/middleware/tenant.middleware';

export const organizationsRouter = Router();

// Public invitation preview (before auth so new/unauthenticated invitees can inspect invite link)
organizationsRouter.get('/invitations/preview/:token', OrganizationsController.previewInvitation);

organizationsRouter.use(authenticateJwt);

// User Organizations
organizationsRouter.get('/my', OrganizationsController.getMyOrganizations);
organizationsRouter.post('/', OrganizationsController.createOrganization);
organizationsRouter.post('/invitations/accept', OrganizationsController.acceptInvitation);

const bindOrg = [tenantContext, requireMatchingOrgParam('id')];

// Organization Specific
organizationsRouter.get('/:id', ...bindOrg, OrganizationsController.getOrganizationDetails);
organizationsRouter.patch(
  '/:id',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.updateOrganization
);

// Workspaces & Teams
organizationsRouter.post(
  '/:id/workspaces',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.createWorkspace
);

organizationsRouter.post(
  '/:id/teams',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.createTeam
);

// Member Invites & RBAC Management
organizationsRouter.post(
  '/:id/invitations',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.inviteMember
);

organizationsRouter.post(
  '/:id/invitations/:inviteId/resend',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.resendInvitation
);

organizationsRouter.delete(
  '/:id/invitations/:inviteId',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.revokeInvitation
);

// Centralized Enterprise Email / SMTP Configuration
organizationsRouter.get(
  '/:id/email',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.getEmailConfig
);
organizationsRouter.put(
  '/:id/email',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.updateEmailConfig
);
organizationsRouter.post(
  '/:id/email/test',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.testEmailConfig
);
organizationsRouter.get(
  '/:id/email/logs',
  tenantContext,
  requirePermission('org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.getEmailLogs
);

organizationsRouter.patch(
  '/:id/members/:memberId',
  tenantContext,
  requirePermission('rbac:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.updateMember
);

organizationsRouter.delete(
  '/:id/members/:memberId',
  tenantContext,
  requirePermission('rbac:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.removeMember
);

// Role Definitions & Component Permission Matrix
organizationsRouter.get(
  '/:id/rbac',
  tenantContext,
  requirePermission('rbac:manage', 'org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.getRbacMatrix
);
organizationsRouter.put(
  '/:id/rbac/roles/:role',
  tenantContext,
  requirePermission('rbac:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.updateRolePolicy
);
organizationsRouter.post(
  '/:id/rbac/roles/:role/reset',
  tenantContext,
  requirePermission('rbac:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.resetRolePolicy
);

// Visual Hierarchy Tree
organizationsRouter.get(
  '/:id/hierarchy',
  tenantContext,
  requirePermission('hierarchy:view'),
  requireMatchingOrgParam('id'),
  OrganizationsController.getHierarchyTree
);

// Enterprise SSO & SCIM Configuration
organizationsRouter.get(
  '/:id/sso',
  tenantContext,
  requirePermission('sso:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.getSsoConfig
);
organizationsRouter.patch(
  '/:id/sso',
  tenantContext,
  requirePermission('sso:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.updateSsoConfig
);
organizationsRouter.post(
  '/:id/domain/start-verification',
  tenantContext,
  requirePermission('sso:manage', 'org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.startDomainVerification
);
organizationsRouter.post(
  '/:id/domain/verify',
  tenantContext,
  requirePermission('sso:manage', 'org:settings'),
  requireMatchingOrgParam('id'),
  OrganizationsController.verifyDomainDns
);
organizationsRouter.post(
  '/:id/scim/token',
  tenantContext,
  requirePermission('sso:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.generateScimToken
);
organizationsRouter.delete(
  '/:id/scim/token',
  tenantContext,
  requirePermission('sso:manage'),
  requireMatchingOrgParam('id'),
  OrganizationsController.revokeScimToken
);
