import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { PlatformService } from './platform.service';
import { PlatformSettingsService, writePlatformAudit } from './platform-settings.service';
import { EmailService } from '../email/email.service';
import { UpdateOrgEmailConfigSchema, TestOrgEmailSchema } from '../email/email.types';
import {
  CreatePlatformTenantSchema,
  PlatformSsoConfigSchema,
  PlatformLogQuerySchema,
  PlatformTenantQuerySchema,
} from './platform.types';

export class PlatformController {
  public static async listTenants(req: Request, res: Response) {
    try {
      const parsed = PlatformTenantQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid query', 400);
      }
      const result = await PlatformService.listTenants(parsed.data);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to list tenants', 500);
    }
  }

  public static async getTenant(req: Request, res: Response) {
    try {
      const tenant = await PlatformService.getTenant(req.params.id);
      return sendSuccess(res, { tenant });
    } catch (error: any) {
      return sendError(res, 'NOT_FOUND', error.message || 'Tenant not found', 404);
    }
  }

  public static async createTenant(req: Request, res: Response) {
    try {
      const parsed = CreatePlatformTenantSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid tenant payload', 400);
      }
      const result = await PlatformService.createTenant(req.user!.userId, parsed.data);
      return sendSuccess(res, result, undefined, 201);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to create tenant', 400);
    }
  }

  public static async resendOwnerInvite(req: Request, res: Response) {
    try {
      const ownerInvitation = await PlatformService.resendOwnerInvite(req.user!.userId, req.params.id);
      return sendSuccess(res, { ownerInvitation });
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to resend owner invitation', 400);
    }
  }

  public static async suspendTenant(req: Request, res: Response) {
    try {
      const tenant = await PlatformService.suspendTenant(req.user!.userId, req.params.id);
      return sendSuccess(res, { tenant });
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to suspend tenant', 400);
    }
  }

  public static async restoreTenant(req: Request, res: Response) {
    try {
      const tenant = await PlatformService.restoreTenant(req.user!.userId, req.params.id);
      return sendSuccess(res, { tenant });
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to restore tenant', 400);
    }
  }

  public static async getEmailConfig(_req: Request, res: Response) {
    try {
      const config = await EmailService.getPlatformEmailConfig();
      return sendSuccess(res, config);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load platform email settings', 500);
    }
  }

  public static async updateEmailConfig(req: Request, res: Response) {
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
      const updated = await EmailService.upsertPlatformEmailConfig(parsed.data);
      await writePlatformAudit(req.user!.userId, 'PLATFORM_SMTP_UPDATED', 'EmailConfiguration', null, {
        isEnabled: parsed.data.isEnabled,
        smtpHost: parsed.data.smtpHost,
      });
      return sendSuccess(res, updated);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update platform email settings', 400);
    }
  }

  public static async testEmailConfig(req: Request, res: Response) {
    const parsed = TestOrgEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        res,
        'VALIDATION_ERROR',
        parsed.error.errors[0]?.message || 'Valid recipient email required',
        400
      );
    }
    try {
      const result = await EmailService.testPlatformEmailConfig(parsed.data.toEmail, req.user!.userId);
      await writePlatformAudit(req.user!.userId, 'PLATFORM_SMTP_TESTED', 'EmailConfiguration', null, {
        toEmail: parsed.data.toEmail,
        sent: true,
        error: null,
      });
      return sendSuccess(res, result);
    } catch (error: any) {
      await writePlatformAudit(req.user!.userId, 'PLATFORM_SMTP_TESTED', 'EmailConfiguration', null, {
        toEmail: parsed.data.toEmail,
        sent: false,
        error: error.message || 'Failed to send test email',
      }).catch(() => {});
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to send test email', 400);
    }
  }

  public static async getEmailLogs(req: Request, res: Response) {
    try {
      const parsed = PlatformLogQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid email log query', 400);
      }
      const result = await EmailService.getPlatformEmailLogs(parsed.data);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load platform email logs', 500);
    }
  }

  public static async getSsoConfig(req: Request, res: Response) {
    try {
      const hostUrl = `${req.protocol}://${req.get('host')}`;
      const config = await PlatformSettingsService.getPublicSsoConfig(hostUrl);
      return sendSuccess(res, config);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load platform SSO settings', 500);
    }
  }

  public static async updateSsoConfig(req: Request, res: Response) {
    try {
      const parsed = PlatformSsoConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid SSO configuration', 400);
      }
      const updated = await PlatformSettingsService.updateSsoConfig(req.user!.userId, parsed.data);
      return sendSuccess(res, updated);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to update platform SSO settings', 400);
    }
  }

  public static async startDomainVerification(req: Request, res: Response) {
    try {
      const result = await PlatformSettingsService.startDomainVerification(req.user!.userId, req.body?.domain);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to start domain verification', 400);
    }
  }

  public static async verifyDomainDns(req: Request, res: Response) {
    try {
      const result = await PlatformSettingsService.verifyDomainDns(req.user!.userId);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Domain verification failed', 400);
    }
  }

  public static async listAuditLogs(req: Request, res: Response) {
    try {
      const parsed = PlatformLogQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid audit log query', 400);
      }
      const result = await PlatformSettingsService.listAuditLogs(parsed.data);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load platform audit logs', 500);
    }
  }
}
