import { TaskStatus, TaskType, FollowUpStatus, InboxItemStatus } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { getTimezoneDayBounds } from '../../common/timezone';
import { orgFilter } from '../../common/utils/org-scope';

export class DashboardService {
  public static async getMetrics(userId: string, orgId?: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        timezone: true,
        orgMemberships: {
          where: { isActive: true },
          select: { orgId: true },
        },
      },
    });
    const { startOfDay, endOfDay, now } = getTimezoneDayBounds(user?.timezone || 'UTC');
    const orgIds = orgId ? [orgId] : user?.orgMemberships.map((m) => m.orgId) || [];
    const scoped = orgFilter(orgId);

    const activeTaskStatuses: TaskStatus[] = [
      TaskStatus.INBOX,
      TaskStatus.PLANNED,
      TaskStatus.IN_PROGRESS,
      TaskStatus.WAITING,
    ];

    const activeFollowUpStatuses: FollowUpStatus[] = [
      FollowUpStatus.OPEN,
      FollowUpStatus.WAITING,
    ];

    const [
      inboxCount,
      overdueTasks,
      tasksDueTodayCount,
      tasksCompletedTodayCount,
      waitingTasks,
      followUpsDue,
      meetingsToday,
      recentDecisions,
    ] = await Promise.all([
      // 1. Unprocessed inbox items
      prisma.inboxItem.count({
        where: {
          userId,
          ...scoped,
          status: InboxItemStatus.NEW,
        },
      }),

      // 2. Overdue active tasks
      prisma.task.findMany({
        where: {
          userId,
          ...scoped,
          status: { in: activeTaskStatuses },
          dueAt: { lt: now },
        },
        orderBy: { dueAt: 'asc' },
        take: 5,
        select: {
          id: true,
          title: true,
          priority: true,
          type: true,
          status: true,
          dueAt: true,
          assigneeName: true,
        },
      }),

      // 3. Tasks due today
      prisma.task.count({
        where: {
          userId,
          ...scoped,
          status: { in: activeTaskStatuses },
          dueAt: { gte: startOfDay, lte: endOfDay },
        },
      }),

      // 4. Tasks completed today
      prisma.task.count({
        where: {
          userId,
          ...scoped,
          completedAt: { gte: startOfDay, lte: endOfDay },
        },
      }),

      // 5. Tasks in WAITING status (Waiting for team, client, approval)
      prisma.task.findMany({
        where: {
          userId,
          ...scoped,
          status: TaskStatus.WAITING,
        },
        orderBy: { updatedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          title: true,
          assigneeName: true,
          priority: true,
          dueAt: true,
          updatedAt: true,
        },
      }),

      // 6. Follow-ups due today or overdue
      prisma.followUp.findMany({
        where: {
          userId,
          ...scoped,
          status: { in: activeFollowUpStatuses },
          nextFollowUpAt: { lte: endOfDay },
        },
        orderBy: { nextFollowUpAt: 'asc' },
        take: 5,
        select: {
          id: true,
          contactName: true,
          subject: true,
          status: true,
          nextFollowUpAt: true,
        },
      }),

      // 7. Today's meetings
      prisma.meeting.findMany({
        where: {
          userId,
          ...scoped,
          startedAt: { gte: startOfDay, lte: endOfDay },
        },
        orderBy: { startedAt: 'asc' },
        select: {
          id: true,
          title: true,
          startedAt: true,
          endedAt: true,
          status: true,
          location: true,
          meetingUrl: true,
          _count: {
            select: { actions: true, decisions: true },
          },
        },
      }),

      // 8. 5 Most recent decisions
      prisma.decision.findMany({
        where: {
          meeting: { userId, ...scoped },
        },
        orderBy: { decidedAt: 'desc' },
        take: 5,
        include: {
          meeting: {
            select: { id: true, title: true },
          },
        },
      }),
    ]);

    const [overdueTasksCount, delegatedOverdueCount, overdueFollowUpsCount, stalledPrs] = await Promise.all([
      prisma.task.count({
        where: {
          userId,
          ...scoped,
          status: { in: activeTaskStatuses },
          dueAt: { lt: now },
        },
      }),
      prisma.task.count({
        where: {
          userId,
          ...scoped,
          type: TaskType.DELEGATED,
          status: { in: activeTaskStatuses },
          dueAt: { lt: now },
        },
      }),
      prisma.followUp.count({
        where: {
          userId,
          ...scoped,
          status: { in: activeFollowUpStatuses },
          nextFollowUpAt: { lt: startOfDay },
        },
      }),
      orgIds.length > 0
        ? prisma.pullRequestWatch.findMany({
            where: {
              orgId: { in: orgIds },
              status: 'OPEN',
              isStalled: true,
            },
            orderBy: { openedAt: 'asc' },
            take: 5,
            select: {
              id: true,
              repository: true,
              prNumber: true,
              title: true,
              prUrl: true,
              authorUsername: true,
              openedAt: true,
              slaBreachedAt: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const stalledPrsCount =
      orgIds.length > 0
        ? await prisma.pullRequestWatch.count({
            where: {
              orgId: { in: orgIds },
              status: 'OPEN',
              isStalled: true,
            },
          })
        : 0;

    return {
      counts: {
        inbox: inboxCount,
        overdueTasks: overdueTasksCount,
        delegatedOverdue: delegatedOverdueCount,
        tasksDueToday: tasksDueTodayCount,
        tasksCompletedToday: tasksCompletedTodayCount,
        waitingTasks: waitingTasks.length,
        followUpsDue: followUpsDue.length,
        overdueFollowUps: overdueFollowUpsCount,
        meetingsToday: meetingsToday.length,
        stalledPrs: stalledPrsCount,
      },
      overdueTasks,
      waitingTasks,
      followUpsDue,
      meetingsToday,
      recentDecisions,
      stalledPrs,
    };
  }

  public static async getMyDay(userId: string, targetDateStr?: string, orgId?: string) {
    const scoped = orgFilter(orgId);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    const targetDate = targetDateStr ? new Date(targetDateStr) : new Date();
    const { startOfDay, endOfDay } = getTimezoneDayBounds(user?.timezone || 'UTC', targetDate);

    const activeTaskStatuses: TaskStatus[] = [
      TaskStatus.INBOX,
      TaskStatus.PLANNED,
      TaskStatus.IN_PROGRESS,
      TaskStatus.WAITING,
    ];

    // Fetch top 3 priorities (Urgent/High tasks, or tasks due today)
    const topPriorities = await prisma.task.findMany({
      where: {
        userId,
        ...scoped,
        status: { in: activeTaskStatuses },
        OR: [
          { dueAt: { gte: startOfDay, lte: endOfDay } },
          { priority: 'URGENT' },
          { priority: 'HIGH' },
        ],
      },
      orderBy: [{ priority: 'desc' }, { dueAt: 'asc' }],
      take: 3,
      select: {
        id: true,
        title: true,
        priority: true,
        type: true,
        status: true,
        dueAt: true,
        assigneeName: true,
      },
    });

    // Fetch meetings today
    const meetings = await prisma.meeting.findMany({
      where: {
        userId,
        ...scoped,
        startedAt: { gte: startOfDay, lte: endOfDay },
      },
      orderBy: { startedAt: 'asc' },
      select: {
        id: true,
        title: true,
        startedAt: true,
        endedAt: true,
        location: true,
        meetingUrl: true,
        status: true,
      },
    });

    // Fetch tasks due today
    const tasksDue = await prisma.task.findMany({
      where: {
        userId,
        ...scoped,
        dueAt: { gte: startOfDay, lte: endOfDay },
      },
      orderBy: { dueAt: 'asc' },
      select: {
        id: true,
        title: true,
        priority: true,
        status: true,
        dueAt: true,
        assigneeName: true,
      },
    });

    // Fetch followups due today
    const followupsDue = await prisma.followUp.findMany({
      where: {
        userId,
        ...scoped,
        nextFollowUpAt: { gte: startOfDay, lte: endOfDay },
      },
      orderBy: { nextFollowUpAt: 'asc' },
      select: {
        id: true,
        contactName: true,
        subject: true,
        status: true,
        nextFollowUpAt: true,
      },
    });

    // Combine into a chronological timeline
    const timeline = [
      ...meetings.map((m) => ({
        id: m.id,
        type: 'MEETING' as const,
        time: m.startedAt,
        title: m.title,
        status: m.status,
        meta: { location: m.location, meetingUrl: m.meetingUrl, endedAt: m.endedAt },
      })),
      ...tasksDue.map((t) => ({
        id: t.id,
        type: 'TASK' as const,
        time: t.dueAt || startOfDay,
        title: t.title,
        status: t.status,
        meta: { priority: t.priority, assigneeName: t.assigneeName },
      })),
      ...followupsDue.map((f) => ({
        id: f.id,
        type: 'FOLLOW_UP' as const,
        time: f.nextFollowUpAt,
        title: `Follow up with ${f.contactName}: ${f.subject}`,
        status: f.status,
        meta: { contactName: f.contactName },
      })),
    ].sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());

    return {
      date: startOfDay.toISOString(),
      topPriorities,
      timeline,
    };
  }
}
