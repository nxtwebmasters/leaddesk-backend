// ai_generated_code: Multi-replica safe PostgreSQL advisory-locked scheduler + BackgroundJob SKIP LOCKED worker pool
import { env } from '../../config/env';
import { prisma } from '../../common/prisma';
import { JobQueueService } from '../../common/queue/job-queue.service';
import { NotificationsService, isWithinQuietHours } from '../notifications/notifications.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { PrReviewOrchestratorService } from '../pr-review/pr-review-orchestrator.service';
import { RetentionService } from '../compliance/retention.service';
import { LeadBriefingService } from '../lead-automation/lead-briefing.service';
import { PreMeetingDossierService } from '../lead-automation/pre-meeting-dossier.service';
import { CalendarOAuthService } from '../calendar/calendar-oauth.service';
import { WorkflowAutomationService } from '../lead-automation/workflow-automation.service';
import { IntakeTriageService } from '../intake/intake-triage.service';
import { ReportsService } from '../reports/reports.service';
import { VectorMemoryService } from '../ai-decision/vector-memory.service';
import { CareerJournalService } from '../lead-automation/career-journal.service';
import { CleanupService } from './cleanup.service';

const SCHEDULER_ADVISORY_LOCK_KEY = 88421001;

function getLocalTimeParts(now: Date, timezone: string): {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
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
      weekday: 'short',
      hour12: false,
    }).formatToParts(now);

    const getNum = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const wd = (parts.find((p) => p.type === 'weekday')?.value || '').toLowerCase();
    const wdMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
    return {
      year: getNum('year'),
      month: getNum('month'),
      day: getNum('day'),
      dayOfWeek: wdMap[wd.slice(0, 3)] ?? now.getUTCDay(),
      hour: getNum('hour') % 24,
      minute: getNum('minute'),
    };
  } catch {
    return {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth() + 1,
      day: now.getUTCDate(),
      dayOfWeek: now.getUTCDay(),
      hour: now.getUTCHours(),
      minute: now.getUTCMinutes(),
    };
  }
}

// ai_generated_code: Parse HH:MM schedule preference safely with fallback defaults
function parseScheduleHHMM(raw: string | null | undefined, defaultHour: number, defaultMinute = 0) {
  const match = String(raw || '').match(/^(\d{2}):(\d{2})$/);
  if (!match) return { hour: defaultHour, minute: defaultMinute };
  return {
    hour: Math.min(23, Math.max(0, Number(match[1]))),
    minute: Math.min(59, Math.max(0, Number(match[2]))),
  };
}

// How late a scheduled message may still go out after downtime. The per-day job key prevents a second one.
const BRIEFING_CATCH_UP_MINUTES = 120;
const DIGEST_CATCH_UP_MINUTES = 360;
const TICK_TIMEOUT_MS = 10 * 60 * 1000;

// ai_generated_code: Check whether local time falls within [target, target + windowMinutes]
function isWithinScheduleWindow(
  local: { hour: number; minute: number },
  target: { hour: number; minute: number },
  windowMinutes: number
): boolean {
  const cur = local.hour * 60 + local.minute;
  const tgt = target.hour * 60 + target.minute;
  return cur >= tgt && cur <= tgt + windowMinutes;
}

export class SchedulerWorker {
  private static timer: NodeJS.Timeout | null = null;
  private static jobTimer: NodeJS.Timeout | null = null;
  private static isRunning = false;
  private static lastIntegrationCheckAt = 0;
  private static lastRetentionCheckAt = 0;
  private static lastAutomationSweepAt = 0;
  private static handlersRegistered = false;

