// ai_generated_code: Autonomous Morning Briefing and EOD Wrap-Up delivery across Slack, Teams, Email, and Web Push
import { prisma } from '../../common/prisma';
import { NotificationsService } from '../notifications/notifications.service';
import { TasksService } from '../tasks/tasks.service';
import { dayBoundsForDateKey } from '../../common/timezone';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class LeadBriefingService {
  public static async deliverMorningBrief(userId: string, orgId: string, dateKey: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, timezone: true } });
    const day = dayBoundsForDateKey(user?.timezone, dateKey);
    const [tasks, overdue, followUps, meetings, stalledPrs] = await Promise.all([
      prisma.task.findMany({
        where: { userId, orgId, status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING'] } },
        orderBy: [{ priority: 'desc' }, { dueAt: 'asc' }],
        take: 3,
      }),
      prisma.task.count({
        where: { userId, orgId, status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING'] }, dueAt: { lt: new Date() } },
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
          startedAt: { gte: day.start, lte: day.end },
        },
        orderBy: { startedAt: 'asc' },
        take: 8,
      }),
      prisma.pullRequestWatch.findMany({
        where: { orgId, status: 'OPEN', isStalled: true },
        take: 5,
      }),
    ]);

    const body = [
      `Good morning ${user?.displayName || 'Lead'}.`,
      `Top priorities: ${tasks.map((t) => t.title).join('; ') || 'none queued'}.`,
      `Overdue items: ${overdue}. Open follow-ups: ${followUps.length}.`,
      `Meetings today: ${meetings.map((m) => m.title).join('; ') || 'none'}.`,
      `Stalled PRs: ${stalledPrs.length}.`,
    ].join(' ');

    const delegated = tasks.find((t) => t.type === 'DELEGATED' && (t.assigneeUserId || t.assigneeEmail));
    await NotificationsService.sendToUser(userId, {
      title: 'Morning Leadership Brief',
      body,
      type: 'DAILY_KICKOFF',
      actionUrl: '/dashboard',
      slackActions: [
        ...(tasks[0] ? [{ actionId: 'MARK_TASK_DONE', label: `Done: ${tasks[0].title}`, value: tasks[0].id }] : []),
        ...(followUps[0] ? [{ actionId: 'SNOOZE_FOLLOWUP', label: `Snooze: ${followUps[0].subject}`, value: followUps[0].id }] : []),
        ...(delegated ? [{ actionId: 'SEND_NUDGE', label: `Nudge: ${delegated.title}`, value: delegated.id }] : []),
      ],
    });
    return { delivered: true, dateKey };
  }

  public static async deliverEodWrapUp(userId: string, orgId: string, dateKey: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    const { start, end } = dayBoundsForDateKey(user?.timezone, dateKey);
    const [completed, slipped, open] = await Promise.all([
      prisma.task.count({ where: { userId, orgId, status: 'COMPLETED', completedAt: { gte: start, lte: end } } }),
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

    const body = `EOD wrap-up: ${completed} completed. Slipped: ${slipped.map((t) => t.title).join('; ') || 'none'}. Tomorrow focus: ${open.map((t) => t.title).join('; ') || 'clear the board'}.`;
    await NotificationsService.sendToUser(userId, {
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
    const isRecordAction = ['MARK_TASK_DONE', 'SNOOZE_FOLLOWUP', 'SEND_NUDGE'].includes(params.action);
    if (isRecordAction && !UUID.test(params.targetId || '')) {
      return { ok: false, message: 'This button is out of date. Open Nxt Work Suite to continue.' };
    }
    if (params.action === 'MARK_TASK_DONE') {
      const task = await TasksService.updateStatus(params.userId, params.targetId!, 'COMPLETED', params.orgId);
      return task ? { ok: true, message: 'Task marked done.' } : { ok: false, message: 'Task not found.' };
    }
    if (params.action === 'SNOOZE_FOLLOWUP') {
      const snoozed = await prisma.followUp.updateMany({
        where: { id: params.targetId, orgId: params.orgId, userId: params.userId },
        data: { nextFollowUpAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
      });
      return snoozed.count
        ? { ok: true, message: 'Follow-up snoozed 24 hours.' }
        : { ok: false, message: 'Follow-up not found.' };
    }
    if (params.action === 'SEND_NUDGE') {
      const task = await prisma.task.findFirst({
        where: { id: params.targetId, orgId: params.orgId, userId: params.userId },
      });
      const sent = task ? await TasksService.nudgeAssignee(task) : false;
      return sent
        ? { ok: true, message: 'Nudge sent.' }
        : { ok: false, message: 'The task has no assignee who can be reached.' };
    }
    return { ok: true, message: 'Open the requested workspace.', actionUrl: params.action === 'OPEN_PR_REVIEW' ? '/integrations' : '/dashboard' };
  }

}
