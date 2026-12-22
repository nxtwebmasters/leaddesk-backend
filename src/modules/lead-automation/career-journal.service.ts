// ai_generated_code: Private lead-scoped 1:1 career evidence journal with auto-capture from shipped work
import { prisma } from '../../common/prisma';

export class CareerJournalService {
  // ai_generated_code: Resolve a journal subject from either an org user id or a team contact email
  public static async resolveMemberId(orgId: string, memberRef: string, email?: string | null) {
    const membership = await prisma.orgMembership.findUnique({
      where: { orgId_userId: { orgId, userId: memberRef } },
      select: { userId: true },
    });
    if (membership) return membership.userId;
    const lookupEmail = (email || '').trim().toLowerCase();
    if (lookupEmail) {
      const user = await prisma.user.findFirst({
        where: { email: { equals: lookupEmail, mode: 'insensitive' }, orgMemberships: { some: { orgId, isActive: true } } },
        select: { id: true },
      });
      if (user) return user.id;
    }
    const contact = await prisma.contact.findFirst({
      where: { id: memberRef, orgId },
      select: { email: true },
    });
    if (contact?.email) {
      const user = await prisma.user.findFirst({
        where: { email: { equals: contact.email, mode: 'insensitive' }, orgMemberships: { some: { orgId, isActive: true } } },
        select: { id: true },
      });
      if (user) return user.id;
    }
    return memberRef;
  }

  public static async list(orgId: string, leadId: string, memberId: string) {
    return prisma.memberEvidenceEntry.findMany({
      where: { orgId, leadId, memberId },
      orderBy: { occurredAt: 'desc' },
      take: 100,
    });
  }

  public static async addManual(orgId: string, leadId: string, input: any) {
    return prisma.memberEvidenceEntry.create({
      data: {
        orgId,
        leadId,
        memberId: input.memberId,
        category: input.category || 'KUDOS',
        title: input.title,
        description: input.description || null,
        impactLevel: input.impactLevel || 'MEDIUM',
        sourceType: 'MANUAL',
        occurredAt: input.occurredAt ? new Date(input.occurredAt) : new Date(),
      },
    });
  }

  public static async captureOrgEvidence(orgId: string, leadId: string) {
    const members = await prisma.orgMembership.findMany({
      where: { orgId, isActive: true },
      include: { user: { select: { id: true, displayName: true, email: true } } },
    });
    let created = 0;
    for (const member of members) {
      if (member.userId === leadId) continue;
      const prs = await prisma.pullRequestWatch.findMany({
        where: {
          orgId,
          status: 'MERGED',
          OR: [
            { authorEmail: member.user.email },
            { authorUsername: { contains: member.user.displayName, mode: 'insensitive' } },
          ],
        },
        take: 10,
      });
      for (const pr of prs) {
        created += await this.upsertEvidence({
          orgId,
          leadId,
          memberId: member.userId,
          category: 'SHIPPED_PR',
          title: pr.title,
          sourceType: 'PR',
          sourceId: pr.id,
          occurredAt: pr.updatedAt,
        });
      }
      const tasks = await prisma.task.findMany({
        where: {
          orgId,
          status: 'COMPLETED',
          priority: { in: ['HIGH', 'URGENT'] },
          OR: [{ userId: member.userId }, { assigneeEmail: member.user.email }],
        },
        take: 10,
      });
      for (const task of tasks) {
        created += await this.upsertEvidence({
          orgId,
          leadId,
          memberId: member.userId,
          category: 'TASK_DELIVERED',
          title: task.title,
          sourceType: 'TASK',
          sourceId: task.id,
          occurredAt: task.updatedAt,
        });
      }
    }
    return { created };
  }

  public static async timelineForAgenda(orgId: string, leadId: string, memberId: string) {
    return this.list(orgId, leadId, memberId);
  }

  private static async upsertEvidence(input: {
    orgId: string;
    leadId: string;
    memberId: string;
    category: string;
    title: string;
    sourceType: string;
    sourceId: string;
    occurredAt: Date;
  }) {
    const existing = await prisma.memberEvidenceEntry.findFirst({
      where: {
        orgId: input.orgId,
        leadId: input.leadId,
        memberId: input.memberId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
      },
    });
    if (existing) return 0;
    await prisma.memberEvidenceEntry.create({ data: input });
    return 1;
  }
}
