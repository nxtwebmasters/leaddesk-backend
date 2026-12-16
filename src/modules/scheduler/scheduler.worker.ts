import { prisma } from '../../common/prisma';
import { NotificationsService } from '../notifications/notifications.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { PrReviewOrchestratorService } from '../pr-review/pr-review-orchestrator.service';

function getLocalTimeParts(now: Date, timezone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);

    const getNum = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return {
      year: getNum('year'),
      month: getNum('month'),
      day: getNum('day'),
      hour: getNum('hour') % 24,
      minute: getNum('minute'),
    };
  } catch {
    return {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth() + 1,
      day: now.getUTCDate(),
      hour: now.getUTCHours(),
      minute: now.getUTCMinutes(),
    };
  }
}

export class SchedulerWorker {
  private static timer: NodeJS.Timeout | null = null;
  private static isRunning = false;

  public static start(intervalMs: number = 60000) {
    if (this.timer) {
      console.log('Scheduler worker is already running.');
      return;
    }

    console.log('⏰ Starting Nxt Work Suite Background Scheduler Worker (every 60s)...');
    setTimeout(() => this.tick(), 5000);
    this.timer = setInterval(() => this.tick(), intervalMs);
  }

  public static stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('Scheduler worker stopped.');
    }
  }

  public static async tick() {
    if (this.isRunning) return;
    this.isRunning = true;

    try {
      await Promise.allSettled([
        this.checkUpcomingMeetings(),
        this.checkDailyKickoff(),
        this.checkFollowUpSweep(),
        this.checkPendingReminders(),
        this.checkIntegrationsPeriodically(),
      ]);
    } catch (err) {
      console.error('Error during scheduler worker tick:', err);
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * 15-Minute Pre-Meeting Alert (urgent)
   */
  private static async checkUpcomingMeetings() {
    const now = new Date();
    const from = new Date(now.getTime() + 14 * 60 * 1000);
    const to = new Date(now.getTime() + 16 * 60 * 1000);

    const upcomingMeetings = await prisma.meeting.findMany({
      where: {
        status: 'SCHEDULED',
        startedAt: {
          gte: from,
          lte: to,
        },
      },
      include: {
        user: { select: { timezone: true } },
      },
    });

    for (const meeting of upcomingMeetings) {
      const existing = await prisma.reminder.findFirst({
        where: {
          meetingId: meeting.id,
          status: 'SENT',
        },
      });

      if (!existing) {
        const tz = meeting.user?.timezone || 'UTC';
        const formattedTime = meeting.startedAt.toLocaleTimeString('en-US', {
          timeZone: tz,
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });

        await NotificationsService.sendToUser(meeting.userId, {
          title: '📅 Meeting Starting in 15 Minutes',
          body: `${meeting.title} begins at ${formattedTime}.`,
          type: 'MEETING_ALERT',
          actionUrl: meeting.meetingUrl || '/meetings',
          urgent: true,
        });

        await prisma.reminder.create({
          data: {
            title: `15m Warning: ${meeting.title}`,
            remindAt: meeting.startedAt,
            status: 'SENT',
            sentAt: new Date(),
            userId: meeting.userId,
            meetingId: meeting.id,
          },
        });
      }
    }
  }

  /**
   * 9:00 AM Morning Kickoff Notification (evaluated in each user's local timezone)
   */
  private static async checkDailyKickoff() {
    const now = new Date();
    const users = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, timezone: true },
    });

    for (const u of users) {
      const local = getLocalTimeParts(now, u.timezone);
      if (local.hour !== 9 || local.minute > 5) continue;

      const since18Hours = new Date(now.getTime() - 18 * 60 * 60 * 1000);
      const alreadySent = await prisma.appNotification.findFirst({
        where: {
          userId: u.id,
          type: 'DAILY_KICKOFF',
          createdAt: { gte: since18Hours },
        },
      });

      if (!alreadySent) {
        const endOfDayWindow = new Date(now.getTime() + 15 * 60 * 60 * 1000);
        const [meetingCount, taskCount] = await Promise.all([
          prisma.meeting.count({
            where: {
              userId: u.id,
              status: 'SCHEDULED',
              startedAt: { gte: now, lte: endOfDayWindow },
            },
          }),
          prisma.task.count({
            where: {
              userId: u.id,
              status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS'] },
              OR: [
                { priority: { in: ['URGENT', 'HIGH'] } },
                { dueAt: { lte: endOfDayWindow } },
              ],
            },
          }),
        ]);

        await NotificationsService.sendToUser(u.id, {
          title: '☀️ Morning Leadership Kickoff',
          body: `Good morning! You have ${meetingCount} meeting(s) and ${taskCount} high-priority tasks planned for today.`,
          type: 'DAILY_KICKOFF',
          actionUrl: '/dashboard',
        });
      }
    }
  }

  /**
   * 5:00 PM End-of-Day Follow-Up Sweep (evaluated in each user's local timezone)
   */
  private static async checkFollowUpSweep() {
    const now = new Date();
    const users = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, timezone: true },
    });

    for (const u of users) {
      const local = getLocalTimeParts(now, u.timezone);
      if (local.hour !== 17 || local.minute > 5) continue;

      const since18Hours = new Date(now.getTime() - 18 * 60 * 60 * 1000);
      const alreadySent = await prisma.appNotification.findFirst({
        where: {
          userId: u.id,
          type: 'FOLLOWUP_SWEEP',
          createdAt: { gte: since18Hours },
        },
      });

      if (!alreadySent) {
        const endOfDayWindow = new Date(now.getTime() + 7 * 60 * 60 * 1000);
        const pendingCount = await prisma.followUp.count({
          where: {
            userId: u.id,
            status: 'OPEN',
            nextFollowUpAt: { lte: endOfDayWindow },
          },
        });

        if (pendingCount > 0) {
          await NotificationsService.sendToUser(u.id, {
            title: '🤝 EOD Follow-up Sweep',
            body: `You have ${pendingCount} stakeholder follow-up(s) waiting for closure before wrap-up.`,
            type: 'FOLLOWUP_SWEEP',
            actionUrl: '/followups',
          });
        }
      }
    }
  }

  /**
   * Dispatches custom due reminders
   */
  private static async checkPendingReminders() {
    const now = new Date();
    const pendingReminders = await prisma.reminder.findMany({
      where: {
        status: 'PENDING',
        remindAt: { lte: now },
      },
    });

    for (const r of pendingReminders) {
      await NotificationsService.sendToUser(r.userId, {
        title: '⏰ Reminder Alert',
        body: r.title,
        type: 'REMINDER',
        actionUrl: r.taskId ? '/tasks' : (r.meetingId ? '/meetings' : '/dashboard'),
        urgent: true,
      });

      await prisma.reminder.update({
        where: { id: r.id },
        data: {
          status: 'SENT',
          sentAt: new Date(),
        },
      });
    }
  }

  private static lastIntegrationCheckAt = 0;

  private static async checkIntegrationsPeriodically() {
    const nowMs = Date.now();
    // Run SLA scans, interrupted review recovery, and pull sync every 5 minutes
    if (nowMs - this.lastIntegrationCheckAt < 5 * 60 * 1000) return;
    this.lastIntegrationCheckAt = nowMs;
    await PrReviewOrchestratorService.recoverInterruptedReviews().catch(() => {});
    await IntegrationsService.runScheduledSync();
  }
}
