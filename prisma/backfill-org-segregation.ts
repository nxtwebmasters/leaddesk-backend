import { PrismaClient } from '@prisma/client';

/**
 * Idempotently assigns any legacy personal-module records with `orgId: null`
 * to each user's primary Organization (their earliest OrgMembership), so strict
 * multi-org filtering never hides pre-existing data.
 */
export async function backfillOrgSegregation(prisma: PrismaClient): Promise<void> {
  const memberships = await prisma.orgMembership.findMany({
    orderBy: { joinedAt: 'asc' },
    select: { userId: true, orgId: true },
  });

  const primaryOrgByUser = new Map<string, string>();
  for (const m of memberships) {
    if (!primaryOrgByUser.has(m.userId)) {
      primaryOrgByUser.set(m.userId, m.orgId);
    }
  }

  let updated = 0;
  for (const [userId, orgId] of primaryOrgByUser.entries()) {
    const results = await Promise.all([
      prisma.inboxItem.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.task.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.followUp.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.meeting.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.note.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.calendarEvent.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.reminder.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
      prisma.contact.updateMany({ where: { userId, orgId: null }, data: { orgId } }),
    ]);
    updated += results.reduce((sum, r) => sum + r.count, 0);
  }

  if (updated > 0) {
    console.log(`✅ Backfilled orgId on ${updated} legacy record(s).`);
  }
}
