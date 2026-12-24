import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { OrgRole } from '@prisma/client';
import { AuditService } from '../compliance/audit.service';
import {
  CreateOrgInput,
  UpdateOrgInput,
  CreateWorkspaceInput,
  CreateTeamInput,
  InviteMemberInput,
  UpdateMemberRoleInput,
  UpdateRolePolicyInput,
} from './organizations.types';
import {
  DEFAULT_ROLE_DEFINITIONS,
  PERMISSIONS_CATALOG,
  resolveEffectivePermissions,
  sanitizePermissionList,
} from './rbac.catalog';
import { EmailService } from '../email/email.service';
import { TokenService } from '../auth/token.service';
import { OrgDomainsService } from './org-domains.service';

// ai_generated_code: organization columns that are safe to return to any member (no keys, certificates or tokens)
const PUBLIC_ORG_SELECT = {
  id: true,
  name: true,
  slug: true,
  domain: true,
  logoUrl: true,
  status: true,
  ssoEnabled: true,
  enforceSso: true,
  requireMfa: true,
  scimEnabled: true,
  createdAt: true,
  updatedAt: true,
} as const;

const PUBLIC_INVITATION_SELECT = {
  id: true,
  orgId: true,
  email: true,
  role: true,
  title: true,
  department: true,
  expiresAt: true,
  invitedById: true,
  createdAt: true,
} as const;

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ai_generated_code: rules that stop an administrator from giving out more access than they have
export interface OrgActor {
  userId: string;
  role: OrgRole;
  permissions: ReadonlySet<string>;
}

function forbidden(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 403 });
}

function isOrgAdministrator(role: OrgRole): boolean {
  return role === OrgRole.OWNER || role === OrgRole.ORG_ADMIN;
}

function assertCanAssignRole(actor: OrgActor, role: OrgRole): void {
  if (role === OrgRole.OWNER && actor.role !== OrgRole.OWNER) {
    throw forbidden('Only an Organization Owner can assign the OWNER role');
  }
  if (role === OrgRole.ORG_ADMIN && !isOrgAdministrator(actor.role)) {
    throw forbidden('Only an Organization Owner or Administrator can assign the ORG_ADMIN role');
  }
}

function assertCanManageMember(actor: OrgActor, target: { role: OrgRole }): void {
  if (target.role === OrgRole.OWNER && actor.role !== OrgRole.OWNER) {
    throw forbidden('Only an Organization Owner can modify an Owner membership');
  }
  if (target.role === OrgRole.ORG_ADMIN && !isOrgAdministrator(actor.role)) {
    throw forbidden('Only an Organization Owner or Administrator can modify an Administrator membership');
  }
}

function assertCanGrantPermissions(actor: OrgActor, requested: string[], current: string[]): void {
  if (actor.role === OrgRole.OWNER) return;
  const missing = requested.filter((p) => !current.includes(p) && !actor.permissions.has(p));
  if (missing.length > 0) {
    throw forbidden(`You can only grant permissions you have. Not allowed: ${missing.join(', ')}`);
  }
}

async function assertNotLastActiveOwner(orgId: string, membership: { id: string; role: OrgRole }, message: string) {
  if (membership.role !== OrgRole.OWNER) return;
  const otherOwners = await prisma.orgMembership.count({
    where: { orgId, role: OrgRole.OWNER, isActive: true, id: { not: membership.id }, user: { isActive: true } },
  });
  if (otherOwners === 0) throw new Error(message);
}

