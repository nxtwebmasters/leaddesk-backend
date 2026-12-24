import crypto from 'crypto';
import dns from 'dns/promises';
import { prisma } from '../../common/prisma';
import { AuditService } from '../compliance/audit.service';

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

function issueVerificationToken(): string {
  return `nxtwork-verify=${crypto.randomBytes(16).toString('hex')}`;
}

// ai_generated_code: single source of truth for organization domain ownership (SSO, SCIM and login enforcement)
export class OrgDomainsService {
  public static normalize(domain: string): string {
    return domain.trim().toLowerCase().replace(/^@/, '');
  }

  public static emailDomain(email: string): string {
    return email.trim().toLowerCase().split('@')[1] || '';
  }

  /** Records a domain claim. It has no effect on SSO or SCIM until DNS verification succeeds. */
  public static async claim(orgId: string, domainInput: string) {
    const domain = this.normalize(domainInput);
    if (!DOMAIN_RE.test(domain)) {
      throw new Error('Provide a valid corporate domain such as acme.com');
    }
    return prisma.organizationDomain.upsert({
      where: { orgId_domain: { orgId, domain } },
      create: { orgId, domain, verificationToken: issueVerificationToken() },
      update: {},
    });
  }

  public static async list(orgId: string) {
    return prisma.organizationDomain.findMany({
      where: { orgId },
      select: { domain: true, verificationToken: true, verifiedAt: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Makes the claimed domains match the submitted list. The primary domain is always kept. */
  public static async sync(orgId: string, domains: string[], primaryDomain?: string | null) {
    const wanted = new Set(domains.map((d) => this.normalize(d)).filter(Boolean));
    if (primaryDomain) wanted.add(this.normalize(primaryDomain));
    for (const domain of wanted) {
      if (!DOMAIN_RE.test(domain)) throw new Error(`"${domain}" is not a valid domain.`);
    }
    for (const domain of wanted) await this.claim(orgId, domain);
    await prisma.organizationDomain.deleteMany({ where: { orgId, domain: { notIn: [...wanted] } } });
  }

  public static async hasVerifiedDomain(orgId: string): Promise<boolean> {
    return (await prisma.organizationDomain.count({ where: { orgId, verifiedAt: { not: null } } })) > 0;
  }

  /** True only when the organization has proven ownership of the email's domain. */
  public static async ownsEmailDomain(orgId: string, email: string): Promise<boolean> {
    const domain = this.emailDomain(email);
    if (!domain) return false;
    const match = await prisma.organizationDomain.findFirst({
      where: { orgId, domain, verifiedAt: { not: null } },
      select: { id: true },
    });
    return Boolean(match);
  }

  public static async findSsoOrgForDomain(domainInput: string) {
    const match = await prisma.organizationDomain.findFirst({
      where: {
        domain: this.normalize(domainInput),
        verifiedAt: { not: null },
        organization: { ssoEnabled: true, status: 'ACTIVE' },
      },
      select: {
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            logoUrl: true,
            ssoEnabled: true,
            ssoProvider: true,
            ssoLoginUrl: true,
            ssoEntityId: true,
            enforceSso: true,
          },
        },
      },
    });
    return match?.organization || null;
  }

  public static async verifyDns(orgId: string, domainInput: string) {
    const domain = this.normalize(domainInput);
    const claim = await prisma.organizationDomain.findUnique({ where: { orgId_domain: { orgId, domain } } });
    if (!claim) {
      throw new Error('Start domain verification first and publish the TXT record.');
    }
    let records: string[][] = [];
    try {
      records = await dns.resolveTxt(domain);
    } catch {
      throw new Error(`No TXT records found for ${domain}. Publish ${claim.verificationToken} and retry.`);
    }
    if (!records.some((parts) => parts.join('').trim() === claim.verificationToken)) {
      throw new Error(`TXT record for ${domain} does not match the issued verification token.`);
    }
    return this.markVerified(orgId, domain);
  }

  public static async markVerified(orgId: string, domain: string) {
    let updated;
    try {
      updated = await prisma.organizationDomain.update({
        where: { orgId_domain: { orgId, domain } },
        data: { verifiedAt: new Date() },
        select: { domain: true, verifiedAt: true },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new Error(`${domain} is already verified by another organization.`);
      }
      throw err;
    }
    await AuditService.logSafe({
      orgId,
      action: 'DOMAIN_VERIFIED',
      entityType: 'Organization',
      entityId: orgId,
      payload: { domain },
    });
    return updated;
  }
}
