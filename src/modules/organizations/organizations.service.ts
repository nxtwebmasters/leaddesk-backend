import crypto from 'crypto';
import dns from 'dns/promises';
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

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export class OrganizationsService {
  static async createOrganization(userId: string, input: CreateOrgInput) {
    const slug = `${slugify(input.name)}-${crypto.randomBytes(3).toString('hex')}`;

    const org = await prisma.organization.create({
      data: {
        name: input.name,
        slug,
        domain: input.domain || null,
        logoUrl: input.logoUrl || null,
      },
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
        organization: true,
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
          include: {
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

  static async getOrganizationDetails(orgId: string) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      include: {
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
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!org) {
      throw new Error('Organization not found');
    }

    return org;
  }

  static async updateOrganization(orgId: string, input: UpdateOrgInput) {
    return prisma.organization.update({
      where: { id: orgId },
      data: {
        ...(input.name ? { name: input.name } : {}),
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
      },
    });
  }

  static async createWorkspace(orgId: string, input: CreateWorkspaceInput) {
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
      throw new Error('Workspace not found in this organization');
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

  static async inviteMember(orgId: string, invitedById: string, input: InviteMemberInput) {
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
        token,
        expiresAt,
        invitedById,
      },
    });

    const emailResult = await EmailService.sendInvitationEmail({
      toEmail: invitation.email,
      organizationName: org?.name || 'Nxt Work Suite Organization',
      inviterName: inviter?.displayName || 'Organization Admin',
      role: invitation.role,
      title: invitation.title,
      department: invitation.department,
      token: invitation.token,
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
      emailSent: emailResult.sent,
      emailError: emailResult.error || null,
    };
  }

  static async previewInvitation(token: string) {
    const invitation = await prisma.orgInvitation.findUnique({
      where: { token },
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

  static async resendInvitation(orgId: string, inviteId: string, actorId: string) {
    const existing = await prisma.orgInvitation.findFirst({
      where: { id: inviteId, orgId },
      include: { organization: { select: { name: true } } },
    });
    if (!existing) {
      throw new Error('Invitation not found');
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const [updated, actor] = await Promise.all([
      prisma.orgInvitation.update({
        where: { id: existing.id },
        data: { expiresAt },
      }),
      prisma.user.findUnique({ where: { id: actorId }, select: { displayName: true } }),
    ]);

    const emailResult = await EmailService.sendInvitationEmail({
      toEmail: updated.email,
      organizationName: existing.organization.name,
      inviterName: actor?.displayName || 'Organization Admin',
      role: updated.role,
      title: updated.title,
      department: updated.department,
      token: updated.token,
      expiresAt: updated.expiresAt,
      orgId,
      invitedById: actorId,
    });

    return {
      ...updated,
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
      where: { token },
      include: { organization: true },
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
      include: { organization: true },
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
          organization: true,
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
    actorRole: OrgRole,
    input: UpdateMemberRoleInput
  ) {
    const existing = await prisma.orgMembership.findUnique({
      where: { id: membershipId },
    });

    if (!existing || existing.orgId !== orgId) {
      throw new Error('Organization membership not found');
    }

    if (existing.role === OrgRole.OWNER && actorRole !== OrgRole.OWNER) {
      throw new Error('Only an Organization Owner can modify an Owner membership');
    }

    if (input.role === OrgRole.OWNER && actorRole !== OrgRole.OWNER) {
      throw new Error('Only an Organization Owner can assign the OWNER role');
    }

    if (existing.role === OrgRole.OWNER && input.role && input.role !== OrgRole.OWNER) {
      const ownerCount = await prisma.orgMembership.count({
        where: { orgId, role: OrgRole.OWNER },
      });
      if (ownerCount <= 1) {
        throw new Error('Cannot demote the sole owner of an organization');
      }
    }

    const granted =
      input.grantedPermissions !== undefined
        ? sanitizePermissionList(input.grantedPermissions)
        : undefined;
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
      action: 'MEMBER_ROLE_CHANGED',
      entityType: 'OrgMembership',
      entityId: membershipId,
      payload: { role: input.role, title: input.title },
    });
    return updatedMember;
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

    const sanitized = sanitizePermissionList(input.permissions);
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

  static async resetRolePolicy(orgId: string, role: OrgRole) {
    const def = DEFAULT_ROLE_DEFINITIONS[role as keyof typeof DEFAULT_ROLE_DEFINITIONS];
    if (!def) {
      throw new Error('Invalid role specified');
    }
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

  static async removeMember(orgId: string, membershipId: string) {
    const membership = await prisma.orgMembership.findUnique({
      where: { id: membershipId },
    });

    if (!membership || membership.orgId !== orgId) {
      throw new Error('Membership not found');
    }

    if (membership.role === OrgRole.OWNER) {
      const ownerCount = await prisma.orgMembership.count({
        where: { orgId, role: OrgRole.OWNER },
      });
      if (ownerCount <= 1) {
        throw new Error('Cannot remove the sole owner of an organization');
      }
    }

    const removed = await prisma.orgMembership.delete({
      where: { id: membershipId },
    });
    await AuditService.logSafe({
      orgId,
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
      include: {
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
        domainVerifiedAt: true,
        domainVerificationToken: true,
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
        allowedDomains: true,
        scimEnabled: true,
        scimApiKey: true,
      },
    });

    if (!org) throw new Error('Organization not found');

    const { scimApiKey, ...safeOrg } = org;
    const baseHost = hostUrl || 'http://localhost:4000';
    return {
      ...safeOrg,
      hasScimApiKey: Boolean(scimApiKey),
      spEntityId: `${baseHost}/api/v1/auth/sso/metadata/${org.id}`,
      spAcsUrl: `${baseHost}/api/v1/auth/sso/callback`,
      spMetadataUrl: `${baseHost}/api/v1/auth/sso/metadata/${org.id}`,
      scimBaseUrl: `${baseHost}/scim/v2`,
    };
  }

  static async updateSsoConfig(orgId: string, input: any) {
    const current = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { domainVerifiedAt: true },
    });
    if (!current) throw new Error('Organization not found');
    // ai_generated_code: SSO lockout is only permitted after DNS domain verification
    if (input.enforceSso && !current.domainVerifiedAt) {
      throw new Error('Verify the organization domain via DNS TXT before enforcing SSO.');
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
        allowedDomains: Array.isArray(input.allowedDomains) ? input.allowedDomains : [],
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
        allowedDomains: true,
      },
    });

    await AuditService.logSafe({
      orgId,
      action: 'SSO_CONFIG_UPDATED',
      entityType: 'Organization',
      entityId: orgId,
      payload: { ssoEnabled: updated.ssoEnabled, enforceSso: updated.enforceSso, ssoProvider: updated.ssoProvider },
    });
    return updated;
  }

  // ai_generated_code: Issue or rotate a DNS TXT verification token for the organization primary domain
  static async startDomainVerification(orgId: string, domainInput?: string) {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) throw new Error('Organization not found');
    const domain = (domainInput || org.domain || '').trim().toLowerCase();
    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
      throw new Error('Provide a valid corporate domain such as acme.com');
    }
    const token = org.domainVerificationToken || `nxtwork-verify=${crypto.randomBytes(16).toString('hex')}`;
    const updated = await prisma.organization.update({
      where: { id: orgId },
      data: {
        domain,
        domainVerificationToken: token,
        domainVerifiedAt: org.domain === domain ? org.domainVerifiedAt : null,
      },
      select: { id: true, domain: true, domainVerificationToken: true, domainVerifiedAt: true },
    });
    return {
      ...updated,
      dnsRecordName: domain,
      dnsRecordType: 'TXT',
      dnsRecordValue: token,
    };
  }

  // ai_generated_code: Confirm DNS TXT record matches the issued domain verification token
  static async verifyDomainDns(orgId: string) {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, domain: true, domainVerificationToken: true },
    });
    if (!org?.domain || !org.domainVerificationToken) {
      throw new Error('Start domain verification first and publish the TXT record.');
    }
    let records: string[][] = [];
    try {
      records = await dns.resolveTxt(org.domain);
    } catch {
      throw new Error(`No TXT records found for ${org.domain}. Publish ${org.domainVerificationToken} and retry.`);
    }
    const flat = records.map((parts) => parts.join('')).map((v) => v.trim());
    if (!flat.includes(org.domainVerificationToken)) {
      throw new Error(`TXT record for ${org.domain} does not match the issued verification token.`);
    }
    const updated = await prisma.organization.update({
      where: { id: orgId },
      data: { domainVerifiedAt: new Date() },
      select: { id: true, domain: true, domainVerifiedAt: true },
    });
    await AuditService.logSafe({
      orgId,
      action: 'DOMAIN_VERIFIED',
      entityType: 'Organization',
      entityId: orgId,
      payload: { domain: org.domain },
    });
    return updated;
  }

  static async generateScimToken(orgId: string) {
    const token = `ld_scim_${crypto.randomBytes(24).toString('hex')}`;
    const org = await prisma.organization.update({
      where: { id: orgId },
      data: {
        scimApiKey: token,
        scimEnabled: true,
      },
      select: {
        id: true,
        scimEnabled: true,
        scimApiKey: true,
      },
    });
    return org;
  }

  static async revokeScimToken(orgId: string) {
    const org = await prisma.organization.update({
      where: { id: orgId },
      data: {
        scimApiKey: null,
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
