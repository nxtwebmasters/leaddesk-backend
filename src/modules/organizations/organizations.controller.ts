import { Request, Response } from 'express';
import { OrganizationsService } from './organizations.service';
import {
  CreateOrgSchema,
  UpdateOrgSchema,
  CreateWorkspaceSchema,
  CreateTeamSchema,
  InviteMemberSchema,
  AcceptInviteSchema,
  UpdateMemberRoleSchema,
  UpdateRolePolicySchema,
  OrgRoleEnum,
} from './organizations.types';
import { updateSsoConfigSchema } from '../auth/sso/sso.types';
import { EmailService } from '../email/email.service';
import { TestOrgEmailSchema, UpdateOrgEmailConfigSchema } from '../email/email.types';
import { sendSuccess, sendError } from '../../common/response';
import { AuditService } from '../compliance/audit.service';

export class OrganizationsController {
  static async createOrganization(req: Request, res: Response) {
    try {
      const parsed = CreateOrgSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const userId = (req as any).user.userId;
      const result = await OrganizationsService.createOrganization(userId, parsed.data);
      return sendSuccess(res, result, undefined, 201);
    } catch (error: any) {
      console.error('createOrganization error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to create organization', 500);
    }
  }

  static async getMyOrganizations(req: Request, res: Response) {
    try {
      const userId = (req as any).user.userId;
      const orgs = await OrganizationsService.getMyOrganizations(userId);
      return sendSuccess(res, { organizations: orgs });
    } catch (error: any) {
      console.error('getMyOrganizations error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to fetch organizations', 500);
    }
  }

