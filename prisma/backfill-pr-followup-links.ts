import { PrismaClient } from '@prisma/client';

const SUBJECT_PATTERN = /^Review Bottleneck: PR #(\d+) in (.+) \(\d+h overdue\)$/;

/**
 * PR review SLA follow-ups created before follow-ups were linked to their PR are matched by the PR
 * number and repository in the subject (within the orgs the follow-up owner belongs to). Linked
 * follow-ups then follow the same close rules; the next SLA scan closes any whose PR is already
 * reviewed, merged, closed or archived. Idempotent: only unlinked follow-ups are considered.
 */
export async function backfillPrFollowUpLinks(client: PrismaClient) {
  const candidates = await client.followUp.findMany({
    where: {
      pullRequestWatchId: null,
      status: { in: ['OPEN', 'WAITING'] },
      subject: { startsWith: 'Review Bottleneck: PR #' },
    },
    select: { id: true, subject: true, userId: true },
  });
  if (candidates.length === 0) return;

  let linked = 0;
  for (const followUp of candidates) {
    const match = SUBJECT_PATTERN.exec(followUp.subject);
    if (!match) continue;

    const memberships = await client.orgMembership.findMany({
      where: { userId: followUp.userId, isActive: true },
      select: { orgId: true },
    });
    const pr = await client.pullRequestWatch.findFirst({
      where: {
        orgId: { in: memberships.map((m) => m.orgId) },
        repository: match[2],
        prNumber: Number(match[1]),
      },
      select: { id: true },
    });
    if (!pr) continue;

    await client.followUp.update({ where: { id: followUp.id }, data: { pullRequestWatchId: pr.id } });
    linked++;
  }

  if (linked > 0) console.log(`🔗 Linked ${linked} existing PR follow-up(s) to their pull request.`);
}