export class OrganizationsService {
  static async createOrganization(userId: string, input: CreateOrgInput) {
    const slug = `${slugify(input.name)}-${crypto.randomBytes(3).toString('hex')}`;

    const org = await prisma.organization.create({
      data: {
        name: input.name,
        slug,
        domain: input.domain ? OrgDomainsService.normalize(input.domain) : null,
        logoUrl: input.logoUrl || null,
      },
      select: PUBLIC_ORG_SELECT,
    });

    // Create primary workspace
    const workspace = await prisma.workspace.create({
      data: {
        name: 'Core Engineering',
        slug: 'core-eng',
        description: 'Primary engineering workspace',
        orgId: org.id,
      },
    });

    // Create primary squad
    await prisma.team.create({
      data: {
        name: 'Platform Pod',
        description: 'Foundational platform team',
        workspaceId: workspace.id,
        leadUserId: userId,
      },
    });

    // Assign creating user as OWNER
    const membership = await prisma.orgMembership.create({
      data: {
        orgId: org.id,
        userId,
        role: OrgRole.OWNER,
        title: 'Founder / Engineering Lead',
        department: 'Executive',
      },
      include: {
        organization: { select: PUBLIC_ORG_SELECT },
      },
    });

    return {
      organization: org,
      membership,
    };
  }

  static async getMyOrganizations(userId: string) {
    const memberships = await prisma.orgMembership.findMany({
      where: { userId, isActive: true },
      include: {
        organization: {
          select: {
            ...PUBLIC_ORG_SELECT,
            rolePolicies: true,
            workspaces: {
              include: {
                teams: true,
              },
            },
            _count: {
              select: {
                memberships: true,
                workspaces: true,
              },
            },
          },
        },
      },
      orderBy: { joinedAt: 'asc' },
    });

    return memberships.map((m: any) => {
      const rolePolicy = (m.organization.rolePolicies || []).find(
        (p: any) => p.role === m.role
      );
      const roleTemplate = DEFAULT_ROLE_DEFINITIONS[m.role as keyof typeof DEFAULT_ROLE_DEFINITIONS];
      const effectivePermissions = resolveEffectivePermissions(
        m.role,
        rolePolicy ? rolePolicy.permissions : null,
        m.grantedPermissions,
        m.revokedPermissions
      );
      return {
        membershipId: m.id,
        role: m.role,
        roleDisplayName: rolePolicy?.displayName || roleTemplate?.displayName || m.role,
        roleDescription: rolePolicy?.description || roleTemplate?.description || '',
        effectivePermissions,
        grantedPermissions: m.grantedPermissions || [],
        revokedPermissions: m.revokedPermissions || [],
        title: m.title,
        department: m.department,
        organization: m.organization,
      };
    });
  }

  static async getOrganizationDetails(orgId: string, includeInvitations = false) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: {
        ...PUBLIC_ORG_SELECT,
        workspaces: {
          include: {
            teams: {
              include: {
                leadUser: {
                  select: {
                    id: true,
                    displayName: true,
                    email: true,
                  },
                },
              },
            },
          },
        },
        memberships: {
          include: {
            user: {
              select: {
                id: true,
                displayName: true,
                email: true,
                timezone: true,
              },
            },
            reportsTo: {
              include: {
                user: {
                  select: {
                    displayName: true,
                    email: true,
                  },
                },
              },
            },
          },
          orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
        },
        invitations: {
          where: { expiresAt: { gt: new Date() } },
          select: PUBLIC_INVITATION_SELECT,
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!org) {
      throw new Error('Organization not found');
    }

    return { ...org, invitations: includeInvitations ? org.invitations : [] };
  }

  static async updateOrganization(orgId: string, input: UpdateOrgInput) {
    return prisma.organization.update({
      where: { id: orgId },
      data: {
        ...(input.name ? { name: input.name } : {}),
        // Display value only. SSO and SCIM rely on verified rows in organization_domains.
        ...(input.domain !== undefined ? { domain: OrgDomainsService.normalize(input.domain) || null } : {}),
        ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
      },
      select: PUBLIC_ORG_SELECT,
    });
  }

  static async createWorkspace(orgId: string, input: CreateWorkspaceInput) {
    if (input.parentId) {
      const parent = await prisma.workspace.findFirst({ where: { id: input.parentId, orgId }, select: { id: true } });
      if (!parent) throw Object.assign(new Error('Parent workspace not found in this organization'), { statusCode: 404 });
    }
    const slug = `${slugify(input.name)}-${crypto.randomBytes(2).toString('hex')}`;
    return prisma.workspace.create({
      data: {
        name: input.name,
        slug,
        description: input.description,
        parentId: input.parentId || null,
        orgId,
      },
    });
  }

