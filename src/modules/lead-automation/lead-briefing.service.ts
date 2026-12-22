// ai_generated_code: Autonomous Morning Briefing and EOD Wrap-Up delivery across Slack, Teams, Email, and Web Push
import { prisma } from '../../common/prisma';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import { safeFetch } from '../../common/security/ssrf';

export class LeadBriefingService {
  public static async deliverMorningBrief(userId: string, orgId: string, dateKey: string) {
    const [user, pref, tasks, followUps, meetings, stalledPrs] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, email: true, timezone: true } }),
      prisma.notificationPreference.findUnique({ where: { userId } }),
      prisma.task.findMany({
        where: { userId, orgId, status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING'] } },
        orderBy: [{ priority: 'desc' }, { dueAt: 'asc' }],
        take: 8,
      }),
      prisma.followUp.findMany({
        where: { userId, orgId, status: { in: ['OPEN', 'WAITING'] } },
        orderBy: { nextFollowUpAt: 'asc' },
        take: 5,
      }),
      prisma.meeting.findMany({
        where: {
          userId,
          orgId,
          startedAt: { gte: new Date(`${dateKey}T00:00:00.000Z`), lte: new Date(`${dateKey}T23:59:59.999Z`) },
        },
        orderBy: { startedAt: 'asc' },
        take: 8,
      }),
      prisma.pullRequestWatch.findMany({
        where: { orgId, status: 'OPEN', isStalled: true },
        take: 5,
      }),
    ]);

    const overdue = tasks.filter((t) => t.dueAt && t.dueAt < new Date());
    const top = tasks.slice(0, 3);
    const body = [
      `Good morning ${user?.displayName || 'Lead'}.`,
      `Top priorities: ${top.map((t) => t.title).join('; ') || 'none queued'}.`,
      `Overdue items: ${overdue.length}. Open follow-ups: ${followUps.length}.`,
      `Meetings today: ${meetings.map((m) => m.title).join('; ') || 'none'}.`,
      `Stalled PRs: ${stalledPrs.length}.`,
    ].join(' ');

    await this.dispatch(userId, orgId, pref, {
      title: 'Morning Leadership Brief',
      body,
      type: 'DAILY_KICKOFF',
      actionUrl: '/dashboard',
    });
    return { delivered: true, dateKey };
  }

  public static async deliverEodWrapUp(userId: string, orgId: string, dateKey: string) {
    const start = new Date(`${dateKey}T00:00:00.000Z`);
    const end = new Date(`${dateKey}T23:59:59.999Z`);
    const [completed, slipped, open] = await Promise.all([
      prisma.task.count({ where: { userId, orgId, status: 'COMPLETED', updatedAt: { gte: start, lte: end } } }),
      prisma.task.findMany({
        where: { userId, orgId, status: { in: ['IN_PROGRESS', 'WAITING', 'PLANNED'] }, dueAt: { lt: end } },
        take: 5,
      }),
      prisma.task.findMany({
        where: { userId, orgId, status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS'] } },
        orderBy: [{ priority: 'desc' }, { dueAt: 'asc' }],
        take: 3,
      }),
    ]);

    const pref = await prisma.notificationPreference.findUnique({ where: { userId } });
    const body = `EOD wrap-up: ${completed} completed. Slipped: ${slipped.map((t) => t.title).join('; ') || 'none'}. Tomorrow focus: ${open.map((t) => t.title).join('; ') || 'clear the board'}.`;
    await this.dispatch(userId, orgId, pref, {
      title: 'EOD Wrap-Up',
      body,
      type: 'FOLLOWUP_SWEEP',
      actionUrl: '/tasks',
    });
    return { delivered: true, dateKey };
  }

  public static async handleInteractiveAction(params: {
    userId: string;
    orgId: string;
    action: string;
    targetId?: string;
  }) {
    if (params.action === 'MARK_TASK_DONE' && params.targetId) {
      await prisma.task.updateMany({
        where: { id: params.targetId, orgId: params.orgId, userId: params.userId },
        data: { status: 'COMPLETED' },
      });
      return { ok: true, message: 'Task marked done.' };
    }
    if (params.action === 'SNOOZE_FOLLOWUP' && params.targetId) {
      await prisma.followUp.updateMany({
        where: { id: params.targetId, orgId: params.orgId, userId: params.userId },
        data: { nextFollowUpAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
      });
      return { ok: true, message: 'Follow-up snoozed 24 hours.' };
    }
    if (params.action === 'SEND_NUDGE' && params.targetId) {
      const task = await prisma.task.findFirst({ where: { id: params.targetId, orgId: params.orgId } });
      await NotificationsService.sendToUser(params.userId, {
        title: 'Delegation Nudge Queued',
        body: task ? `Nudge drafted for ${task.assigneeName || 'assignee'} on "${task.title}".` : 'Nudge drafted.',
        type: 'GENERAL',
        actionUrl: '/tasks',
      });
      return { ok: true, message: 'Nudge drafted for lead approval.' };
    }
    return { ok: true, message: 'Open the requested workspace.', actionUrl: params.action === 'OPEN_PR_REVIEW' ? '/integrations' : '/dashboard' };
  }

  private static async dispatch(
    userId: string,
    orgId: string,
    pref: { slackWebhookUrl: string | null; teamsWebhookUrl: string | null; emailEnabled: boolean; emailAddress: string | null } | null,
    payload: { title: string; body: string; type: string; actionUrl: string }
  ) {
    await NotificationsService.sendToUser(userId, payload as any);
    if (pref?.emailEnabled) {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      const to = pref.emailAddress || user?.email;
      if (to) {
        await EmailService.sendNotificationEmail({
          toEmail: to,
          title: payload.title,
          body: payload.body,
          type: payload.type,
          actionUrl: payload.actionUrl,
          userId,
        }).catch(() => {});
      }
    }
    if (pref?.slackWebhookUrl) {
      await safeFetch(pref.slackWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: payload.title,
          blocks: [
            { type: 'header', text: { type: 'plain_text', text: payload.title } },
            { type: 'section', text: { type: 'mrkdwn', text: payload.body } },
            {
              type: 'actions',
              elements: [
                { type: 'button', text: { type: 'plain_text', text: 'Open Dashboard' }, url: `${process.env.APP_URL || 'http://localhost:4200'}${payload.actionUrl}` },
                { type: 'button', text: { type: 'plain_text', text: 'Snooze Follow-up' }, action_id: 'SNOOZE_FOLLOWUP', value: 'next' },
                { type: 'button', text: { type: 'plain_text', text: 'Send Nudge' }, action_id: 'SEND_NUDGE', value: 'nudge' },
                { type: 'button', text: { type: 'plain_text', text: 'Mark Task Done' }, action_id: 'MARK_TASK_DONE', value: 'task' },
              ],
            },
          ],
        }),
      }).catch(() => {});
    }
    if (pref?.teamsWebhookUrl) {
      await safeFetch(pref.teamsWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'message',
          attachments: [
            {
              contentType: 'application/vnd.microsoft.card.adaptive',
              content: {
                type: 'AdaptiveCard',
                version: '1.4',
                body: [
                  { type: 'TextBlock', text: payload.title, weight: 'Bolder', size: 'Medium' },
                  { type: 'TextBlock', text: payload.body, wrap: true },
                ],
                actions: [
                  { type: 'Action.OpenUrl', title: 'Open Dashboard', url: `${process.env.APP_URL || 'http://localhost:4200'}${payload.actionUrl}` },
                  { type: 'Action.Submit', title: 'Snooze Follow-up', data: { action: 'SNOOZE_FOLLOWUP' } },
                  { type: 'Action.Submit', title: 'Send Nudge', data: { action: 'SEND_NUDGE' } },
                  { type: 'Action.Submit', title: 'Mark Task Done', data: { action: 'MARK_TASK_DONE' } },
                ],
              },
            },
          ],
        }),
      }).catch(() => {});
    }
  }
}
