// ai_generated_code: Assemble and cache 15-minute pre-meeting prep dossiers from org-scoped work signals
import { prisma } from '../../common/prisma';

export class PreMeetingDossierService {
  public static async buildForMeeting(orgId: string, userId: string, meetingId: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, orgId },
    });
    if (!meeting) throw new Error('Meeting not found');

    const attendees = this.extractAttendees(meeting.participants);
    const emails = attendees.map((a) => a.toLowerCase());

    const [tasks, followUps, prs, pulses, decisions] = await Promise.all([
      prisma.task.findMany({
        where: {
          orgId,
          OR: [
            { assigneeEmail: { in: emails } },
            { assigneeName: { in: attendees } },
            { userId },
          ],
          status: { in: ['INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING'] },
        },
        take: 12,
      }),
      prisma.followUp.findMany({
        where: { orgId, userId, status: { in: ['OPEN', 'WAITING'] } },
        take: 8,
      }),
      prisma.pullRequestWatch.findMany({
        where: { orgId, status: 'OPEN' },
        take: 8,
      }),
      prisma.devExPulse.findMany({
        where: { orgId },
        orderBy: { submittedAt: 'desc' },
        take: 5,
      }),
      prisma.decision.findMany({
        where: { meeting: { orgId } },
        orderBy: { decidedAt: 'desc' },
        take: 5,
      }),
    ]);

    const dossierJson = {
      meeting: { id: meeting.id, title: meeting.title, startedAt: meeting.startedAt },
      attendees,
      openTasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, dueAt: t.dueAt })),
      followUps: followUps.map((f) => ({ id: f.id, subject: f.subject, nextFollowUpAt: f.nextFollowUpAt })),
      pullRequests: prs.map((p) => ({ id: p.id, title: p.title, repository: p.repository, isStalled: p.isStalled })),
      pulses: pulses.map((p) => ({ score: p.score, frictionArea: p.frictionArea, notes: p.notes })),
      decisions: decisions.map((d) => ({ id: d.id, title: d.title })),
    };
    const summary = `${meeting.title}: ${tasks.length} open tasks, ${followUps.length} follow-ups, ${prs.length} active PRs.`;

    return prisma.preMeetingDossier.upsert({
      where: { meetingId },
      update: { attendees, summary, dossierJson, generatedAt: new Date() },
      create: { orgId, userId, meetingId, attendees, summary, dossierJson },
    });
  }

  public static async getForMeeting(orgId: string, userId: string, meetingId: string) {
    const existing = await prisma.preMeetingDossier.findFirst({
      where: { meetingId, orgId, userId },
    });
    if (existing) return existing;
    return this.buildForMeeting(orgId, userId, meetingId);
  }

  private static extractAttendees(participants: unknown): string[] {
    if (!participants) return [];
    if (Array.isArray(participants)) {
      return participants
        .map((p: any) => (typeof p === 'string' ? p : p?.email || p?.name || ''))
        .filter(Boolean);
    }
    return [];
  }
}
