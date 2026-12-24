import crypto from 'crypto';
import { OrgRole, OrganizationStatus } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { OrganizationsService, OrgActor } from '../organizations/organizations.service';
import { getAppBaseUrl } from '../email/email.service';
import { CreatePlatformTenantInput, PlatformTenantQuery } from './platform.types';
import { writePlatformAudit } from './platform-settings.service';

const TENANT_METADATA_SELECT = {
  id: true,
  name: true,
  slug: true,
  domain: true,
  status: true,
  ssoEnabled: true,
  scimEnabled: true,
  createdAt: true,
  updatedAt: true,
  memberships: {
    where: { role: OrgRole.OWNER, isActive: true },
    select: {
      user: {
        select: {
          id: true,
          email: true,
          displayName: true,
        },
      },
    },
  },
  _count: {
    select: {
      memberships: true,
    },
  },
} as const;

function mapTenant(org: any) {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    domain: org.domain,
    status: org.status,
    ssoEnabled: org.ssoEnabled,
    scimEnabled: org.scimEnabled,
    memberCount: org._count?.memberships ?? 0,
    owners: (org.memberships || []).map((m: any) => m.user),
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,
  };
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ai_generated_code: the platform administrator invites the first owner of a tenant, so it acts with owner rights
function platformActor(userId: string): OrgActor {
  return { userId, role: OrgRole.OWNER, permissions: new Set<string>() };
}

export class PlatformService {
  public static async listTenants(query: PlatformTenantQuery) {
    const where: any = {};
    if (query.status) where.status = query.status;
    if (query.q) {
      where.OR = [
        { name: { contains: query.q, mode: 'insensitive' } },
        { slug: { contains: query.q, mode: 'insensitive' } },
        { domain: { contains: query.q, mode: 'insensitive' } },
      ];
    }

    const limit = query.limit ?? 10;
    const offset = query.offset ?? 0;
    const searchWhere: any = {};
    if (query.q) searchWhere.OR = where.OR;
    const [orgs, total, active, suspended] = await Promise.all([
      prisma.organization.findMany({
        where,
        select: TENANT_METADATA_SELECT,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.organization.count({ where }),
      query.status === OrganizationStatus.SUSPENDED
        ? Promise.resolve(0)
        : prisma.organization.count({ where: { ...searchWhere, status: OrganizationStatus.ACTIVE } }),
      query.status === OrganizationStatus.ACTIVE
        ? Promise.resolve(0)
        : prisma.organization.count({ where: { ...searchWhere, status: OrganizationStatus.SUSPENDED } }),
    ]);

    return {
      tenants: orgs.map(mapTenant),
      total,
      active,
      suspended,
      limit,
      offset,
    };
  }

  public static async getTenant(orgId: string) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: TENANT_METADATA_SELECT,
    });
    if (!org) throw new Error('Tenant not found');
    return mapTenant(org);
  }

  public static async createTenant(actorId: string, input: CreatePlatformTenantInput) {
    const slug = `${slugify(input.name)}-${crypto.randomBytes(3).toString('hex')}`;
    const org = await prisma.organization.create({
      data: {
        name: input.name,
        slug,
        domain: input.domain || null,
        status: 'ACTIVE',
      },
    });

    const workspace = await prisma.workspace.create({
      data: {
        name: 'Core Engineering',
        slug: 'core-eng',
        description: 'Primary engineering workspace',
        orgId: org.id,
      },
    });

    await prisma.team.create({
      data: {
        name: 'Platform Pod',
        description: 'Foundational platform team',
        workspaceId: workspace.id,
      },
    });

    const invitation = await OrganizationsService.inviteMember(org.id, platformActor(actorId), {
      email: input.ownerEmail.toLowerCase().trim(),
      role: OrgRole.OWNER,
      title: input.ownerName?.trim() || 'Organization Owner',
      department: 'Executive',
    });

    await writePlatformAudit(actorId, 'TENANT_CREATED', 'Organization', org.id, {
      name: org.name,
      ownerEmail: input.ownerEmail,
      emailSent: invitation.emailSent,
    });

    const tenant = await this.getTenant(org.id);
    return {
      tenant,
      ownerInvitation: {
        email: invitation.email,
        expiresAt: invitation.expiresAt,
        token: invitation.token,
        emailSent: invitation.emailSent,
        emailError: invitation.emailError,
        acceptUrl: `${getAppBaseUrl()}/accept-invite?token=${encodeURIComponent(invitation.token)}`,
      },
    };
  }

  public static async resendOwnerInvite(actorId: string, orgId: string) {
    const owner = await prisma.orgMembership.findFirst({
      where: { orgId, role: OrgRole.OWNER, isActive: true },
      select: { id: true },
    });
    if (owner) {
      throw new Error('This tenant already has an active owner.');
    }

    const invitation = await prisma.orgInvitation.findFirst({
      where: { orgId, role: OrgRole.OWNER },
      orderBy: { createdAt: 'desc' },
    });
    if (!invitation) {
      throw new Error('No pending owner invitation found for this tenant.');
    }

    const resent = await OrganizationsService.resendInvitation(orgId, invitation.id, platformActor(actorId));
    await writePlatformAudit(actorId, 'TENANT_OWNER_INVITE_RESENT', 'Organization', orgId, {
      ownerEmail: resent.email,
      emailSent: resent.emailSent,
    });

    return {
      email: resent.email,
      expiresAt: resent.expiresAt,
      token: resent.token,
      emailSent: resent.emailSent,
      emailError: resent.emailError,
      acceptUrl: `${getAppBaseUrl()}/accept-invite?token=${encodeURIComponent(resent.token)}`,
    };
  }

  public static async suspendTenant(actorId: string, orgId: string) {
    const org = await prisma.organization.update({
      where: { id: orgId },
      data: { status: 'SUSPENDED' },
      select: { id: true },
    });
    await writePlatformAudit(actorId, 'TENANT_SUSPENDED', 'Organization', org.id);
    return this.getTenant(orgId);
  }

  public static async restoreTenant(actorId: string, orgId: string) {
    const org = await prisma.organization.update({
      where: { id: orgId },
      data: { status: 'ACTIVE' },
      select: { id: true },
    });
    await writePlatformAudit(actorId, 'TENANT_RESTORED', 'Organization', org.id);
    return this.getTenant(orgId);
  }
}