  // ai_generated_code: Register default core BackgroundJob handlers once at startup
  public static registerDefaultHandlers() {
    if (this.handlersRegistered) return;
    this.handlersRegistered = true;

    JobQueueService.registerHandler('RETENTION_PURGE', async (payload) => {
      if (payload?.orgId) {
        await RetentionService.runPurge(payload.orgId, null);
      }
    });

    JobQueueService.registerHandler('CLEANUP', () => CleanupService.run());

    JobQueueService.registerHandler('INTEGRATION_SYNC', async () => {
      await PrReviewOrchestratorService.recoverInterruptedReviews().catch(() => {});
      await IntegrationsService.runScheduledSync();
    });

    JobQueueService.registerHandler('MORNING_BRIEFING', async (payload) => {
      if (payload?.userId && payload?.orgId && payload?.dateKey) {
        await LeadBriefingService.deliverMorningBrief(payload.userId, payload.orgId, payload.dateKey);
      }
    });

    JobQueueService.registerHandler('EOD_WRAPUP', async (payload) => {
      if (payload?.userId && payload?.orgId && payload?.dateKey) {
        await LeadBriefingService.deliverEodWrapUp(payload.userId, payload.orgId, payload.dateKey);
      }
    });

    JobQueueService.registerHandler('DOSSIER_BUILD', async (payload) => {
      if (payload?.orgId && payload?.userId && payload?.meetingId) {
        await PreMeetingDossierService.buildForMeeting(payload.orgId, payload.userId, payload.meetingId);
      }
    });

    JobQueueService.registerHandler('CALENDAR_OAUTH_SYNC', async () => {
      await CalendarOAuthService.syncAllDue();
    });

    JobQueueService.registerHandler('DELEGATION_RULES_SWEEP', async () => {
      await WorkflowAutomationService.sweep();
    });

    JobQueueService.registerHandler('WEEKLY_DIGEST_PUBLISH', async (payload) => {
      if (payload?.userId && payload?.orgId) {
        await ReportsService.publishWeeklyDigest(payload.userId, payload.orgId, payload.audience || 'CTO');
      }
    });

    JobQueueService.registerHandler('INTAKE_TRIAGE', async (payload) => {
      if (payload?.orgId && payload?.itemId) {
        await IntakeTriageService.triageItem(payload.orgId, payload.itemId);
      }
    });

    JobQueueService.registerHandler('PR_REVIEW_RUN', async (payload) => {
      await PrReviewOrchestratorService.executeQueuedReview(payload);
    });

    JobQueueService.registerHandler('VECTOR_INDEX', async (payload) => {
      if (payload?.orgId && payload?.entityType && payload?.title && payload?.content) {
        await VectorMemoryService.indexQueued(payload);
      }
    });

    JobQueueService.registerHandler('CAREER_EVIDENCE_CAPTURE', async (payload) => {
      if (payload?.orgId && payload?.leadId) {
        await CareerJournalService.captureOrgEvidence(payload.orgId, payload.leadId);
      }
    });
  }

  public static start(intervalMs: number = 60000) {
    if (this.timer) {
      return;
    }

    this.registerDefaultHandlers();
    console.log('⏰ Starting Nxt Work Suite Multi-Replica Background Scheduler & Job Queue Worker...');
    setTimeout(() => this.tick(), 5000);
    this.timer = setInterval(() => this.tick(), intervalMs);

    // ai_generated_code: Drain BackgroundJob SKIP LOCKED queue every 10 seconds across all worker replicas
    this.jobTimer = setInterval(() => this.drainQueue(), 10000);
  }

