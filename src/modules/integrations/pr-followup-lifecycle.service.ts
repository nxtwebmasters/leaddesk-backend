import { prisma } from '../../common/prisma';
import {
  appendResolutionNote,
  resolutionReasonFor,
  withStatusBlock,
  type PrLifecycleSnapshot,
  type PrResolutionReason,
} from './pr-followup-lifecycle';

const OPEN_FOLLOW_UP_STATUSES = ['OPEN', 'WAITING'] as const;

/**
 * Keeps the artifacts of a PR review SLA breach (the follow-up and its in-app alert) in step with
 * the PR: closed once the PR is reviewed, merged, closed/declined or archived, and refreshed with
 * the latest PR status while it is still open and unreviewed. Slack/Teams/push alerts that were
 * already sent cannot be recalled, so only the in-app alert is touched.
 */
export class PrFollowUpLifecycleService {
  /** Completes the PR's open follow-ups and marks its in-app alerts as read. */
  public static async resolveForPr(prWatchId: string, reason: PrResolutionReason): Promise<number> {
    const now = new Date();
    const followUps = await prisma.followUp.findMany({
      where: { pullRequestWatchId: prWatchId, status: { in: [...OPEN_FOLLOW_UP_STATUSES] } },
      select: { id: true, context: true },
    });

    for (const followUp of followUps) {
      await prisma.followUp.update({
        where: { id: followUp.id },
        data: {
          status: 'COMPLETED',
          completedAt: now,
          context: appendResolutionNote(followUp.context, reason, now),
        },
      });
    }

    await prisma.appNotification.updateMany({
      where: { pullRequestWatchId: prWatchId, isRead: false },
      data: { isRead: true },
    });

    return followUps.length;
  }

  public static async resolveForPrs(prWatchIds: string[], reason: PrResolutionReason): Promise<void> {
    for (const id of prWatchIds) {
      await this.resolveForPr(id, reason);
    }
  }

  /**
   * Applies the lifecycle rules to a PR after any state change: closes the artifacts when the PR
   * is resolved, otherwise refreshes the follow-up context with the latest PR status.
   */
  public static async syncWithPr(
    pr: PrLifecycleSnapshot & { id: string },
    activity?: string | null
  ): Promise<void> {
    const reason = resolutionReasonFor(pr);
    if (reason) {
      await this.resolveForPr(pr.id, reason);
      return;
    }

    const followUps = await prisma.followUp.findMany({
      where: { pullRequestWatchId: pr.id, status: { in: [...OPEN_FOLLOW_UP_STATUSES] } },
      select: { id: true, context: true },
    });
    const now = new Date();
    for (const followUp of followUps) {
      const next = withStatusBlock(followUp.context, pr, activity, now);
      if (next !== (followUp.context || '')) {
        await prisma.followUp.update({ where: { id: followUp.id }, data: { context: next } });
      }
    }
  }

  /**
   * Safety net for missed events and for follow-ups that predate the PR link: closes any open
   * linked follow-up in this org whose PR is already reviewed, merged, closed or archived.
   */
  public static async sweepOrg(orgId: string): Promise<number> {
    const linked = await prisma.followUp.findMany({
      where: { pullRequestWatchId: { not: null }, status: { in: [...OPEN_FOLLOW_UP_STATUSES] } },
      select: { pullRequestWatchId: true },
      distinct: ['pullRequestWatchId'],
    });
    const ids = linked.map((f) => f.pullRequestWatchId).filter((id): id is string => !!id);
    if (!ids.length) return 0;

    const prs = await prisma.pullRequestWatch.findMany({
      where: { orgId, id: { in: ids } },
      select: { id: true, status: true, reviewState: true, firstReviewAt: true, archivedAt: true },
    });

    let closed = 0;
    for (const pr of prs) {
      const reason = resolutionReasonFor(pr);
      if (reason) closed += await this.resolveForPr(pr.id, reason);
    }
    return closed;
  }
}
