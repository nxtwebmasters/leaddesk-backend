import nodemailer from 'nodemailer';
import { prisma } from '../../common/prisma';
import { env } from '../../config/env';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import {
  EMAIL_PRESET_CATALOG,
  PersonalSmtpOverride,
  SendCentralEmailOptions,
  UpdateOrgEmailConfigInput,
} from './email.types';

export interface ResolvedSmtpConfig {
  source: 'PERSONAL_OVERRIDE' | 'ORGANIZATION_SMTP' | 'SYSTEM_DEFAULT_SMTP';
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  replyTo?: string;
  orgId?: string | null;
}

export interface EmailSendResult {
  sent: boolean;
  messageId?: string;
  error?: string;
  source?: string;
}

function parseLogDateRange(startDate?: string, endDate?: string): { gte?: Date; lte?: Date } | undefined {
  const range: { gte?: Date; lte?: Date } = {};
  if (startDate) {
    range.gte = /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? new Date(`${startDate}T00:00:00.000Z`) : new Date(startDate);
  }
  if (endDate) {
    range.lte = /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? new Date(`${endDate}T23:59:59.999Z`) : new Date(endDate);
  }
  if (range.gte && Number.isNaN(range.gte.getTime())) delete range.gte;
  if (range.lte && Number.isNaN(range.lte.getTime())) delete range.lte;
  return range.gte || range.lte ? range : undefined;
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getAppBaseUrl(): string {
  return (env.APP_URL || env.CORS_ORIGIN || 'http://localhost:4200')
    .split(',')[0]
    .trim()
    .replace(/\/$/, '');
}

function formatFromAddress(name?: string | null, email?: string | null, fallbackUser?: string | null): string {
  const cleanEmail = (email || fallbackUser || 'alerts@leaddesk.local').trim();
  const cleanName = (name || 'Nxt Work Suite').trim().replace(/["<>]/g, '');
  if (!cleanName) return cleanEmail;
  return `${cleanName} <${cleanEmail}>`;
}

function renderBrandedEmail(opts: {
  badge: string;
  heading: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footerNote?: string;
}): string {
  const ctaBlock =
    opts.ctaLabel && opts.ctaUrl
      ? `<div style="margin: 24px 0 8px;">
           <a href="${escapeHtml(opts.ctaUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:11px 20px;border-radius:8px;">
             ${escapeHtml(opts.ctaLabel)} &rarr;
           </a>
         </div>
         <p style="margin:10px 0 0;font-size:11px;color:#64748b;word-break:break-all;">
           Or copy this link: <a href="${escapeHtml(opts.ctaUrl)}" style="color:#2563eb;">${escapeHtml(opts.ctaUrl)}</a>
         </p>`
      : '';

  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:24px;background:#f1f5f9;">
      <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;box-shadow:0 1px 3px rgba(15,23,42,0.06);">
        <div style="background:#0f172a;padding:18px 24px;display:flex;align-items:center;justify-content:space-between;">
          <span style="color:#ffffff;font-weight:700;font-size:16px;letter-spacing:-0.01em;">Nxt Work Suite</span>
          <span style="color:#93c5fd;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;margin-left:12px;">${escapeHtml(opts.badge)}</span>
        </div>
        <div style="padding:26px 24px;">
          <h1 style="margin:0 0 14px;font-size:19px;line-height:1.3;color:#0f172a;">${escapeHtml(opts.heading)}</h1>
          <div style="font-size:14px;line-height:1.6;color:#334155;">
            ${opts.bodyHtml}
          </div>
          ${ctaBlock}
        </div>
        <div style="padding:14px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;">
          ${escapeHtml(opts.footerNote || 'Sent by Nxt Work Suite Centralized Email Service.')}
        </div>
      </div>
    </div>
  `;
}

export class EmailService {
  /**
   * Resolves active SMTP credentials in priority order:
   * 1. Explicit personal override (if caller set personal smtpHost)
   * 2. Target Organization's centralized SMTP config (when enabled)
   * 3. User's primary Organization centralized SMTP config (when enabled)
   * 4. Solution-wide Default SMTP config (`isSystemDefault = true && isEnabled = true`)
   */
  public static async resolveSmtpConfig(params: {
    orgId?: string | null;
    userId?: string | null;
    personalOverride?: PersonalSmtpOverride | null;
  }): Promise<ResolvedSmtpConfig | null> {
    if (params.personalOverride?.smtpHost) {
      return {
        source: 'PERSONAL_OVERRIDE',
        host: params.personalOverride.smtpHost,
        port: params.personalOverride.smtpPort || 587,
        secure: !!params.personalOverride.smtpSecure,
        user: params.personalOverride.smtpUser || undefined,
        pass: params.personalOverride.smtpPass || undefined,
        from:
          params.personalOverride.smtpFrom ||
          formatFromAddress('Nxt Work Suite Alerts', params.personalOverride.smtpUser),
        orgId: params.orgId || null,
      };
    }

    let effectiveOrgId = params.orgId || null;

    if (!effectiveOrgId && params.userId) {
      const membership = await prisma.orgMembership.findFirst({
        where: { userId: params.userId, isActive: true },
        orderBy: { joinedAt: 'asc' },
        select: { orgId: true },
      });
      effectiveOrgId = membership?.orgId || null;
    }

    if (effectiveOrgId) {
      const orgConfig = await prisma.emailConfiguration.findUnique({
        where: { orgId: effectiveOrgId },
      });
      if (orgConfig?.isEnabled && orgConfig.smtpHost) {
        return {
          source: 'ORGANIZATION_SMTP',
          host: orgConfig.smtpHost,
          port: orgConfig.smtpPort || 587,
          secure: orgConfig.smtpSecure,
          user: orgConfig.smtpUser || undefined,
          pass: orgConfig.smtpPassEncrypted ? decryptSensitiveValue(orgConfig.smtpPassEncrypted) : undefined,
          from: formatFromAddress(orgConfig.smtpFromName, orgConfig.smtpFromEmail, orgConfig.smtpUser),
          replyTo: orgConfig.replyTo || undefined,
          orgId: effectiveOrgId,
        };
      }
    }

    // ai_generated_code: Deployment-wide fallback is the platform mailbox only, never another tenant's SMTP
    const systemDefault = await prisma.emailConfiguration.findFirst({
      where: {
        orgId: null,
        isEnabled: true,
        isSystemDefault: true,
        smtpHost: { not: null },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (systemDefault?.smtpHost) {
      return {
        source: 'SYSTEM_DEFAULT_SMTP',
        host: systemDefault.smtpHost,
        port: systemDefault.smtpPort || 587,
        secure: systemDefault.smtpSecure,
        user: systemDefault.smtpUser || undefined,
        pass: systemDefault.smtpPassEncrypted
          ? decryptSensitiveValue(systemDefault.smtpPassEncrypted)
          : undefined,
        from: formatFromAddress(
          systemDefault.smtpFromName,
          systemDefault.smtpFromEmail,
          systemDefault.smtpUser
        ),
        replyTo: systemDefault.replyTo || undefined,
        orgId: effectiveOrgId || systemDefault.orgId,
      };
    }

    return null;
  }

  public static async sendEmail(options: SendCentralEmailOptions): Promise<EmailSendResult> {
    const toList = Array.isArray(options.to) ? options.to : [options.to];
    const toHeader = toList.filter(Boolean).join(', ');
    if (!toHeader) {
      return { sent: false, error: 'No recipient email address specified' };
    }

    const startedAt = Date.now();
    const resolved = await this.resolveSmtpConfig({
      orgId: options.orgId,
      userId: options.userId,
      personalOverride: options.personalOverride,
    });

    const diagnosticFields = {
      smtpHost: resolved?.host || null,
      smtpPort: resolved?.port || null,
      fromEmail: resolved?.from || null,
      durationMs: Date.now() - startedAt,
    };

    if (!resolved) {
      const msg =
        'Centralized Email SMTP is not configured or enabled. Enable it in Organization Settings -> Email & SMTP, or in Platform Settings -> Email & SMTP.';
      if (!options.skipLog) {
        await prisma.emailDeliveryLog
          .create({
            data: {
              orgId: options.orgId || null,
              userId: options.userId || null,
              templateType: options.templateType,
              toEmail: toHeader,
              subject: options.subject,
              status: 'FAILED',
              errorMessage: msg,
              ...diagnosticFields,
              durationMs: Date.now() - startedAt,
            },
          })
          .catch(() => {});
      }
      return { sent: false, error: msg };
    }

    try {
      const transporter = nodemailer.createTransport({
        host: resolved.host,
        port: resolved.port,
        secure: resolved.secure,
        ...(resolved.user && resolved.pass
          ? { auth: { user: resolved.user, pass: resolved.pass } }
          : {}),
      });

      const info = await transporter.sendMail({
        from: resolved.from,
        to: toHeader,
        ...(resolved.replyTo ? { replyTo: resolved.replyTo } : {}),
        subject: options.subject,
        text: options.textBody,
        html: options.htmlBody,
      });

      if (!options.skipLog) {
        await prisma.emailDeliveryLog
          .create({
            data: {
              orgId: resolved.orgId || options.orgId || null,
              userId: options.userId || null,
              templateType: options.templateType,
              toEmail: toHeader,
              subject: options.subject,
              status: 'SENT',
              messageId: info.messageId || null,
              smtpSource: resolved.source,
              ...diagnosticFields,
              durationMs: Date.now() - startedAt,
            },
          })
          .catch(() => {});
      }

      return {
        sent: true,
        messageId: info.messageId,
        source: resolved.source,
      };
    } catch (err: any) {
      const errorMsg = err?.message || 'SMTP transport error';
      if (!options.skipLog) {
        await prisma.emailDeliveryLog
          .create({
            data: {
              orgId: resolved.orgId || options.orgId || null,
              userId: options.userId || null,
              templateType: options.templateType,
              toEmail: toHeader,
              subject: options.subject,
              status: 'FAILED',
              smtpSource: resolved.source,
              errorMessage: errorMsg,
              ...diagnosticFields,
              durationMs: Date.now() - startedAt,
            },
          })
          .catch(() => {});
      }
      return {
        sent: false,
        error: errorMsg,
        source: resolved.source,
      };
    }
  }

  public static async getEmailAvailabilityForUser(userId: string) {
    const resolved = await this.resolveSmtpConfig({ userId });
    return {
      hasCentralSmtp: !!resolved,
      centralSmtpSource: resolved?.source || null,
    };
  }

  public static async getOrgEmailConfig(orgId: string) {
    const config = await prisma.emailConfiguration.findUnique({ where: { orgId } });
    return {
      isEnabled: config?.isEnabled ?? false,
      isSystemDefault: config?.isSystemDefault ?? false,
      providerPreset: config?.providerPreset ?? 'CUSTOM',
      smtpHost: config?.smtpHost || '',
      smtpPort: config?.smtpPort ?? 587,
      smtpSecure: config?.smtpSecure ?? false,
      smtpUser: config?.smtpUser || '',
      hasSmtpPass: !!config?.smtpPassEncrypted,
      smtpFromName: config?.smtpFromName || 'Nxt Work Suite',
      smtpFromEmail: config?.smtpFromEmail || '',
      replyTo: config?.replyTo || '',
      lastTestedAt: config?.lastTestedAt || null,
      lastTestStatus: config?.lastTestStatus || null,
      lastTestError: config?.lastTestError || null,
      hasEnvSmtp: false,
      presets: EMAIL_PRESET_CATALOG,
    };
  }

  public static async upsertOrgEmailConfig(orgId: string, input: UpdateOrgEmailConfigInput) {
    const data: Record<string, any> = {};

    const directFields: Array<keyof UpdateOrgEmailConfigInput> = [
      'isEnabled',
      'providerPreset',
      'smtpHost',
      'smtpPort',
      'smtpSecure',
      'smtpUser',
      'smtpFromName',
      'smtpFromEmail',
      'replyTo',
    ];

    for (const field of directFields) {
      if (input[field] !== undefined) {
        data[field] = input[field] === '' ? null : input[field];
      }
    }

    if (input.smtpPass !== undefined) {
      if (input.smtpPass === null || input.smtpPass === '') {
        if (input.smtpPass === null) data.smtpPassEncrypted = null;
      } else {
        data.smtpPassEncrypted = encryptSensitiveValue(input.smtpPass);
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.emailConfiguration.upsert({
        where: { orgId },
        create: { orgId, ...data },
        update: data,
      });
    });

    return this.getOrgEmailConfig(orgId);
  }

  public static async testOrgEmailConfig(orgId: string, toEmail: string, userId?: string | null) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { name: true },
    });

    const orgConfig = await prisma.emailConfiguration.findUnique({ where: { orgId } });
    if (!orgConfig?.smtpHost) {
      throw new Error('Please configure and save an SMTP Host before sending a test email.');
    }

    // Temporarily force test even if `isEnabled` is still toggled off during setup validation
    const override = orgConfig?.smtpHost
      ? {
          smtpHost: orgConfig.smtpHost,
          smtpPort: orgConfig.smtpPort,
          smtpSecure: orgConfig.smtpSecure,
          smtpUser: orgConfig.smtpUser,
          smtpPass: orgConfig.smtpPassEncrypted
            ? decryptSensitiveValue(orgConfig.smtpPassEncrypted)
            : undefined,
          smtpFrom: formatFromAddress(
            orgConfig.smtpFromName,
            orgConfig.smtpFromEmail,
            orgConfig.smtpUser
          ),
        }
      : undefined;

    const appUrl = getAppBaseUrl();
    const subject = `[Nxt Work Suite] Centralized SMTP Test — ${org?.name || 'Organization'}`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Your centralized Nxt Work Suite Email SMTP relay is working properly.</p>
      <p style="margin:0;">This configuration powers user invitations, password resets, task delegation notices, executive weekly digests, and notification emails for <strong>${escapeHtml(org?.name || 'your organization')}</strong>.</p>
    `;
    const result = await this.sendEmail({
      to: toEmail,
      subject,
      textBody: `Your centralized Nxt Work Suite Email SMTP relay for ${org?.name || 'your organization'} is working properly. Open Nxt Work Suite: ${appUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'SMTP Verification',
        heading: 'Centralized Email Relay Verified',
        bodyHtml,
        ctaLabel: 'Open Nxt Work Suite Admin',
        ctaUrl: `${appUrl}/settings/organization`,
      }),
      orgId,
      userId,
      templateType: 'TEST',
      personalOverride: override,
    });

    if (orgConfig) {
      await prisma.emailConfiguration.update({
        where: { orgId },
        data: {
          lastTestedAt: new Date(),
          lastTestStatus: result.sent ? 'SUCCESS' : 'FAILED',
          lastTestError: result.sent ? null : result.error || 'Unknown error',
        },
      });
    }

    if (!result.sent) {
      throw new Error(result.error || 'SMTP test failed');
    }

    return {
      sent: true,
      messageId: result.messageId,
      toEmail,
    };
  }

  public static async getEmailLogs(orgId: string, limit = 50) {
    return prisma.emailDeliveryLog.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  private static async findPlatformEmailConfig() {
    const existing = await prisma.emailConfiguration.findFirst({
      where: { orgId: null },
      orderBy: { updatedAt: 'desc' },
    });
    if (existing) return existing;
    return prisma.emailConfiguration.create({
      data: { orgId: null, isSystemDefault: true },
    });
  }

  public static async getPlatformEmailConfig() {
    const config = await this.findPlatformEmailConfig();
    return {
      isEnabled: config.isEnabled ?? false,
      isSystemDefault: true,
      providerPreset: config.providerPreset ?? 'CUSTOM',
      smtpHost: config.smtpHost || '',
      smtpPort: config.smtpPort ?? 587,
      smtpSecure: config.smtpSecure ?? false,
      smtpUser: config.smtpUser || '',
      hasSmtpPass: !!config.smtpPassEncrypted,
      smtpFromName: config.smtpFromName || 'Nxt Work Suite',
      smtpFromEmail: config.smtpFromEmail || '',
      replyTo: config.replyTo || '',
      lastTestedAt: config.lastTestedAt || null,
      lastTestStatus: config.lastTestStatus || null,
      lastTestError: config.lastTestError || null,
      hasEnvSmtp: false,
      presets: EMAIL_PRESET_CATALOG,
    };
  }

  public static async upsertPlatformEmailConfig(input: UpdateOrgEmailConfigInput) {
    const current = await this.findPlatformEmailConfig();
    const data: Record<string, any> = {
      isSystemDefault: true,
    };

    const directFields: Array<keyof UpdateOrgEmailConfigInput> = [
      'isEnabled',
      'providerPreset',
      'smtpHost',
      'smtpPort',
      'smtpSecure',
      'smtpUser',
      'smtpFromName',
      'smtpFromEmail',
      'replyTo',
    ];

    for (const field of directFields) {
      if (input[field] !== undefined) {
        data[field] = input[field] === '' ? null : input[field];
      }
    }

    if (input.smtpPass !== undefined) {
      if (input.smtpPass === null || input.smtpPass === '') {
        if (input.smtpPass === null) data.smtpPassEncrypted = null;
      } else {
        data.smtpPassEncrypted = encryptSensitiveValue(input.smtpPass);
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.emailConfiguration.updateMany({
        where: { orgId: { not: null }, isSystemDefault: true },
        data: { isSystemDefault: false },
      });
      await tx.emailConfiguration.update({
        where: { id: current.id },
        data,
      });
      const extras = await tx.emailConfiguration.findMany({
        where: { orgId: null, id: { not: current.id } },
        select: { id: true },
      });
      if (extras.length > 0) {
        await tx.emailConfiguration.deleteMany({
          where: { id: { in: extras.map((row) => row.id) } },
        });
      }
    });

    return this.getPlatformEmailConfig();
  }

  public static async testPlatformEmailConfig(toEmail: string, userId?: string | null) {
    const platformConfig = await this.findPlatformEmailConfig();
    if (!platformConfig.smtpHost) {
      throw new Error('Please configure and save an SMTP Host before sending a test email.');
    }

    const override = {
      smtpHost: platformConfig.smtpHost,
      smtpPort: platformConfig.smtpPort,
      smtpSecure: platformConfig.smtpSecure,
      smtpUser: platformConfig.smtpUser,
      smtpPass: platformConfig.smtpPassEncrypted
        ? decryptSensitiveValue(platformConfig.smtpPassEncrypted)
        : undefined,
      smtpFrom: formatFromAddress(
        platformConfig.smtpFromName,
        platformConfig.smtpFromEmail,
        platformConfig.smtpUser
      ),
    };

    const appUrl = getAppBaseUrl();
    const result = await this.sendEmail({
      to: toEmail,
      subject: '[Nxt Work Suite] Platform SMTP Test',
      textBody: `Your Nxt Work Suite platform SMTP relay is working properly. Open Nxt Work Suite: ${appUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'SMTP Verification',
        heading: 'Platform Email Relay Verified',
        bodyHtml:
          '<p style="margin:0;">This configuration powers tenant owner invitations, password resets, and other operator mail.</p>',
        ctaLabel: 'Open Platform Settings',
        ctaUrl: `${appUrl}/platform/settings`,
      }),
      orgId: null,
      userId,
      templateType: 'TEST',
      personalOverride: override,
    });

    await prisma.emailConfiguration.update({
      where: { id: platformConfig.id },
      data: {
        lastTestedAt: new Date(),
        lastTestStatus: result.sent ? 'SUCCESS' : 'FAILED',
        lastTestError: result.sent ? null : result.error || 'Unknown error',
      },
    });

    if (!result.sent) {
      throw new Error(result.error || 'SMTP test failed');
    }

    return {
      sent: true,
      messageId: result.messageId,
      toEmail,
    };
  }

  public static async getPlatformEmailLogs(query: {
    q?: string;
    status?: 'SENT' | 'FAILED';
    templateType?: string;
    failedOnly?: boolean;
    limit?: number;
    offset?: number;
    startDate?: string;
    endDate?: string;
  } = {}) {
    const limit = query.limit ?? 10;
    const offset = query.offset ?? 0;
    const where: any = {
      OR: [{ smtpSource: 'SYSTEM_DEFAULT_SMTP' }, { orgId: null }],
    };

    if (query.failedOnly) where.status = 'FAILED';
    else if (query.status) where.status = query.status;
    if (query.templateType) where.templateType = query.templateType;
    if (query.q) {
      where.AND = [
        {
          OR: [
            { toEmail: { contains: query.q, mode: 'insensitive' } },
            { subject: { contains: query.q, mode: 'insensitive' } },
            { errorMessage: { contains: query.q, mode: 'insensitive' } },
            { templateType: { contains: query.q, mode: 'insensitive' } },
            { smtpHost: { contains: query.q, mode: 'insensitive' } },
          ],
        },
      ];
    }
    const createdAt = parseLogDateRange(query.startDate, query.endDate);
    if (createdAt) where.createdAt = createdAt;

    const [logs, total] = await Promise.all([
      prisma.emailDeliveryLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
      }),
      prisma.emailDeliveryLog.count({ where }),
    ]);

    return { logs, total, limit, offset };
  }

  // =========================================================================
  // CENTRALIZED TRANSACTIONAL EMAIL TEMPLATES
  // =========================================================================

  public static async sendInvitationEmail(params: {
    toEmail: string;
    organizationName: string;
    inviterName: string;
    role: string;
    title?: string | null;
    department?: string | null;
    token: string;
    expiresAt: Date;
    orgId: string;
    invitedById: string;
  }): Promise<EmailSendResult> {
    const acceptUrl = `${getAppBaseUrl()}/accept-invite?token=${encodeURIComponent(params.token)}`;
    const expiryStr = params.expiresAt.toUTCString();
    const roleMeta = [params.role, params.title, params.department].filter(Boolean).join(' • ');

    return this.sendEmail({
      to: params.toEmail,
      subject: `You're invited to join ${params.organizationName} on Nxt Work Suite`,
      textBody: `${params.inviterName} invited you to join ${params.organizationName} on Nxt Work Suite (${roleMeta}). Accept your invitation before ${expiryStr}: ${acceptUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'Team Invitation',
        heading: `Join ${params.organizationName} on Nxt Work Suite`,
        bodyHtml: `
          <p style="margin:0 0 12px;"><strong>${escapeHtml(params.inviterName)}</strong> has invited you to collaborate in <strong>${escapeHtml(params.organizationName)}</strong>.</p>
          <div style="padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin:12px 0;font-size:13px;">
            <div><strong>Assigned Role:</strong> ${escapeHtml(roleMeta)}</div>
            <div style="margin-top:4px;color:#64748b;font-size:12px;">Invitation expires on ${escapeHtml(expiryStr)}</div>
          </div>
          <p style="margin:0;">Click below to accept your invitation, create your credentials (or sign in), and access your workspaces.</p>
        `,
        ctaLabel: 'Accept Invitation',
        ctaUrl: acceptUrl,
      }),
      orgId: params.orgId,
      userId: params.invitedById,
      templateType: 'INVITATION',
    });
  }

  public static async sendWelcomeEmail(params: {
    toEmail: string;
    displayName: string;
    userId: string;
    orgId?: string | null;
  }): Promise<EmailSendResult> {
    const dashboardUrl = `${getAppBaseUrl()}/dashboard`;
    return this.sendEmail({
      to: params.toEmail,
      subject: 'Welcome to Nxt Work Suite',
      textBody: `Hi ${params.displayName}, welcome to Nxt Work Suite! Sign in to your dashboard: ${dashboardUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'Welcome',
        heading: `Welcome to Nxt Work Suite, ${params.displayName}!`,
        bodyHtml: `
          <p style="margin:0 0 12px;">Your Nxt Work Suite account has been created and is ready for use.</p>
          <p style="margin:0;">You can manage tasks, delegated follow-ups, 1-on-1 meeting agendas, omnichannel notifications, and engineering insights from one workspace.</p>
        `,
        ctaLabel: 'Go to Dashboard',
        ctaUrl: dashboardUrl,
      }),
      orgId: params.orgId || null,
      userId: params.userId,
      templateType: 'WELCOME',
    });
  }

  public static async sendPasswordResetEmail(params: {
    toEmail: string;
    displayName: string;
    token: string;
    userId: string;
    orgId?: string | null;
  }): Promise<EmailSendResult> {
    const resetUrl = `${getAppBaseUrl()}/reset-password?token=${encodeURIComponent(params.token)}`;
    return this.sendEmail({
      to: params.toEmail,
      subject: '[Nxt Work Suite] Reset your password',
      textBody: `Hi ${params.displayName}, we received a request to reset your Nxt Work Suite password. Use this link within 30 minutes: ${resetUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'Account Recovery',
        heading: 'Reset Your Nxt Work Suite Password',
        bodyHtml: `
          <p style="margin:0 0 12px;">Hi ${escapeHtml(params.displayName)}, we received a request to reset the password for <strong>${escapeHtml(params.toEmail)}</strong>.</p>
          <p style="margin:0;">This link expires in <strong>30 minutes</strong>. If you did not request this reset, you can safely ignore this email.</p>
        `,
        ctaLabel: 'Reset Password',
        ctaUrl: resetUrl,
        footerNote: 'For your security, resetting your password revokes active refresh sessions and trusted MFA devices.',
      }),
      orgId: params.orgId || null,
      userId: params.userId,
      templateType: 'PASSWORD_RESET',
    });
  }

  // ai_generated_code: email address confirmation for a new account
  public static async sendEmailVerificationEmail(params: {
    toEmail: string;
    displayName: string;
    token: string;
    userId: string;
    orgId?: string | null;
  }): Promise<EmailSendResult> {
    const verifyUrl = `${getAppBaseUrl()}/login?verify=${encodeURIComponent(params.token)}`;
    return this.sendEmail({
      to: params.toEmail,
      subject: '[Nxt Work Suite] Confirm your email address',
      textBody: `Hi ${params.displayName}, open this link within 24 hours and sign in to confirm your Nxt Work Suite account: ${verifyUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'Account Confirmation',
        heading: 'Confirm Your Email Address',
        bodyHtml: `
          <p style="margin:0 0 12px;">Hi ${escapeHtml(params.displayName)}, an account was created for <strong>${escapeHtml(params.toEmail)}</strong>.</p>
          <p style="margin:0;">Open the link and sign in with your password to confirm it. The link expires in <strong>24 hours</strong>.</p>
        `,
        ctaLabel: 'Confirm Email',
        ctaUrl: verifyUrl,
        footerNote: 'If you did not create this account, ignore this email. The account cannot be used until it is confirmed.',
      }),
      orgId: params.orgId || null,
      userId: params.userId,
      templateType: 'EMAIL_VERIFICATION',
    });
  }

  public static async sendSecurityAlertEmail(params: {
    toEmail: string;
    displayName: string;
    userId: string;
    orgId?: string | null;
    eventTitle: string;
    eventDetails: string;
  }): Promise<EmailSendResult> {
    const settingsUrl = `${getAppBaseUrl()}/settings`;
    return this.sendEmail({
      to: params.toEmail,
      subject: `[Nxt Work Suite Security] ${params.eventTitle}`,
      textBody: `Hi ${params.displayName}, security notice for your Nxt Work Suite account: ${params.eventTitle}. ${params.eventDetails}`,
      htmlBody: renderBrandedEmail({
        badge: 'Security Alert',
        heading: params.eventTitle,
        bodyHtml: `
          <p style="margin:0 0 12px;">Hi ${escapeHtml(params.displayName)},</p>
          <p style="margin:0 0 12px;">${escapeHtml(params.eventDetails)}</p>
          <p style="margin:0;color:#64748b;font-size:13px;">If you did not initiate this change, please review your security settings immediately and change your password.</p>
        `,
        ctaLabel: 'Review Security Settings',
        ctaUrl: settingsUrl,
      }),
      orgId: params.orgId || null,
      userId: params.userId,
      templateType: 'SECURITY_ALERT',
    });
  }

  public static async sendTaskAssignedEmail(params: {
    toEmail: string;
    assigneeName?: string | null;
    assignerName: string;
    taskTitle: string;
    taskDescription?: string | null;
    priority: string;
    dueAt?: Date | null;
    userId: string;
    orgId?: string | null;
  }): Promise<EmailSendResult> {
    const tasksUrl = `${getAppBaseUrl()}/tasks`;
    const dueStr = params.dueAt ? params.dueAt.toUTCString() : 'No due date';
    return this.sendEmail({
      to: params.toEmail,
      subject: `[Nxt Work Suite] Task Assigned: ${params.taskTitle}`,
      textBody: `${params.assignerName} assigned "${params.taskTitle}" (Priority: ${params.priority}, Due: ${dueStr}) to you. Open Nxt Work Suite Tasks: ${tasksUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'Task Assignment',
        heading: params.taskTitle,
        bodyHtml: `
          <p style="margin:0 0 12px;">Hi ${escapeHtml(params.assigneeName || params.toEmail)}, <strong>${escapeHtml(params.assignerName)}</strong> assigned a task to you.</p>
          ${params.taskDescription ? `<p style="margin:0 0 12px;">${escapeHtml(params.taskDescription)}</p>` : ''}
          <div style="padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;font-size:13px;">
            <div><strong>Priority:</strong> ${escapeHtml(params.priority)}</div>
            <div style="margin-top:4px;"><strong>Due:</strong> ${escapeHtml(dueStr)}</div>
          </div>
        `,
        ctaLabel: 'View Task',
        ctaUrl: tasksUrl,
      }),
      orgId: params.orgId || null,
      userId: params.userId,
      templateType: 'TASK_ASSIGNED',
    });
  }

  public static async sendWeeklyDigestEmail(params: {
    toEmails: string[];
    senderName: string;
    userId: string;
    orgId?: string | null;
    digest: {
      period: { formattedRange: string };
      metrics: {
        tasksCompletedCount: number;
        decisionsMadeCount: number;
        meetingsHeldCount: number;
        pendingFollowUpsCount: number;
        highPriorityTasksRemaining: number;
      };
      completedTasks: Array<{ title: string; priority: string }>;
      decisions: Array<{ title: string }>;
      activeBlockersAndFollowUps: Array<{ subject: string; contactName: string }>;
    };
  }): Promise<EmailSendResult> {
    const reportUrl = `${getAppBaseUrl()}/reports/weekly`;
    const m = params.digest.metrics;
    const completedList = params.digest.completedTasks
      .slice(0, 8)
      .map((t) => `<li><strong>[${escapeHtml(t.priority)}]</strong> ${escapeHtml(t.title)}</li>`)
      .join('');
    const decisionList = params.digest.decisions
      .slice(0, 6)
      .map((d) => `<li>${escapeHtml(d.title)}</li>`)
      .join('');
    const blockerList = params.digest.activeBlockersAndFollowUps
      .slice(0, 6)
      .map((f) => `<li>${escapeHtml(f.subject)} (${escapeHtml(f.contactName)})</li>`)
      .join('');

    return this.sendEmail({
      to: params.toEmails,
      subject: `[Nxt Work Suite] Weekly Leadership Digest (${params.digest.period.formattedRange})`,
      textBody: `Weekly Leadership Digest (${params.digest.period.formattedRange}) shared by ${params.senderName}. Completed tasks: ${m.tasksCompletedCount}, Decisions: ${m.decisionsMadeCount}, Meetings: ${m.meetingsHeldCount}, Open follow-ups: ${m.pendingFollowUpsCount}. View: ${reportUrl}`,
      htmlBody: renderBrandedEmail({
        badge: 'Weekly Digest',
        heading: `Weekly Leadership Digest (${params.digest.period.formattedRange})`,
        bodyHtml: `
          <p style="margin:0 0 14px;">Shared by <strong>${escapeHtml(params.senderName)}</strong></p>
          <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:18px;">
            <div style="padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><strong>${m.tasksCompletedCount}</strong> Tasks Closed</div>
            <div style="padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><strong>${m.decisionsMadeCount}</strong> Decisions Logged</div>
            <div style="padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><strong>${m.meetingsHeldCount}</strong> Meetings Held</div>
            <div style="padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><strong>${m.pendingFollowUpsCount}</strong> Open Follow-ups</div>
          </div>
          ${completedList ? `<h3 style="margin:14px 0 6px;font-size:14px;color:#0f172a;">Shipped Deliverables</h3><ul style="margin:0 0 12px;padding-left:18px;">${completedList}</ul>` : ''}
          ${decisionList ? `<h3 style="margin:14px 0 6px;font-size:14px;color:#0f172a;">Key Decisions</h3><ul style="margin:0 0 12px;padding-left:18px;">${decisionList}</ul>` : ''}
          ${blockerList ? `<h3 style="margin:14px 0 6px;font-size:14px;color:#0f172a;">Open Follow-ups</h3><ul style="margin:0 0 12px;padding-left:18px;">${blockerList}</ul>` : ''}
        `,
        ctaLabel: 'View Full Digest',
        ctaUrl: reportUrl,
      }),
      orgId: params.orgId || null,
      userId: params.userId,
      templateType: 'WEEKLY_DIGEST',
    });
  }

  public static async sendNotificationEmail(params: {
    toEmail: string;
    title: string;
    body: string;
    type: string;
    actionUrl?: string | null;
    userId: string;
    personalOverride?: PersonalSmtpOverride | null;
  }): Promise<EmailSendResult> {
    const appBase = getAppBaseUrl();
    const targetLink = params.actionUrl?.startsWith('http')
      ? params.actionUrl
      : `${appBase}${params.actionUrl || '/dashboard'}`;

    return this.sendEmail({
      to: params.toEmail,
      subject: `[Nxt Work Suite] ${params.title}`,
      textBody: `${params.title}\n\n${params.body}\n\nOpen in Nxt Work Suite: ${targetLink}`,
      htmlBody: renderBrandedEmail({
        badge: `Notification • ${params.type}`,
        heading: params.title,
        bodyHtml: `<p style="margin:0;">${escapeHtml(params.body)}</p>`,
        ctaLabel: 'Open in Nxt Work Suite',
        ctaUrl: targetLink,
      }),
      userId: params.userId,
      templateType: 'NOTIFICATION',
      personalOverride: params.personalOverride,
    });
  }
}
