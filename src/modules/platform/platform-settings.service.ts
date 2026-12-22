import crypto from 'crypto';
import dns from 'dns/promises';
import { prisma } from '../../common/prisma';
import { Prisma } from '@prisma/client';
import { PlatformLogQuery } from './platform.types';

function parseLogDateRange(startDate?: string, endDate?: string): Prisma.DateTimeFilter | undefined {
  const range: Prisma.DateTimeFilter = {};
  if (startDate) {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? new Date(`${startDate}T00:00:00.000Z`) : new Date(startDate);
    if (!Number.isNaN(parsed.getTime())) range.gte = parsed;
  }
  if (endDate) {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? new Date(`${endDate}T23:59:59.999Z`) : new Date(endDate);
    if (!Number.isNaN(parsed.getTime())) range.lte = parsed;
  }
  return range.gte || range.lte ? range : undefined;
}

const PLATFORM_SINGLETON_KEY = 'platform';

export async function writePlatformAudit(
  actorId: string | null | undefined,
  action: string,
  entityType: string,
  entityId?: string | null,
  payload?: Prisma.InputJsonValue
) {
  await prisma.platformAuditLog.create({
    data: {
      actorId: actorId || null,
      action,
      entityType,
      entityId: entityId || null,
      payload: payload || undefined,
    },
  });
}

export class PlatformSettingsService {
  public static async getOrCreate() {
    const existing = await prisma.platformSettings.findUnique({
      where: { singletonKey: PLATFORM_SINGLETON_KEY },
    });
    if (existing) return existing;
    return prisma.platformSettings.create({
      data: { singletonKey: PLATFORM_SINGLETON_KEY },
    });
  }

  public static async getPublicSsoConfig(hostUrl?: string) {
    const settings = await this.getOrCreate();
    const baseHost = hostUrl || 'http://localhost:4000';
    return {
      id: settings.id,
      domain: settings.domain,
      domainVerifiedAt: settings.domainVerifiedAt,
      domainVerificationToken: settings.domainVerificationToken,
      ssoEnabled: settings.ssoEnabled,
      ssoProvider: settings.ssoProvider,
      ssoEntityId: settings.ssoEntityId,
      ssoLoginUrl: settings.ssoLoginUrl,
      ssoCert: settings.ssoCert,
      ssoMetadataUrl: settings.ssoMetadataUrl,
      enforceSso: settings.enforceSso,
      requireMfa: settings.requireMfa,
      mfaRememberDays: settings.mfaRememberDays,
      allowedDomains: settings.allowedDomains,
      spEntityId: `${baseHost}/api/v1/auth/sso/metadata/${settings.id}`,
      spAcsUrl: `${baseHost}/api/v1/auth/sso/callback`,
      spMetadataUrl: `${baseHost}/api/v1/auth/sso/metadata/${settings.id}`,
    };
  }

  public static async updateSsoConfig(actorId: string, input: any) {
    const current = await this.getOrCreate();
    const nextDomain =
      typeof input.domain === 'string' ? input.domain.trim().toLowerCase() || null : current.domain;
    const domainChanged = nextDomain !== current.domain;
    if (input.enforceSso && (!current.domainVerifiedAt || domainChanged)) {
      throw new Error('Verify the platform operator domain via DNS TXT before enforcing SSO.');
    }

    const updated = await prisma.platformSettings.update({
      where: { id: current.id },
      data: {
        ssoEnabled: input.ssoEnabled ?? false,
        ssoProvider: input.ssoProvider || null,
        ssoEntityId: input.ssoEntityId || null,
        ssoLoginUrl: input.ssoLoginUrl || null,
        ssoCert: input.ssoCert || null,
        ssoMetadataUrl: input.ssoMetadataUrl || null,
        enforceSso: input.enforceSso ?? false,
        ...(typeof input.requireMfa === 'boolean' ? { requireMfa: input.requireMfa } : {}),
        ...(typeof input.mfaRememberDays === 'number' ? { mfaRememberDays: input.mfaRememberDays } : {}),
        allowedDomains: Array.isArray(input.allowedDomains) ? input.allowedDomains : current.allowedDomains,
        ...(typeof input.domain === 'string'
          ? {
              domain: nextDomain,
              ...(domainChanged ? { domainVerifiedAt: null } : {}),
            }
          : {}),
      },
    });

    await writePlatformAudit(actorId, 'PLATFORM_SSO_CONFIG_UPDATED', 'PlatformSettings', updated.id, {
      ssoEnabled: updated.ssoEnabled,
      enforceSso: updated.enforceSso,
      ssoProvider: updated.ssoProvider,
      requireMfa: updated.requireMfa,
    });

    return updated;
  }