  static async getOrganizationDetails(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const org = await OrganizationsService.getOrganizationDetails(orgId);
      return sendSuccess(res, { organization: org });
    } catch (error: any) {
      console.error('getOrganizationDetails error:', error);
      return sendError(res, 'NOT_FOUND', error.message || 'Organization not found', 404);
    }
  }

  static async updateOrganization(req: Request, res: Response) {
    try {
      const parsed = UpdateOrgSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const orgId = req.params.id;
      const updated = await OrganizationsService.updateOrganization(orgId, parsed.data);
      return sendSuccess(res, { organization: updated });
    } catch (error: any) {
      console.error('updateOrganization error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to update organization', 500);
    }
  }

  static async createWorkspace(req: Request, res: Response) {
    try {
      const parsed = CreateWorkspaceSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const orgId = req.params.id;
      const workspace = await OrganizationsService.createWorkspace(orgId, parsed.data);
      return sendSuccess(res, { workspace }, undefined, 201);
    } catch (error: any) {
      console.error('createWorkspace error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to create workspace', 500);
    }
  }

  static async createTeam(req: Request, res: Response) {
    try {
      const parsed = CreateTeamSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const orgId = req.orgId || req.params.id;
      const team = await OrganizationsService.createTeam(orgId, parsed.data.workspaceId, parsed.data);
      return sendSuccess(res, { team }, undefined, 201);
    } catch (error: any) {
      console.error('createTeam error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to create team', 500);
    }
  }

  static async inviteMember(req: Request, res: Response) {
    try {
      const parsed = InviteMemberSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const orgId = req.params.id;
      const invitedById = (req as any).user.userId;
      const invitation = await OrganizationsService.inviteMember(orgId, invitedById, parsed.data);
      return sendSuccess(res, { invitation }, undefined, 201);
    } catch (error: any) {
      console.error('inviteMember error:', error);
      if (error.message.includes('already a member')) {
        return sendError(res, 'CONFLICT', error.message, 409);
      }
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to send invitation', 500);
    }
  }

  static async acceptInvitation(req: Request, res: Response) {
    try {
      const parsed = AcceptInviteSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const userId = (req as any).user.userId;
      const membership = await OrganizationsService.acceptInvitation(userId, parsed.data.token);
      return sendSuccess(res, { membership });
    } catch (error: any) {
      console.error('acceptInvitation error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to accept invitation', 400);
    }
  }

  static async updateMember(req: Request, res: Response) {
    try {
      const parsed = UpdateMemberRoleSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const { id: orgId, memberId } = req.params;
      const actorRole = req.orgRole!;
      const updated = await OrganizationsService.updateMember(orgId, memberId, actorRole, parsed.data);
      return sendSuccess(res, { member: updated });
    } catch (error: any) {
      console.error('updateMember error:', error);
      const status = error.message?.includes('Only an Organization Owner') ? 403 : 400;
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update member', status);
    }
  }

  static async getRbacMatrix(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const matrix = await OrganizationsService.getRbacMatrix(orgId);
      return sendSuccess(res, matrix);
    } catch (error: any) {
      console.error('getRbacMatrix error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load RBAC matrix', 500);
    }
  }

  static async updateRolePolicy(req: Request, res: Response) {
    try {
      const roleParsed = OrgRoleEnum.safeParse(req.params.role);
      if (!roleParsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid role specified', 400);
      }

      const parsed = UpdateRolePolicySchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid policy input', 400);
      }

      const updated = await OrganizationsService.updateRolePolicy(
        req.params.id,
        roleParsed.data,
        parsed.data
      );
      return sendSuccess(res, { rolePolicy: updated });
    } catch (error: any) {
      console.error('updateRolePolicy error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update role policy', 400);
    }
  }

  static async resetRolePolicy(req: Request, res: Response) {
    try {
      const roleParsed = OrgRoleEnum.safeParse(req.params.role);
      if (!roleParsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid role specified', 400);
      }

      const reset = await OrganizationsService.resetRolePolicy(req.params.id, roleParsed.data);
      return sendSuccess(res, { rolePolicy: reset });
    } catch (error: any) {
      console.error('resetRolePolicy error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to reset role policy', 400);
    }
  }

  static async removeMember(req: Request, res: Response) {
    try {
      const { id: orgId, memberId } = req.params;
      await OrganizationsService.removeMember(orgId, memberId);
      return sendSuccess(res, { message: 'Member removed successfully' });
    } catch (error: any) {
      console.error('removeMember error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to remove member', 400);
    }
  }

  static async getHierarchyTree(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const tree = await OrganizationsService.getHierarchyTree(orgId);
      return sendSuccess(res, { hierarchy: tree });
    } catch (error: any) {
      console.error('getHierarchyTree error:', error);
      return sendError(res, 'NOT_FOUND', error.message || 'Organization not found', 404);
    }
  }

  static async getSsoConfig(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const hostUrl = `${req.protocol}://${req.get('host')}`;
      const config = await OrganizationsService.getSsoConfig(orgId, hostUrl);
      return sendSuccess(res, config);
    } catch (error: any) {
      console.error('getSsoConfig error:', error);
      return sendError(res, 'NOT_FOUND', error.message || 'Failed to load SSO configuration', 404);
    }
  }

  static async updateSsoConfig(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const parsed = updateSsoConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid SSO configuration', 400);
      }
      const updated = await OrganizationsService.updateSsoConfig(orgId, parsed.data);
      return sendSuccess(res, updated);
    } catch (error: any) {
      console.error('updateSsoConfig error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update SSO configuration', 400);
    }
  }

  // ai_generated_code: Start DNS TXT domain verification for SSO lockout eligibility
  static async startDomainVerification(req: Request, res: Response) {
    try {
      const result = await OrganizationsService.startDomainVerification(req.params.id, req.body?.domain);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to start domain verification', 400);
    }
  }

  // ai_generated_code: Verify published DNS TXT record and mark organization domain as verified
  static async verifyDomainDns(req: Request, res: Response) {
    try {
      const result = await OrganizationsService.verifyDomainDns(req.params.id);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Domain verification failed', 400);
    }
  }

  static async generateScimToken(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const result = await OrganizationsService.generateScimToken(orgId);
      return sendSuccess(res, result);
    } catch (error: any) {
      console.error('generateScimToken error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to generate SCIM token', 500);
    }
  }

  static async revokeScimToken(req: Request, res: Response) {
    try {
      const orgId = req.params.id;
      const result = await OrganizationsService.revokeScimToken(orgId);
      return sendSuccess(res, result);
    } catch (error: any) {
      console.error('revokeScimToken error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to revoke SCIM token', 500);
    }
  }

  static async previewInvitation(req: Request, res: Response) {
    try {
      const preview = await OrganizationsService.previewInvitation(req.params.token);
      return sendSuccess(res, { invitation: preview });
    } catch (error: any) {
      return sendError(res, 'NOT_FOUND', error.message || 'Invalid invitation link', 404);
    }
  }

  static async resendInvitation(req: Request, res: Response) {
    try {
      const actorId = (req as any).user.userId;
      const invitation = await OrganizationsService.resendInvitation(
        req.params.id,
        req.params.inviteId,
        actorId
      );
      return sendSuccess(res, { invitation });
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to resend invitation', 400);
    }
  }

  static async revokeInvitation(req: Request, res: Response) {
    try {
      await OrganizationsService.revokeInvitation(req.params.id, req.params.inviteId);
      return sendSuccess(res, { revoked: true });
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to revoke invitation', 400);
    }
  }

  static async getEmailConfig(req: Request, res: Response) {
    try {
      const config = await EmailService.getOrgEmailConfig(req.params.id);
      return sendSuccess(res, config);
    } catch (error: any) {
      console.error('getEmailConfig error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load email settings', 500);
    }
  }

  static async updateEmailConfig(req: Request, res: Response) {
    try {
      const parsed = UpdateOrgEmailConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(
          res,
          'VALIDATION_ERROR',
          parsed.error.errors[0]?.message || 'Invalid email SMTP configuration',
          400
        );
      }
      if (parsed.data.isSystemDefault !== undefined) {
        return sendError(
          res,
          'FORBIDDEN',
          'The solution-wide default SMTP setting can only be changed by a platform super admin.',
          403
        );
      }
      const updated = await EmailService.upsertOrgEmailConfig(req.params.id, parsed.data);
      await AuditService.logSafe({
        orgId: req.params.id,
        userId: req.user?.userId,
        action: 'EMAIL_CONFIG_UPDATED',
        entityType: 'EmailConfiguration',
        entityId: req.params.id,
        payload: { isEnabled: parsed.data.isEnabled, smtpHost: parsed.data.smtpHost },
      });
      return sendSuccess(res, updated);
    } catch (error: any) {
      console.error('updateEmailConfig error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update email settings', 400);
    }
  }

  static async testEmailConfig(req: Request, res: Response) {
    try {
      const parsed = TestOrgEmailSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(
          res,
          'VALIDATION_ERROR',
          parsed.error.errors[0]?.message || 'Valid recipient email required',
          400
        );
      }
      const userId = (req as any).user?.userId || null;
      const result = await EmailService.testOrgEmailConfig(req.params.id, parsed.data.toEmail, userId);
      return sendSuccess(res, result);
    } catch (error: any) {
      console.error('testEmailConfig error:', error);
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to send test email', 400);
    }
  }

  static async getEmailLogs(req: Request, res: Response) {
    try {
      const logs = await EmailService.getEmailLogs(req.params.id);
      return sendSuccess(res, logs);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load email delivery logs', 500);
    }
  }
}