  public static stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.jobTimer) {
      clearInterval(this.jobTimer);
      this.jobTimer = null;
    }
  }

  // ai_generated_code: Drain pending Postgres BackgroundJob entries safely across multiple backend instances
  private static async drainQueue() {
    try {
      await JobQueueService.processDueJobs();
    } catch (err) {
      console.error('BackgroundJob queue drain error:', err);
    }
  }

  // ai_generated_code: Only one replica dispatches schedules. The lock belongs to a transaction, because a session lock taken
  // through the connection pool can be released on a different connection and then stays held.
  public static async tick() {
    if (this.isRunning) return;
    this.isRunning = true;

    try {
      await prisma.$transaction(
        async (tx) => {
          const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
            SELECT pg_try_advisory_xact_lock(${SCHEDULER_ADVISORY_LOCK_KEY}) AS locked
          `;
          if (!lock?.locked) return;

          const results = await Promise.allSettled([
            this.checkUpcomingMeetings(),
            this.checkDailyBriefings(),
            this.checkPendingReminders(),
            this.checkIntegrationsPeriodically(),
            this.checkNightlyRetentionPurge(),
            this.checkAutomationRulesSweep(),
          ]);
          for (const result of results) {
            if (result.status === 'rejected') console.error('Scheduler check failed:', result.reason);
          }
        },
        { timeout: TICK_TIMEOUT_MS }
      );
    } catch (err) {
      console.error('Error during scheduler worker tick:', err);
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * ai_generated_code: 15-Minute Pre-Meeting Alert with dedicated reminderType and catch-up window (never collides with custom reminders)
   */
  private static async checkUpcomingMeetings() {
    const now = new Date();
    const from = new Date(now.getTime() + 1 * 60 * 1000);
    const to = new Date(now.getTime() + 16 * 60 * 1000);

    const upcomingMeetings = await prisma.meeting.findMany({
      where: {
        status: 'SCHEDULED',
        startedAt: { gte: from, lte: to },
      },
      include: {
        user: { select: { timezone: true } },
      },
    });

    for (const meeting of upcomingMeetings) {
      const existing = await prisma.reminder.findFirst({
        where: {
          meetingId: meeting.id,
          reminderType: 'PRE_MEETING_15M',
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

        // ai_generated_code: Enqueue automatic Pre-Meeting Prep Dossier generation when orgId is present
        if (meeting.orgId) {
          await JobQueueService.enqueue({
            orgId: meeting.orgId,
            type: 'DOSSIER_BUILD',
            payload: { orgId: meeting.orgId, userId: meeting.userId, meetingId: meeting.id },
            idempotencyKey: `dossier:${meeting.id}`,
          }).catch(() => {});
        }

        await NotificationsService.sendToUser(meeting.userId, {
          title: 'Meeting Starting in 15 Minutes',
          body: `${meeting.title} begins at ${formattedTime}.`,
          type: 'MEETING_ALERT',
          actionUrl: `/meetings?highlight=${meeting.id}`,
          urgent: true,
        });

        await prisma.reminder.create({
          data: {
            title: `15m Warning: ${meeting.title}`,
            reminderType: 'PRE_MEETING_15M',
            remindAt: meeting.startedAt,
            status: 'SENT',
            sentAt: new Date(),
            userId: meeting.userId,
            meetingId: meeting.id,
            orgId: meeting.orgId,
          },
        });
      }
    }
  }

  /**
   * ai_generated_code: Per-user configurable Morning Kickoff, EOD Wrap-Up, and Weekly Executive Digest dispatch respecting user timezone & workDays
   */
  private static async checkDailyBriefings() {
    const now = new Date();
    const users = await prisma.user.findMany({
      where: { isActive: true, ...(env.REQUIRE_EMAIL_VERIFICATION ? { emailVerifiedAt: { not: null } } : {}) },
      select: {
        id: true,
        timezone: true,
        notificationPreference: true,
        orgMemberships: {
          where: { isActive: true },
          select: { orgId: true },
          take: 1,
          orderBy: { joinedAt: 'asc' },
        },
      },
    });

    for (const u of users) {
      const local = getLocalTimeParts(now, u.timezone);
      const pref = u.notificationPreference;
      const workDays = pref?.workDays?.length ? pref.workDays : [1, 2, 3, 4, 5];
      const primaryOrgId = u.orgMemberships[0]?.orgId || null;
      const dateKey = `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`;

      const inQuietHours = Boolean(
        pref?.quietHoursEnabled &&
          isWithinQuietHours(u.timezone || 'UTC', pref.quietHoursStart || '22:00', pref.quietHoursEnd || '07:30')
      );

      if (workDays.includes(local.dayOfWeek) && !inQuietHours) {
        const morningTarget = parseScheduleHHMM(pref?.morningBriefTime, 9, 0);
        if (isWithinScheduleWindow(local, morningTarget, BRIEFING_CATCH_UP_MINUTES)) {
          await JobQueueService.enqueue({
            orgId: primaryOrgId,
            type: 'MORNING_BRIEFING',
            payload: { userId: u.id, orgId: primaryOrgId, dateKey },
            idempotencyKey: `morning_brief:${u.id}:${dateKey}`,
          }).catch(() => {});
        }

        const eodTarget = parseScheduleHHMM(pref?.eodSweepTime, 17, 0);
        if (isWithinScheduleWindow(local, eodTarget, BRIEFING_CATCH_UP_MINUTES)) {
          await JobQueueService.enqueue({
            orgId: primaryOrgId,
            type: 'EOD_WRAPUP',
            payload: { userId: u.id, orgId: primaryOrgId, dateKey },
            idempotencyKey: `eod_wrapup:${u.id}:${dateKey}`,
          }).catch(() => {});
        }
      }

      // ai_generated_code: Schedule weekly executive digest auto-publisher when enabled by user
      if (pref?.weeklyDigestEnabled && primaryOrgId && !inQuietHours) {
        const digestDay = pref.weeklyDigestDay ?? 5;
        const digestTarget = parseScheduleHHMM(pref.weeklyDigestTime, 16, 0);
        if (local.dayOfWeek === digestDay && isWithinScheduleWindow(local, digestTarget, DIGEST_CATCH_UP_MINUTES)) {
          await JobQueueService.enqueue({
            orgId: primaryOrgId,
            type: 'WEEKLY_DIGEST_PUBLISH',
            payload: {
              userId: u.id,
              orgId: primaryOrgId,
              audience: pref.weeklyDigestAudience || 'CTO',
              dateKey,
            },
            idempotencyKey: `weekly_digest:${u.id}:${dateKey}`,
          }).catch(() => {});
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
      take: 100,
    });

    for (const r of pendingReminders) {
      // Mark it first, so a failed delivery is not repeated every minute
      const claimed = await prisma.reminder.updateMany({
        where: { id: r.id, status: 'PENDING' },
        data: { status: 'SENT', sentAt: new Date() },
      });
      if (claimed.count === 0) continue;
      await NotificationsService.sendToUser(r.userId, {
        title: 'Reminder Alert',
        body: r.title,
        type: 'REMINDER',
        actionUrl: r.taskId ? '/tasks' : r.meetingId ? '/meetings' : '/dashboard',
        urgent: true,
      }).catch((err) => console.error(`Reminder ${r.id} could not be delivered:`, err.message));
    }
  }

  private static async checkIntegrationsPeriodically() {
    const nowMs = Date.now();
    if (nowMs - this.lastIntegrationCheckAt < 5 * 60 * 1000) return;
    this.lastIntegrationCheckAt = nowMs;

    const slot = Math.floor(nowMs / (5 * 60 * 1000));
    await JobQueueService.enqueuePeriodic({
      type: 'INTEGRATION_SYNC',
      payload: { slot },
      idempotencyKey: `integration_sync:${slot}`,
    }).catch(() => {});

    await JobQueueService.enqueuePeriodic({
      type: 'CALENDAR_OAUTH_SYNC',
      payload: { slot },
      idempotencyKey: `calendar_oauth_sync:${slot}`,
    }).catch(() => {});
  }

  // ai_generated_code: Schedule daily org-scoped data retention purge jobs (runs once per 24h window)
  private static async checkNightlyRetentionPurge() {
    const nowMs = Date.now();
    if (nowMs - this.lastRetentionCheckAt < 6 * 60 * 60 * 1000) return;
    this.lastRetentionCheckAt = nowMs;

    const todayKey = new Date().toISOString().slice(0, 10);
    await JobQueueService.enqueuePeriodic({
      type: 'CLEANUP',
      payload: {},
      idempotencyKey: `cleanup:${todayKey}`,
    }).catch((err) => console.error('Cleanup job could not be queued:', err.message));
    const orgs = await prisma.organization.findMany({ select: { id: true } });
    for (const org of orgs) {
      await JobQueueService.enqueue({
        orgId: org.id,
        type: 'RETENTION_PURGE',
        payload: { orgId: org.id },
        idempotencyKey: `retention_purge:${org.id}:${todayKey}`,
      }).catch(() => {});
    }
  }

  // ai_generated_code: Schedule periodic evaluation of Smart Delegation & Escalation SLA rules every 15 minutes
  private static async checkAutomationRulesSweep() {
    const nowMs = Date.now();
    if (nowMs - this.lastAutomationSweepAt < 15 * 60 * 1000) return;
    this.lastAutomationSweepAt = nowMs;

    const slot = Math.floor(nowMs / (15 * 60 * 1000));
    await JobQueueService.enqueuePeriodic({
      type: 'DELEGATION_RULES_SWEEP',
      payload: { slot },
      idempotencyKey: `delegation_sweep:${slot}`,
    }).catch(() => {});
  }
}