  public static async startDomainVerification(actorId: string, domainInput?: string) {
    const settings = await this.getOrCreate();
    const domain = (domainInput || settings.domain || '').trim().toLowerCase();
    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
      throw new Error('Provide a valid operator domain such as example.com');
    }
    const token = settings.domainVerificationToken || `nxtwork-verify=${crypto.randomBytes(16).toString('hex')}`;
    const updated = await prisma.platformSettings.update({
      where: { id: settings.id },
      data: {
        domain,
        domainVerificationToken: token,
        domainVerifiedAt: settings.domain === domain ? settings.domainVerifiedAt : null,
      },
    });
    await writePlatformAudit(actorId, 'PLATFORM_DOMAIN_VERIFICATION_STARTED', 'PlatformSettings', updated.id, {
      domain,
    });
    return {
      domain: updated.domain,
      domainVerificationToken: updated.domainVerificationToken,
      domainVerifiedAt: updated.domainVerifiedAt,
      dnsRecordName: domain,
      dnsRecordType: 'TXT',
      dnsRecordValue: token,
    };
  }

  public static async verifyDomainDns(actorId: string) {
    const settings = await this.getOrCreate();
    if (!settings.domain || !settings.domainVerificationToken) {
      throw new Error('Start domain verification first and publish the TXT record.');
    }
    let records: string[][] = [];
    try {
      records = await dns.resolveTxt(settings.domain);
    } catch {
      throw new Error(`No TXT records found for ${settings.domain}. Publish ${settings.domainVerificationToken} and retry.`);
    }
    const flat = records.map((parts) => parts.join('')).map((v) => v.trim());
    if (!flat.includes(settings.domainVerificationToken)) {
      throw new Error(`TXT record for ${settings.domain} does not match the issued verification token.`);
    }
    const updated = await prisma.platformSettings.update({
      where: { id: settings.id },
      data: { domainVerifiedAt: new Date() },
    });
    await writePlatformAudit(actorId, 'PLATFORM_DOMAIN_VERIFIED', 'PlatformSettings', updated.id, {
      domain: settings.domain,
    });
    return {
      domain: updated.domain,
      domainVerifiedAt: updated.domainVerifiedAt,
    };
  }

  public static async findEnabledSsoForDomain(domain: string) {
    const settings = await this.getOrCreate();
    if (!settings.ssoEnabled) return null;
    const normalized = domain.toLowerCase();
    const matchesDomain = settings.domain?.toLowerCase() === normalized;
    const matchesAllowed = (settings.allowedDomains || []).some((d) => d.toLowerCase() === normalized);
    if (!matchesDomain && !matchesAllowed) return null;
    return settings;
  }

  public static async listAuditLogs(query: PlatformLogQuery) {
    const limit = query.limit ?? 10;
    const offset = query.offset ?? 0;
    const where: Prisma.PlatformAuditLogWhereInput = {};

    if (query.action) where.action = query.action;
    else if (query.failedOnly) where.action = { contains: 'FAIL', mode: 'insensitive' };
    if (query.entityType) where.entityType = query.entityType;
    if (query.q) {
      where.OR = [
        { action: { contains: query.q, mode: 'insensitive' } },
        { entityType: { contains: query.q, mode: 'insensitive' } },
        { entityId: { contains: query.q, mode: 'insensitive' } },
        { actor: { email: { contains: query.q, mode: 'insensitive' } } },
        { actor: { displayName: { contains: query.q, mode: 'insensitive' } } },
      ];
    }
    const createdAt = parseLogDateRange(query.startDate, query.endDate);
    if (createdAt) where.createdAt = createdAt;

    const [logs, total] = await Promise.all([
      prisma.platformAuditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
        include: {
          actor: { select: { id: true, email: true, displayName: true } },
        },
      }),
      prisma.platformAuditLog.count({ where }),
    ]);

    return { logs, total, limit, offset };
  }
}