  static async createTeam(orgId: string, workspaceId: string, input: CreateTeamInput) {
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, orgId },
      select: { id: true },
    });
    if (!workspace) {
      throw Object.assign(new Error('Workspace not found in this organization'), { statusCode: 404 });
    }
    if (input.leadUserId) {
      const lead = await prisma.orgMembership.findFirst({
        where: { orgId, userId: input.leadUserId, isActive: true },
        select: { id: true },
      });
      if (!lead) throw forbidden('The team lead must be an active member of this organization');
    }
    return prisma.team.create({
      data: {
        name: input.name,
        description: input.description,
        workspaceId,
        leadUserId: input.leadUserId || null,
      },
    });
  }

  static async inviteMember(orgId: string, actor: OrgActor, input: InviteMemberInput) {
    assertCanAssignRole(actor, input.role);
    const invitedById = actor.userId;
    // Check if user is already a member
    const existingUser = await prisma.user.findUnique({
      where: { email: input.email },
    });

    if (existingUser) {
      const existingMembership = await prisma.orgMembership.findUnique({
        where: {
          orgId_userId: {
            orgId,
            userId: existingUser.id,
          },
        },
      });

      if (existingMembership) {
        throw new Error('User is already a member of this organization');
      }
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 day expiration

    const [org, inviter] = await Promise.all([
      prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } }),
      prisma.user.findUnique({ where: { id: invitedById }, select: { displayName: true } }),
    ]);

    const invitation = await prisma.orgInvitation.create({
      data: {
        orgId,
        email: input.email,
        role: input.role,
        title: input.title || null,
        department: input.department || null,
        tokenHash: TokenService.hashToken(token),
        expiresAt,
        invitedById,
      },
      select: PUBLIC_INVITATION_SELECT,
    });

    const emailResult = await EmailService.sendInvitationEmail({
      toEmail: invitation.email,
      organizationName: org?.name || 'Nxt Work Suite Organization',
      inviterName: inviter?.displayName || 'Organization Admin',
      role: invitation.role,
      title: invitation.title,
      department: invitation.department,
      token,
      expiresAt: invitation.expiresAt,
      orgId,
      invitedById,
    });

    await AuditService.logSafe({
      orgId,
      userId: invitedById,
      action: 'INVITE_SENT',
      entityType: 'OrgInvitation',
      entityId: invitation.id,
      payload: { email: input.email, role: input.role },
    });

    return {
      ...invitation,
      token,
      emailSent: emailResult.sent,
      emailError: emailResult.error || null,
    };
  }

  static async previewInvitation(token: string) {
    const invitation = await prisma.orgInvitation.findUnique({
      where: { tokenHash: TokenService.hashToken(token) },
      include: { organization: { select: { id: true, name: true, slug: true } } },
    });

    if (!invitation) {
      throw new Error('Invitation link is invalid or has already been accepted.');
    }

    if (invitation.expiresAt < new Date()) {
      throw new Error('This invitation link has expired. Please ask your administrator to resend it.');
    }

    const [inviter, existingUser] = await Promise.all([
      prisma.user.findUnique({ where: { id: invitation.invitedById }, select: { displayName: true } }),
      prisma.user.findUnique({ where: { email: invitation.email }, select: { id: true } }),
    ]);

    return {
      email: invitation.email,
      role: invitation.role,
      title: invitation.title,
      department: invitation.department,
      expiresAt: invitation.expiresAt,
      organizationId: invitation.organization.id,
      organizationName: invitation.organization.name,
      organizationSlug: invitation.organization.slug,
      inviterName: inviter?.displayName || 'Organization Admin',
      userExists: !!existingUser,
    };
  }

  static async resendInvitation(orgId: string, inviteId: string, actor: OrgActor) {
    const actorId = actor.userId;
    const existing = await prisma.orgInvitation.findFirst({
      where: { id: inviteId, orgId },
      include: { organization: { select: { name: true } } },
    });
    if (!existing) {
      throw new Error('Invitation not found');
    }

    // The new link is returned to the sender, so resending needs the same rights as inviting
    assertCanAssignRole(actor, existing.role);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);
    // ai_generated_code: only the hash is stored, so resending issues a new link and retires the old one
    const token = crypto.randomBytes(32).toString('hex');

    const [updated, sender] = await Promise.all([
      prisma.orgInvitation.update({
        where: { id: existing.id },
        data: { expiresAt, tokenHash: TokenService.hashToken(token) },
        select: PUBLIC_INVITATION_SELECT,
      }),
      prisma.user.findUnique({ where: { id: actorId }, select: { displayName: true } }),
    ]);

    const emailResult = await EmailService.sendInvitationEmail({
      toEmail: updated.email,
      organizationName: existing.organization.name,
      inviterName: sender?.displayName || 'Organization Admin',
      role: updated.role,
      title: updated.title,
      department: updated.department,
      token,
      expiresAt: updated.expiresAt,
      orgId,
      invitedById: actorId,
    });

    return {
      ...updated,
      token,
      emailSent: emailResult.sent,
      emailError: emailResult.error || null,
    };
  }

  static async revokeInvitation(orgId: string, inviteId: string) {
    const existing = await prisma.orgInvitation.findFirst({
      where: { id: inviteId, orgId },
    });
    if (!existing) {
      throw new Error('Invitation not found');
    }
    await prisma.orgInvitation.delete({ where: { id: existing.id } });
  }

  static async acceptInvitation(userId: string, token: string) {
    const invitation = await prisma.orgInvitation.findUnique({
      where: { tokenHash: TokenService.hashToken(token) },
    });

    if (!invitation) {
      throw new Error('Invalid invitation link');
    }

    if (invitation.expiresAt < new Date()) {
      throw new Error('Invitation has expired');
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true },
    });

    if (!user) {
      throw new Error('User account not found');
    }

    if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
      throw new Error(`This invitation was sent to ${invitation.email}. Please sign in with that email address.`);
    }

    const existingMembership = await prisma.orgMembership.findUnique({
      where: {
        orgId_userId: {
          orgId: invitation.orgId,
          userId,
        },
      },
      include: { organization: { select: PUBLIC_ORG_SELECT } },
    });

    const membership =
      existingMembership ||
      (await prisma.orgMembership.create({
        data: {
          orgId: invitation.orgId,
          userId,
          role: invitation.role,
          title: invitation.title || 'Team Member',
          department: invitation.department || null,
        },
        include: {
          organization: { select: PUBLIC_ORG_SELECT },
        },
      }));

    // Delete used invitation
    await prisma.orgInvitation.delete({
      where: { id: invitation.id },
    });

    return membership;
  }

  static async updateMember(
    orgId: string,
    membershipId: string,
    actor: OrgActor,
    input: UpdateMemberRoleInput
  ) {
    const existing = await prisma.orgMembership.findUnique({
      where: { id: membershipId },
    });

    if (!existing || existing.orgId !== orgId) {
      throw new Error('Organization membership not found');
    }

    assertCanManageMember(actor, existing);
    if (input.role && input.role !== existing.role) {
      assertCanAssignRole(actor, input.role);
      if (existing.userId === actor.userId && actor.role !== OrgRole.OWNER) {
        throw forbidden('You cannot change your own role');
      }
      await assertNotLastActiveOwner(orgId, existing, 'Cannot demote the sole owner of an organization');
    }
    if (input.reportsToId) {
      await this.assertValidManager(orgId, membershipId, input.reportsToId);
    }

    const granted =
      input.grantedPermissions !== undefined
        ? sanitizePermissionList(input.grantedPermissions)
        : undefined;
    if (granted) assertCanGrantPermissions(actor, granted, existing.grantedPermissions);
    const revoked =
      input.revokedPermissions !== undefined
        ? sanitizePermissionList(input.revokedPermissions).filter(
            (p) => !(granted || []).includes(p)
          )
        : undefined;

    const updatedMember = await prisma.orgMembership.update({
      where: { id: membershipId },
      data: {
        ...(input.role ? { role: input.role } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.department !== undefined ? { department: input.department } : {}),
        ...(input.reportsToId !== undefined ? { reportsToId: input.reportsToId } : {}),
        ...(granted !== undefined ? { grantedPermissions: granted } : {}),
        ...(revoked !== undefined ? { revokedPermissions: revoked } : {}),
      },
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            email: true,
          },
        },
      },
    });
    await AuditService.logSafe({
      orgId,
      userId: actor.userId,
      action: 'MEMBER_ROLE_CHANGED',
      entityType: 'OrgMembership',
      entityId: membershipId,
      payload: { role: input.role, title: input.title },
    });
    return updatedMember;
  }

  // ai_generated_code: a manager must be in the same organization, and reporting lines must not form a loop
  private static async assertValidManager(orgId: string, membershipId: string, managerId: string): Promise<void> {
    const members = await prisma.orgMembership.findMany({ where: { orgId }, select: { id: true, reportsToId: true } });
    const reportsTo = new Map(members.map((m) => [m.id, m.reportsToId]));
    if (!reportsTo.has(managerId)) throw forbidden('The manager must be a member of this organization');
    const seen = new Set<string>();
    for (let id: string | null | undefined = managerId; id && !seen.has(id); id = reportsTo.get(id)) {
      if (id === membershipId) throw new Error('A member cannot report to themselves or to someone who reports to them');
      seen.add(id);
    }
  }

  static async getRbacMatrix(orgId: string) {
    const customPolicies = await prisma.orgRolePolicy.findMany({
      where: { orgId },
    });
    const policyMap = new Map(customPolicies.map((p) => [p.role, p]));

    const roles = (Object.keys(DEFAULT_ROLE_DEFINITIONS) as Array<keyof typeof DEFAULT_ROLE_DEFINITIONS>).map(
      (roleKey) => {
        const def = DEFAULT_ROLE_DEFINITIONS[roleKey];
        const custom = policyMap.get(roleKey as OrgRole);
        const permissions =
          roleKey === 'OWNER'
            ? [...def.defaultPermissions]
            : custom
              ? sanitizePermissionList(custom.permissions)
              : [...def.defaultPermissions];

        return {
          role: def.role,
          displayName: custom?.displayName || def.displayName,
          description: custom?.description ?? def.description,
          isImmutable: def.isImmutable,
          isCustomized: !!custom && !def.isImmutable,
          permissions,
          defaultPermissions: def.defaultPermissions,
        };
      }
    );

    return {
      permissionsCatalog: PERMISSIONS_CATALOG,
      roles,
    };
  }

  static async updateRolePolicy(
    orgId: string,
    actor: OrgActor,
    role: OrgRole,
    input: UpdateRolePolicyInput
  ) {
    const def = DEFAULT_ROLE_DEFINITIONS[role as keyof typeof DEFAULT_ROLE_DEFINITIONS];
    if (!def) {
      throw new Error('Invalid role specified');
    }
    if (def.isImmutable) {
      throw new Error('The OWNER role has immutable full system access and cannot be restricted');
    }

    assertCanManageMember(actor, { role });
    const sanitized = sanitizePermissionList(input.permissions);
    const currentPolicy = await prisma.orgRolePolicy.findUnique({ where: { orgId_role: { orgId, role } } });
    assertCanGrantPermissions(actor, sanitized, currentPolicy?.permissions ?? [...def.defaultPermissions]);
    const saved = await prisma.orgRolePolicy.upsert({
      where: {
        orgId_role: { orgId, role },
      },
      create: {
        orgId,
        role,
        displayName: input.displayName || def.displayName,
        description: input.description ?? def.description,
        permissions: sanitized,
      },
      update: {
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        permissions: sanitized,
      },
    });

    await AuditService.logSafe({
      orgId,
      action: 'ROLE_POLICY_UPDATED',
      entityType: 'OrgRolePolicy',
      entityId: saved.id,
      payload: { role, permissions: saved.permissions },
    });

    return {
      role: saved.role,
      displayName: saved.displayName,
      description: saved.description || def.description,
      isImmutable: false,
      isCustomized: true,
      permissions: saved.permissions,
      defaultPermissions: def.defaultPermissions,
    };
  }

  static async resetRolePolicy(orgId: string, actor: OrgActor, role: OrgRole) {
    const def = DEFAULT_ROLE_DEFINITIONS[role as keyof typeof DEFAULT_ROLE_DEFINITIONS];
    if (!def) {
      throw new Error('Invalid role specified');
    }
    assertCanManageMember(actor, { role });
    const currentPolicy = await prisma.orgRolePolicy.findUnique({ where: { orgId_role: { orgId, role } } });
    if (currentPolicy) assertCanGrantPermissions(actor, [...def.defaultPermissions], currentPolicy.permissions);
    await prisma.orgRolePolicy.deleteMany({
      where: { orgId, role },
    });
    return {
      role: def.role,
      displayName: def.displayName,
      description: def.description,
      isImmutable: def.isImmutable,
      isCustomized: false,
      permissions: [...def.defaultPermissions],
      defaultPermissions: def.defaultPermissions,
    };
  }

  static async removeMember(orgId: string, actor: OrgActor, membershipId: string) {
    const membership = await prisma.orgMembership.findUnique({
      where: { id: membershipId },
    });

    if (!membership || membership.orgId !== orgId) {
      throw new Error('Membership not found');
    }

    assertCanManageMember(actor, membership);
    await assertNotLastActiveOwner(orgId, membership, 'Cannot remove the sole owner of an organization');

    const removed = await prisma.orgMembership.delete({
      where: { id: membershipId },
    });
    await AuditService.logSafe({
      orgId,
      userId: actor.userId,
      action: 'MEMBER_REMOVED',
      entityType: 'OrgMembership',
      entityId: membershipId,
      payload: { userId: membership.userId },
    });
    return removed;
  }

  static async getHierarchyTree(orgId: string) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: {
        ...PUBLIC_ORG_SELECT,
        workspaces: {
          include: {
            teams: {
              include: {
                leadUser: {
                  select: {
                    id: true,
                    displayName: true,
                    email: true,
                  },
                },
                memberships: {
                  include: {
                    orgMembership: {
                      include: {
                        user: {
                          select: {
                            id: true,
                            displayName: true,
                            email: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        memberships: {
          include: {
            user: {
              select: {
                id: true,
                displayName: true,
                email: true,
              },
            },
            directReports: {
              include: {
                user: {
                  select: {
                    displayName: true,
                    email: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!org) {
      throw new Error('Organization not found');
    }

    return org;
  }

  static async getSsoConfig(orgId: string, hostUrl?: string) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: {
        id: true,
        name: true,
        slug: true,
        domain: true,
        ssoEnabled: true,
        ssoProvider: true,
        ssoEntityId: true,
        ssoLoginUrl: true,
        ssoAcsUrl: true,
        ssoCert: true,
        ssoMetadataUrl: true,
        enforceSso: true,
        requireMfa: true,
        mfaRememberDays: true,
        scimEnabled: true,
        scimApiKeyHash: true,
      },
    });

    if (!org) throw new Error('Organization not found');

    const { scimApiKeyHash, ...safeOrg } = org;
    const domains = await OrgDomainsService.list(orgId);
    const primary = domains.find((d) => d.domain === org.domain);
    const baseHost = hostUrl || 'http://localhost:4000';
    return {
      ...safeOrg,
      domainVerifiedAt: primary?.verifiedAt ?? null,
      domainVerificationToken: primary?.verificationToken ?? null,
      domains,
      allowedDomains: domains.map((d) => d.domain),
      hasScimApiKey: Boolean(scimApiKeyHash),
      spEntityId: `${baseHost}/api/v1/auth/sso/metadata/${org.id}`,
      spAcsUrl: `${baseHost}/api/v1/auth/sso/callback`,
      spMetadataUrl: `${baseHost}/api/v1/auth/sso/metadata/${org.id}`,
      scimBaseUrl: `${baseHost}/scim/v2`,
    };
  }

  static async updateSsoConfig(orgId: string, input: any) {
    const current = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { domain: true },
    });
    if (!current) throw new Error('Organization not found');
    if (Array.isArray(input.allowedDomains)) {
      await OrgDomainsService.sync(orgId, input.allowedDomains, current.domain);
    }
    // ai_generated_code: SSO lockout is only permitted after DNS domain verification
    if (input.enforceSso && !(await OrgDomainsService.hasVerifiedDomain(orgId))) {
      throw new Error('Verify an organization domain via DNS TXT before enforcing SSO.');
    }

    const updated = await prisma.organization.update({
      where: { id: orgId },
      data: {
        ssoEnabled: input.ssoEnabled ?? false,
        ssoProvider: input.ssoProvider || null,
        ssoEntityId: input.ssoEntityId || null,
        ssoLoginUrl: input.ssoLoginUrl || null,
        ssoAcsUrl: input.ssoAcsUrl || null,
        ssoCert: input.ssoCert || null,
        ssoMetadataUrl: input.ssoMetadataUrl || null,
        enforceSso: input.enforceSso ?? false,
        ...(typeof input.requireMfa === 'boolean' ? { requireMfa: input.requireMfa } : {}),
        ...(typeof input.mfaRememberDays === 'number' ? { mfaRememberDays: input.mfaRememberDays } : {}),
      },
      select: {
        id: true,
        ssoEnabled: true,
        ssoProvider: true,
        ssoEntityId: true,
        ssoLoginUrl: true,
        ssoAcsUrl: true,
        ssoCert: true,
        ssoMetadataUrl: true,
        enforceSso: true,
        requireMfa: true,
        mfaRememberDays: true,
      },
    });
    const domains = await OrgDomainsService.list(orgId);

    await AuditService.logSafe({
      orgId,
      action: 'SSO_CONFIG_UPDATED',
      entityType: 'Organization',
      entityId: orgId,
      payload: { ssoEnabled: updated.ssoEnabled, enforceSso: updated.enforceSso, ssoProvider: updated.ssoProvider },
    });
    return { ...updated, domains, allowedDomains: domains.map((d) => d.domain) };
  }

  // ai_generated_code: Issue a DNS TXT verification token for one organization domain
  static async startDomainVerification(orgId: string, domainInput?: string) {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { domain: true } });
    if (!org) throw new Error('Organization not found');
    const claim = await OrgDomainsService.claim(orgId, domainInput || org.domain || '');
    if (!org.domain) {
      await prisma.organization.update({ where: { id: orgId }, data: { domain: claim.domain } });
    }
    return {
      id: orgId,
      domain: claim.domain,
      domainVerificationToken: claim.verificationToken,
      domainVerifiedAt: claim.verifiedAt,
      dnsRecordName: claim.domain,
      dnsRecordType: 'TXT',
      dnsRecordValue: claim.verificationToken,
    };
  }

  // ai_generated_code: Confirm the DNS TXT record for one organization domain
  static async verifyDomainDns(orgId: string, domainInput?: string) {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { domain: true } });
    const verified = await OrgDomainsService.verifyDns(orgId, domainInput || org?.domain || '');
    return { id: orgId, domain: verified.domain, domainVerifiedAt: verified.verifiedAt };
  }

  static async generateScimToken(orgId: string) {
    const token = `ld_scim_${crypto.randomBytes(24).toString('hex')}`;
    const org = await prisma.organization.update({
      where: { id: orgId },
      data: {
        scimApiKeyHash: TokenService.hashToken(token),
        scimEnabled: true,
      },
      select: {
        id: true,
        scimEnabled: true,
      },
    });
    // The raw key is returned once and cannot be read again
    return { ...org, scimApiKey: token };
  }

  static async revokeScimToken(orgId: string) {
    const org = await prisma.organization.update({
      where: { id: orgId },
      data: {
        scimApiKeyHash: null,
        scimEnabled: false,
      },
      select: {
        id: true,
        scimEnabled: true,
      },
    });
    return org;
  }
}
