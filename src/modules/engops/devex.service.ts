import { prisma } from '../../common/prisma';
import { getTimezoneOffsetMinutes } from '../../common/timezone';
import { SubmitPulseInput, DevExRadarMetrics } from './engops.types';

// Weekends, and before 08:00 or after 19:00 in the member's timezone
function isAfterHours(date: Date, timezone: string): boolean {
  const local = new Date(date.getTime() + getTimezoneOffsetMinutes(timezone, date) * 60000);
  const day = local.getUTCDay();
  const hour = local.getUTCHours();
  return day === 0 || day === 6 || hour < 8 || hour >= 19;
}

export class DevExService {
  /**
   * Submit weekly engineer sentiment & friction pulse
   */
  public static async submitPulse(orgId: string, userId: string, input: SubmitPulseInput) {
    const team = input.teamId ? await prisma.team.findFirst({ where: { id: input.teamId, orgId }, select: { id: true } }) : null;
    return prisma.devExPulse.create({
      data: {
        orgId,
        userId: input.isAnonymous ? null : userId,
        score: input.score,
        frictionArea: input.frictionArea,
        focusTimeHours: input.focusTimeHours || null,
        onCallBurden: input.onCallBurden,
        notes: input.notes || null,
        isAnonymous: input.isAnonymous,
        teamId: team?.id ?? null,
      },
    });
  }

  /**
   * Aggregate DevEx Radar metrics & burnout telemetry
   */
  public static async getRadar(orgId: string, days = 30): Promise<DevExRadarMetrics> {
    const timeframeStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const pulses = await prisma.devExPulse.findMany({
      where: {
        orgId,
        submittedAt: { gte: timeframeStart },
      },
      orderBy: { submittedAt: 'desc' },
    });

    const totalSubmissions = pulses.length;
    if (totalSubmissions === 0) {
      return {
        averageScore: null,
        totalSubmissions: 0,
        burnoutRisk: 'NO_DATA',
        averageFocusTimeHours: null,
        averageOnCallBurden: null,
        frictionBreakdown: {},
        topFrictionArea: 'NONE',
      };
    }

    const avgScore = parseFloat(
      (pulses.reduce((sum, p) => sum + p.score, 0) / totalSubmissions).toFixed(1)
    );

    const focusHoursList = pulses
      .filter((p) => p.focusTimeHours !== null && p.focusTimeHours !== undefined)
      .map((p) => p.focusTimeHours!);
    const avgFocusHours =
      focusHoursList.length > 0
        ? parseFloat((focusHoursList.reduce((a, b) => a + b, 0) / focusHoursList.length).toFixed(1))
        : null;

    const onCallList = pulses
      .filter((p) => p.onCallBurden !== null && p.onCallBurden !== undefined)
      .map((p) => p.onCallBurden!);
    const avgOnCallBurden =
      onCallList.length > 0
        ? parseFloat((onCallList.reduce((a, b) => a + b, 0) / onCallList.length).toFixed(1))
        : null;

    // Friction breakdown
    const frictionMap: Record<string, number> = {};
    for (const p of pulses) {
      const area = p.frictionArea || 'NONE';
      frictionMap[area] = (frictionMap[area] || 0) + 1;
    }

    let topFrictionArea = 'NONE';
    let maxCount = -1;
    for (const [area, count] of Object.entries(frictionMap)) {
      if (area !== 'NONE' && count > maxCount) {
        maxCount = count;
        topFrictionArea = area;
      }
    }

    // Burnout risk calculation
    let burnoutRisk: 'LOW' | 'MODERATE' | 'HIGH' = 'LOW';
    if (avgScore <= 2.8 || (avgOnCallBurden ?? 0) >= 3.8 || (avgFocusHours ?? Infinity) < 12) {
      burnoutRisk = 'HIGH';
    } else if (avgScore <= 3.5 || (avgOnCallBurden ?? 0) >= 3.0) {
      burnoutRisk = 'MODERATE';
    }

    return {
      averageScore: avgScore,
      totalSubmissions,
      burnoutRisk,
      averageFocusTimeHours: avgFocusHours,
      averageOnCallBurden: avgOnCallBurden,
      frictionBreakdown: frictionMap,
      topFrictionArea,
    };
  }

