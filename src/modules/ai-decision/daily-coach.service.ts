import { prisma } from '../../common/prisma';
import { getTimezoneDayBounds } from '../../common/timezone';
import { AiProviderService } from '../../common/ai/ai-provider.service';

export interface DailyPriorityItem {
  title: string;
  category: 'TASK' | 'DELEGATION' | 'FOLLOW_UP' | 'PR_WATCHDOG' | 'MEETING';
  urgency: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  why: string;
  actionStep: string;
  route: string;
}

export interface DelegationNudgeItem {
  person: string;
  item: string;
  suggestedNudge: string;
}

export interface WorkImprovementItem {
  title: string;
  impact: 'HIGH' | 'MEDIUM';
  recommendation: string;
}

export interface DailyCoachBrief {
  generatedAt: string;
  aiProvider: string;
  executiveBrief: string;
  metricsSnapshot: {
    openTasks: number;
    overdueTasks: number;
    delegatedTasks: number;
    openFollowUps: number;
    overdueFollowUps: number;
    stalledPrs: number;
    meetingsToday: number;
  };
  topPriorities: DailyPriorityItem[];
  delegationNudges: DelegationNudgeItem[];
  workImprovements: WorkImprovementItem[];
}

export class DailyCoachService {
  public static async generateDailyBrief(
    orgId: string,
    userId: string,
    focusGoal?: string,
    regenerate = false
  ): Promise<DailyCoachBrief> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { displayName: true, timezone: true },
    });

    const tz = user?.timezone || 'Asia/Karachi';
    const { startOfDay, endOfDay } = getTimezoneDayBounds(tz);
    const now = new Date();
    const dateKey = `${startOfDay.getFullYear()}-${String(startOfDay.getMonth() + 1).padStart(2, '0')}-${String(startOfDay.getDate()).padStart(2, '0')}`;

    if (!regenerate && !focusGoal) {
      const cached = await prisma.dailyCoachCache.findUnique({
        where: { orgId_userId_dateKey: { orgId, userId, dateKey } },
      });
      if (cached?.briefJson) return cached.briefJson as unknown as DailyCoachBrief;
    }

    const [openTasks, openFollowUps, meetingsToday, stalledPrs, recentPulses] = await Promise.all([
      prisma.task.findMany({
        where: {
          userId,
          orgId,
          status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING'] },
        },
        orderBy: [{ dueAt: 'asc' }, { priority: 'desc' }],
        take: 25,
      }),
      prisma.followUp.findMany({
        where: { userId, orgId, status: 'OPEN' },
        orderBy: { nextFollowUpAt: 'asc' },
        take: 15,
      }),
      prisma.meeting.findMany({
        where: {
          userId,
          orgId,
          startedAt: { gte: startOfDay, lte: endOfDay },
        },
        orderBy: { startedAt: 'asc' },
        take: 10,
      }),
      prisma.pullRequestWatch.findMany({
        where: { orgId, status: 'OPEN', isStalled: true },
        orderBy: { openedAt: 'asc' },
        take: 10,
      }),
      prisma.devExPulse.findMany({
        where: { orgId },
        orderBy: { submittedAt: 'desc' },
        take: 5,
      }),
    ]);

    const overdueTasks = openTasks.filter((t) => t.dueAt && new Date(t.dueAt) < now);
    const delegatedTasks = openTasks.filter((t) => t.type === 'DELEGATED');
    const overdueFollowUps = openFollowUps.filter((f) => new Date(f.nextFollowUpAt) < startOfDay);

    const metricsSnapshot = {
      openTasks: openTasks.length,
      overdueTasks: overdueTasks.length,
      delegatedTasks: delegatedTasks.length,
      openFollowUps: openFollowUps.length,
      overdueFollowUps: overdueFollowUps.length,
      stalledPrs: stalledPrs.length,
      meetingsToday: meetingsToday.length,
    };

    // Build deterministic fallback first
    const fallback = this.buildDeterministicBrief(
      user?.displayName || 'Team Lead',
      metricsSnapshot,
      openTasks,
      overdueTasks,
      delegatedTasks,
      openFollowUps,
      overdueFollowUps,
      stalledPrs,
      meetingsToday
    );

    try {
      const prompt = `You are an elite Executive Engineering Coach helping "${user?.displayName || 'Team Lead'}" plan and improve their daily work.
Timezone: ${tz}. Current time: ${now.toISOString()}.
${focusGoal ? `Lead's Focus Request Today: "${focusGoal}"\n` : ''}
Live Workload Telemetry:
- Metrics: ${JSON.stringify(metricsSnapshot)}
- Overdue Tasks: ${JSON.stringify(overdueTasks.slice(0, 6).map((t) => ({ title: t.title, priority: t.priority, type: t.type, assignee: t.assigneeName, dueAt: t.dueAt })))}
- Other Open Tasks: ${JSON.stringify(openTasks.slice(0, 8).map((t) => ({ title: t.title, priority: t.priority, status: t.status, type: t.type, assignee: t.assigneeName })))}
- Open Follow-ups: ${JSON.stringify(openFollowUps.slice(0, 6).map((f) => ({ contact: f.contactName, subject: f.subject, dueAt: f.nextFollowUpAt })))}
- Stalled PRs (>24h): ${JSON.stringify(stalledPrs.slice(0, 5).map((p) => ({ repo: p.repository, pr: p.prNumber, title: p.title, author: p.authorUsername })))}
- Meetings Today: ${JSON.stringify(meetingsToday.map((m) => ({ title: m.title, startedAt: m.startedAt })))}
- Recent Team DevEx Pulses: ${JSON.stringify(recentPulses.map((p) => ({ score: p.score, focusHours: p.focusTimeHours, friction: p.frictionArea })))}

Return STRICT JSON matching this exact schema:
{
  "executiveBrief": "2-3 concise sentences summarizing today's highest leverage focus and bottlenecks.",
  "topPriorities": [
    {
      "title": "string",
      "category": "TASK" | "DELEGATION" | "FOLLOW_UP" | "PR_WATCHDOG" | "MEETING",
      "urgency": "CRITICAL" | "HIGH" | "MEDIUM",
      "why": "short reason referencing actual item",
      "actionStep": "concrete next step",
      "route": "/tasks" | "/followups" | "/meetings" | "/integrations"
    }
  ],
  "delegationNudges": [
    {
      "person": "name",
      "item": "task/follow-up/PR",
      "suggestedNudge": "short ready-to-send message"
    }
  ],
  "workImprovements": [
    {
      "title": "string",
      "impact": "HIGH" | "MEDIUM",
      "recommendation": "actionable workflow/process improvement based on the telemetry above"
    }
  ]
}`;

      const aiRes = await AiProviderService.generateJson<
        Omit<DailyCoachBrief, 'generatedAt' | 'aiProvider' | 'metricsSnapshot'>
      >(prompt, {
        orgId,
        systemInstruction:
          'You are a pragmatic Engineering Lead productivity coach. Reference only items from the provided telemetry; never invent fake tasks or names.',
        temperature: 0.3,
        timeoutMs: 25000,
      });

      if (aiRes?.data?.executiveBrief) {
        const brief = {
          generatedAt: now.toISOString(),
          aiProvider: `${aiRes.provider} (${aiRes.model})`,
          executiveBrief: aiRes.data.executiveBrief,
          metricsSnapshot,
          topPriorities: aiRes.data.topPriorities?.length ? aiRes.data.topPriorities : fallback.topPriorities,
          delegationNudges: aiRes.data.delegationNudges || fallback.delegationNudges,
          workImprovements: aiRes.data.workImprovements?.length ? aiRes.data.workImprovements : fallback.workImprovements,
        };
        await this.persistCache(orgId, userId, dateKey, brief);
        return brief;
      }
    } catch (err: any) {
      console.warn('AI Daily Coach generation failed, using deterministic brief:', err?.message || err);
    }

    await this.persistCache(orgId, userId, dateKey, fallback);
    return fallback;
  }

  private static async persistCache(orgId: string, userId: string, dateKey: string, brief: DailyCoachBrief) {
    await prisma.dailyCoachCache.upsert({
      where: { orgId_userId_dateKey: { orgId, userId, dateKey } },
      update: { briefJson: brief as any },
      create: { orgId, userId, dateKey, briefJson: brief as any },
    }).catch(() => {});
  }

  private static buildDeterministicBrief(
    displayName: string,
    metrics: DailyCoachBrief['metricsSnapshot'],
    openTasks: any[],
    overdueTasks: any[],
    delegatedTasks: any[],
    openFollowUps: any[],
    overdueFollowUps: any[],
    stalledPrs: any[],
    meetingsToday: any[]
  ): DailyCoachBrief {
    const topPriorities: DailyPriorityItem[] = [];

    if (stalledPrs.length > 0) {
      topPriorities.push({
        title: `Unblock Stalled PR #${stalledPrs[0].prNumber}: ${stalledPrs[0].title}`,
        category: 'PR_WATCHDOG',
        urgency: 'CRITICAL',
        why: `${stalledPrs.length} PR(s) have exceeded review SLA (>24h).`,
        actionStep: 'Assign a reviewer or pair-review in Integrations Watchdog.',
        route: '/integrations',
      });
    }

    if (overdueTasks.length > 0) {
      topPriorities.push({
        title: `Resolve Overdue Task: ${overdueTasks[0].title}`,
        category: 'TASK',
        urgency: 'CRITICAL',
        why: `${overdueTasks.length} task(s) are past their due date.`,
        actionStep: 'Complete, delegate, or reschedule overdue items in Tasks.',
        route: '/tasks',
      });
    } else if (openTasks.length > 0) {
      topPriorities.push({
        title: `Advance Priority Task: ${openTasks[0].title}`,
        category: 'TASK',
        urgency: 'HIGH',
        why: `Highest priority active item (${openTasks[0].priority}).`,
        actionStep: 'Block 60 minutes of focus time to move this to completion.',
        route: '/tasks',
      });
    }

    if (overdueFollowUps.length > 0) {
      topPriorities.push({
        title: `Follow Up with ${overdueFollowUps[0].contactName}: ${overdueFollowUps[0].subject}`,
        category: 'FOLLOW_UP',
        urgency: 'HIGH',
        why: `${overdueFollowUps.length} follow-up(s) are overdue.`,
        actionStep: 'Send a quick email nudge or convert to a tracked task.',
        route: '/followups',
      });
    }

    if (meetingsToday.length > 0) {
      topPriorities.push({
        title: `Prepare for Today's Meeting: ${meetingsToday[0].title}`,
        category: 'MEETING',
        urgency: 'MEDIUM',
        why: `${meetingsToday.length} meeting(s) scheduled today.`,
        actionStep: 'Review open action items before joining.',
        route: '/meetings',
      });
    }

    const delegationNudges: DelegationNudgeItem[] = [
      ...delegatedTasks.slice(0, 2).map((t) => ({
        person: t.assigneeName || 'Team Member',
        item: t.title,
        suggestedNudge: `Hi ${t.assigneeName || 'there'}, quick check-in on "${t.title}" — any blockers I can help clear today?`,
      })),
      ...openFollowUps.slice(0, 2).map((f) => ({
        person: f.contactName,
        item: f.subject,
        suggestedNudge: `Hi ${f.contactName}, following up on "${f.subject}" — let me know where things stand.`,
      })),
    ];

    const workImprovements: WorkImprovementItem[] = [
      {
        title: metrics.overdueTasks > 0 ? 'Clear Overdue Debt Before New Commitments' : 'Protect Deep-Work Focus Blocks',
        impact: 'HIGH',
        recommendation:
          metrics.overdueTasks > 0
            ? `You have ${metrics.overdueTasks} overdue task(s). Triage or re-scope them in the first 30 minutes of your day.`
            : 'Batch Slack/email follow-ups into two 20-minute windows to protect uninterrupted engineering leadership focus.',
      },
      {
        title: 'Automate Meeting-to-Task Conversion',
        impact: 'MEDIUM',
        recommendation:
          'Use "Convert All Open Actions" in Meetings and "To Task" in Follow-ups so no verbal commitment slips.',
      },
      {
        title: 'Keep Strategic Vector Memory Synced',
        impact: 'MEDIUM',
        recommendation:
          'Sync Vector Memory after major architecture meetings so your RAG Copilot can answer team questions with citations.',
      },
    ];

    return {
      generatedAt: new Date().toISOString(),
      aiProvider: 'LOCAL_HEURISTIC',
      executiveBrief: `${displayName}, you have ${metrics.openTasks} open task(s) (${metrics.overdueTasks} overdue), ${metrics.openFollowUps} open follow-up(s), ${metrics.stalledPrs} stalled PR(s), and ${metrics.meetingsToday} meeting(s) today.`,
      metricsSnapshot: metrics,
      topPriorities,
      delegationNudges,
      workImprovements,
    };
  }
}