  /**
   * Workload Overload Radar: Detect engineers carrying excessive task backlog
   */
  public static async getWorkloadRadar(orgId: string) {
    const memberships = await prisma.orgMembership.findMany({
      where: { orgId, isActive: true },
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            email: true,
            tasks: {
              where: {
                orgId,
                deletedAt: null,
                status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS'] },
              },
              select: {
                id: true,
                title: true,
                dueAt: true,
                priority: true,
              },
            },
          },
        },
      },
    });

    const now = new Date();
    return memberships.map((m) => {
      const openTasks = m.user.tasks.length;
      const overdueTasks = m.user.tasks.filter((t) => t.dueAt && new Date(t.dueAt) < now).length;
      const urgentTasks = m.user.tasks.filter((t) => t.priority === 'URGENT' || t.priority === 'HIGH').length;

      let overloadLevel: 'NORMAL' | 'ELEVATED' | 'CRITICAL' = 'NORMAL';
      if (overdueTasks >= 4 || openTasks >= 15) overloadLevel = 'CRITICAL';
      else if (overdueTasks >= 2 || openTasks >= 8) overloadLevel = 'ELEVATED';

      return {
        userId: m.user.id,
        displayName: m.user.displayName,
        email: m.user.email,
        role: m.role,
        department: m.department,
        openTasks,
        overdueTasks,
        urgentTasks,
        overloadLevel,
      };
    });
  }

  // ai_generated_code: Composite burnout and review-bottleneck radar from PR load, WIP, calendar, and pulses
  public static async getBurnoutRadar(orgId: string) {
    const members = await prisma.orgMembership.findMany({
      where: { orgId, isActive: true },
      include: { user: { select: { id: true, displayName: true, email: true, timezone: true } } },
    });
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const rows = [];
    for (const member of members) {
      const [openWip, reviewLoad, recentPrs, meetings, pulse, calendarEvents] = await Promise.all([
        prisma.task.count({
          where: { orgId, userId: member.userId, status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING'] } },
        }),
        prisma.pullRequestWatch.count({
          where: { orgId, status: 'OPEN', authorEmail: member.user.email },
        }),
        prisma.pullRequestWatch.findMany({
          where: { orgId, authorEmail: member.user.email, lastActivityAt: { gte: weekAgo } },
          select: { lastActivityAt: true },
        }),
        prisma.meeting.count({
          where: { orgId, userId: member.userId, startedAt: { gte: weekAgo } },
        }),
        prisma.devExPulse.findFirst({
          where: { orgId, userId: member.userId },
          orderBy: { submittedAt: 'desc' },
        }),
        prisma.calendarEvent.findMany({
          where: { userId: member.userId, orgId, startAt: { gte: weekAgo } },
          select: { startAt: true, endAt: true, allDay: true },
        }),
      ]);
      const meetingHours = calendarEvents.length
        ? calendarEvents.reduce((sum, event) => {
            if (event.allDay) return sum + 8;
            const end = event.endAt || new Date(event.startAt.getTime() + 45 * 60 * 1000);
            return sum + Math.max(0, (end.getTime() - event.startAt.getTime()) / 3_600_000);
          }, 0)
        : meetings * 0.75;
      let risk: 'LOW' | 'MODERATE' | 'HIGH' = 'LOW';
      if (openWip >= 12 || meetingHours >= 20 || (pulse && pulse.score <= 2.8) || reviewLoad >= 8) risk = 'HIGH';
      else if (openWip >= 8 || meetingHours >= 12 || (pulse && pulse.score <= 3.5) || reviewLoad >= 5) risk = 'MODERATE';
      rows.push({
        userId: member.userId,
        displayName: member.user.displayName,
        openWip,
        reviewLoad,
        afterHoursSignals: recentPrs.filter((pr) => isAfterHours(pr.lastActivityAt, member.user.timezone)).length,
        meetingHours,
        pulseScore: pulse?.score ?? null,
        burnoutRisk: risk,
        bottleneck: reviewLoad >= 6,
      });
    }
    return { members: rows };
  }

  // ai_generated_code: Sprint delivery confidence from WIP aging, stalled PRs, blockers, and OKR burn
  public static async getDeliveryRisk(orgId: string) {
    const [agingWip, blocked, stalledPrs, okrs] = await Promise.all([
      prisma.task.count({
        where: {
          orgId,
          status: { in: ['IN_PROGRESS', 'WAITING'] },
          updatedAt: { lt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000) },
        },
      }),
      prisma.task.count({ where: { orgId, status: 'WAITING' } }),
      prisma.pullRequestWatch.count({ where: { orgId, status: 'OPEN', isStalled: true } }),
      prisma.objective.findMany({ where: { orgId, status: { not: 'COMPLETED' } }, take: 20 }),
    ]);
    const avgOkr = okrs.length ? okrs.reduce((s, o) => s + o.progressPercent, 0) / okrs.length : 100;
    let confidence: 'GREEN' | 'AMBER' | 'RED' = 'GREEN';
    if (agingWip >= 8 || stalledPrs >= 5 || avgOkr < 40) confidence = 'RED';
    else if (agingWip >= 3 || blocked >= 3 || stalledPrs >= 2 || avgOkr < 70) confidence = 'AMBER';
    const mitigations = [];
    if (stalledPrs > 0) mitigations.push('Reassign reviewers on stalled pull requests.');
    if (blocked > 0) mitigations.push('Split or unblock waiting tickets this week.');
    if (avgOkr < 70) mitigations.push('Cut scope on lagging OKR key results.');
    return { confidence, agingWip, blocked, stalledPrs, avgOkrProgress: parseFloat(avgOkr.toFixed(1)), mitigations };
  }
}
