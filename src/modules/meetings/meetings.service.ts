import { Prisma, TaskStatus, TaskType } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { EmailService } from '../email/email.service';
import { AiDecompositionService } from '../inbox/ai-decomposition.service';
import { VectorMemoryService } from '../ai-decision/vector-memory.service';
import { orgFilter } from '../../common/utils/org-scope';
import {
  CreateMeetingInput,
  UpdateMeetingInput,
  CreateMeetingActionInput,
  UpdateMeetingActionInput,
  CreateDecisionInput,
  UpdateDecisionInput,
  MeetingFilters,
  DecisionFilters,
  IngestMeetingInput,
} from './meetings.types';

export class MeetingsService {
  public static async findMeetings(userId: string, filters: MeetingFilters, orgId?: string) {
    const where: Prisma.MeetingWhereInput = {
      userId,
      ...orgFilter(orgId),
    };

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.search) {
      where.OR = [
        { title: { contains: filters.search, mode: 'insensitive' } },
        { description: { contains: filters.search, mode: 'insensitive' } },
        { notesMarkdown: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    if (filters.from || filters.to) {
      where.startedAt = {};
      if (filters.from) {
        where.startedAt.gte = filters.from;
      }
      if (filters.to) {
        where.startedAt.lte = filters.to;
      }
    }

    const [total, items] = await Promise.all([
      prisma.meeting.count({ where }),
      prisma.meeting.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        skip: filters.offset,
        take: filters.limit,
        include: {
          _count: {
            select: {
              actions: true,
              decisions: true,
            },
          },
          actions: {
            where: { isCompleted: false },
            select: { id: true, title: true, ownerName: true, dueAt: true },
          },
        },
      }),
    ]);

    return {
      total,
      limit: filters.limit,
      offset: filters.offset,
      items,
    };
  }

  public static async getMeetingById(userId: string, meetingId: string, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
      include: {
        actions: {
          orderBy: { createdAt: 'asc' },
          include: {
            task: {
              select: { id: true, status: true, title: true },
            },
          },
        },
        decisions: {
          orderBy: { decidedAt: 'desc' },
        },
        followUps: {
          select: { id: true, contactName: true, subject: true, status: true },
        },
      },
    });

    return meeting;
  }

  public static async createMeeting(userId: string, data: CreateMeetingInput, orgId?: string) {
    const meeting = await prisma.meeting.create({
      data: {
        userId,
        orgId: orgId ?? null,
        title: data.title,
        description: data.description,
        status: data.status,
        startedAt: data.startedAt,
        endedAt: data.endedAt,
        location: data.location,
        meetingUrl: data.meetingUrl || null,
        participants: data.participants,
        notesMarkdown: data.notesMarkdown,
      },
      include: {
        actions: true,
        decisions: true,
      },
    });

    return meeting;
  }

  public static async updateMeeting(userId: string, meetingId: string, data: UpdateMeetingInput, orgId?: string, targetOrgId?: string) {
    const existing = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const updated = await prisma.meeting.update({
      where: { id: meetingId },
      data: {
        orgId: targetOrgId !== undefined ? targetOrgId : existing.orgId,
        title: data.title ?? undefined,
        description: data.description !== undefined ? data.description : undefined,
        status: data.status ?? undefined,
        startedAt: data.startedAt ?? undefined,
        endedAt: data.endedAt !== undefined ? data.endedAt : undefined,
        location: data.location !== undefined ? data.location : undefined,
        meetingUrl: data.meetingUrl !== undefined ? (data.meetingUrl || null) : undefined,
        participants: data.participants !== undefined ? data.participants : undefined,
        notesMarkdown: data.notesMarkdown !== undefined ? data.notesMarkdown : undefined,
      },
      include: {
        actions: true,
        decisions: true,
      },
    });

    if (updated.orgId && updated.notesMarkdown) {
      const { JobQueueService } = await import('../../common/queue/job-queue.service');
      await JobQueueService.enqueue({
        orgId: updated.orgId,
        type: 'VECTOR_INDEX',
        payload: {
          orgId: updated.orgId,
          entityType: 'MEETING',
          entityId: updated.id,
          title: updated.title,
          content: updated.notesMarkdown,
          visibility: 'TEAM',
          ownerUserId: userId,
        },
        idempotencyKey: `vector_index:meeting:${updated.id}:${updated.updatedAt.getTime()}`,
      }).catch(() => {});
    }

    return updated;
  }

  public static async deleteMeeting(userId: string, meetingId: string, orgId?: string) {
    const existing = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return false;
    }

    await prisma.meeting.delete({
      where: { id: meetingId },
    });

    return true;
  }

  // ----------------------------------------------------
  // Meeting Actions Sub-Operations
  // ----------------------------------------------------

  public static async addAction(userId: string, meetingId: string, data: CreateMeetingActionInput) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return null;
    }

    const action = await prisma.meetingAction.create({
      data: {
        meetingId,
        title: data.title,
        ownerName: data.ownerName,
        dueAt: data.dueAt,
      },
    });

    if (meeting.orgId) {
      const { WorkflowAutomationService } = await import('../lead-automation/workflow-automation.service');
      await WorkflowAutomationService.onMeetingActionCreated(meeting.orgId, action.id).catch(() => {});
    }

    return action;
  }

  public static async updateAction(
    userId: string,
    meetingId: string,
    actionId: string,
    data: UpdateMeetingActionInput
  ) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return null;
    }

    const existingAction = await prisma.meetingAction.findFirst({
      where: { id: actionId, meetingId },
    });

    if (!existingAction) {
      return null;
    }

    const updated = await prisma.meetingAction.update({
      where: { id: actionId },
      data: {
        title: data.title ?? undefined,
        ownerName: data.ownerName !== undefined ? data.ownerName : undefined,
        dueAt: data.dueAt !== undefined ? data.dueAt : undefined,
        isCompleted: data.isCompleted !== undefined ? data.isCompleted : undefined,
      },
      include: {
        task: {
          select: { id: true, status: true, title: true },
        },
      },
    });

    return updated;
  }

  public static async deleteAction(userId: string, meetingId: string, actionId: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return false;
    }

    const existingAction = await prisma.meetingAction.findFirst({
      where: { id: actionId, meetingId },
    });

    if (!existingAction) {
      return false;
    }

    await prisma.meetingAction.delete({
      where: { id: actionId },
    });

    return true;
  }

  public static async convertActionToTask(userId: string, meetingId: string, actionId: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return null;
    }

    const action = await prisma.meetingAction.findFirst({
      where: { id: actionId, meetingId },
    });

    if (!action) {
      return null;
    }

    // If already converted to a task, return existing
    if (action.taskId) {
      const existingTask = await prisma.task.findUnique({
        where: { id: action.taskId },
      });
      if (existingTask) {
        return { action, task: existingTask, alreadyConverted: true };
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      const isDelegated = !!action.ownerName && action.ownerName.trim().length > 0;

      const createdTask = await tx.task.create({
        data: {
          userId,
          orgId: meeting.orgId ?? null,
          title: action.title,
          description: `Action item from meeting: "${meeting.title}"\nAssigned owner: ${action.ownerName || 'Self'}`,
          type: isDelegated ? TaskType.DELEGATED : TaskType.TASK,
          status: TaskStatus.PLANNED,
          dueAt: action.dueAt,
          assigneeName: isDelegated ? action.ownerName : null,
          sourceSystem: 'MEETING',
          sourceUrl: meeting.meetingUrl || null,
        },
      });

      const updatedAction = await tx.meetingAction.update({
        where: { id: actionId },
        data: { taskId: createdTask.id },
        include: {
          task: {
            select: { id: true, status: true, title: true },
          },
        },
      });

      return {
        action: updatedAction,
        task: createdTask,
        alreadyConverted: false,
      };
    });

    return result;
  }

  public static async convertAllActions(userId: string, meetingId: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
      include: { actions: true },
    });

    if (!meeting) {
      return null;
    }

    const pendingActions = meeting.actions.filter((a) => !a.taskId && !a.isCompleted);
    const createdTasks: any[] = [];

    for (const action of pendingActions) {
      const converted = await this.convertActionToTask(userId, meetingId, action.id);
      if (converted && !converted.alreadyConverted) {
        createdTasks.push(converted.task);
      }
    }

    const updatedMeeting = await this.getMeetingById(userId, meetingId);
    return {
      convertedCount: createdTasks.length,
      tasks: createdTasks,
      meeting: updatedMeeting,
    };
  }

  public static async emailRecap(
    userId: string,
    meetingId: string,
    recipients: string[],
    customNote?: string
  ) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
      include: {
        actions: { orderBy: { createdAt: 'asc' } },
        decisions: { orderBy: { decidedAt: 'asc' } },
      },
    });

    if (!meeting) {
      return { found: false, sentCount: 0, errors: ['Meeting not found'] };
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        displayName: true,
        orgMemberships: {
          where: { isActive: true },
          take: 1,
          select: { orgId: true },
        },
      },
    });
    const orgId = user?.orgMemberships[0]?.orgId;
    const organizer = user?.displayName || 'Meeting Organizer';

    const actionsHtml =
      meeting.actions.length > 0
        ? `<ul>${meeting.actions
            .map(
              (a) =>
                `<li>${a.isCompleted ? '<s>' : ''}${a.title}${a.isCompleted ? '</s>' : ''}${
                  a.ownerName ? ` <em>(${a.ownerName})</em>` : ''
                }</li>`
            )
            .join('')}</ul>`
        : '<p style="color:#64748b;">No action items recorded.</p>';

    const decisionsHtml =
      meeting.decisions.length > 0
        ? `<ul>${meeting.decisions
            .map((d) => `<li><strong>${d.title}</strong>${d.description ? `: ${d.description}` : ''}</li>`)
            .join('')}</ul>`
        : '<p style="color:#64748b;">No formal decisions logged.</p>';

    const htmlBody = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #0f172a;">
        <h2 style="margin-bottom: 4px;">Meeting Recap: ${meeting.title}</h2>
        <p style="font-size: 13px; color: #64748b; margin-top: 0;">Organized by ${organizer} • ${new Date(
          meeting.startedAt
        ).toLocaleString()}</p>
        ${customNote ? `<p style="background:#eef2ff;padding:10px 14px;border-radius:6px;font-size:14px;">${customNote}</p>` : ''}
        ${meeting.description ? `<p style="font-size:14px;color:#334155;">${meeting.description}</p>` : ''}
        <h3 style="font-size:15px;margin-top:18px;">Decisions</h3>
        ${decisionsHtml}
        <h3 style="font-size:15px;margin-top:18px;">Action Items</h3>
        ${actionsHtml}
        ${
          meeting.notesMarkdown
            ? `<h3 style="font-size:15px;margin-top:18px;">Notes</h3><pre style="white-space:pre-wrap;font-family:inherit;background:#f8fafc;padding:12px;border-radius:6px;font-size:13px;">${meeting.notesMarkdown}</pre>`
            : ''
        }
      </div>
    `;

    const textBody = [
      `Meeting Recap: ${meeting.title}`,
      `Organizer: ${organizer}`,
      customNote ? `\nNote: ${customNote}` : '',
      `\nDecisions:\n${meeting.decisions.map((d) => `- ${d.title}`).join('\n') || 'None'}`,
      `\nAction Items:\n${meeting.actions.map((a) => `- [${a.isCompleted ? 'x' : ' '}] ${a.title}${a.ownerName ? ` (${a.ownerName})` : ''}`).join('\n') || 'None'}`,
      meeting.notesMarkdown ? `\nNotes:\n${meeting.notesMarkdown}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    let sentCount = 0;
    const errors: string[] = [];
    for (const email of recipients) {
      const res = await EmailService.sendEmail({
        orgId,
        userId,
        to: email,
        subject: `Meeting Recap: ${meeting.title}`,
        htmlBody,
        textBody,
        templateType: 'NOTIFICATION',
      });
      if (res.sent) {
        sentCount++;
      } else if (res.error) {
        errors.push(`${email}: ${res.error}`);
      }
    }

    return { found: true, sentCount, errors };
  }

  // ----------------------------------------------------
  // Meeting Decisions Sub-Operations
  // ----------------------------------------------------

  public static async addDecision(userId: string, meetingId: string, data: CreateDecisionInput) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return null;
    }

    const decision = await prisma.decision.create({
      data: {
        meetingId,
        title: data.title,
        description: data.description,
        decidedAt: data.decidedAt,
      },
    });

    if (meeting.orgId) {
      const { JobQueueService } = await import('../../common/queue/job-queue.service');
      await JobQueueService.enqueue({
        orgId: meeting.orgId,
        type: 'VECTOR_INDEX',
        payload: {
          orgId: meeting.orgId,
          entityType: 'DECISION',
          entityId: decision.id,
          title: decision.title,
          content: decision.description || decision.title,
          visibility: 'ORG',
        },
        idempotencyKey: `vector_index:decision:${decision.id}`,
      }).catch(() => {});
    }

    return decision;
  }

  public static async updateDecision(
    userId: string,
    meetingId: string,
    decisionId: string,
    data: UpdateDecisionInput
  ) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return null;
    }

    const existing = await prisma.decision.findFirst({
      where: { id: decisionId, meetingId },
    });

    if (!existing) {
      return null;
    }

    const updated = await prisma.decision.update({
      where: { id: decisionId },
      data: {
        title: data.title ?? undefined,
        description: data.description !== undefined ? data.description : undefined,
        decidedAt: data.decidedAt ?? undefined,
      },
    });

    if (meeting.orgId) {
      const { JobQueueService } = await import('../../common/queue/job-queue.service');
      await JobQueueService.enqueue({
        orgId: meeting.orgId,
        type: 'VECTOR_INDEX',
        payload: {
          orgId: meeting.orgId,
          entityType: 'DECISION',
          entityId: updated.id,
          title: updated.title,
          content: updated.description || updated.title,
          visibility: 'ORG',
        },
        idempotencyKey: `vector_index:decision:${updated.id}:${Date.now()}`,
      }).catch(() => {});
    }

    return updated;
  }

  public static async deleteDecision(userId: string, meetingId: string, decisionId: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      return false;
    }

    const existing = await prisma.decision.findFirst({
      where: { id: decisionId, meetingId },
    });

    if (!existing) {
      return false;
    }

    await prisma.decision.delete({
      where: { id: decisionId },
    });

    return true;
  }

  // ----------------------------------------------------
  // Global Decisions Log Across All Meetings
  // ----------------------------------------------------

  public static async findDecisions(userId: string, filters: DecisionFilters, orgId?: string) {
    const where: Prisma.DecisionWhereInput = orgId
      ? { meeting: { userId, orgId } }
      : {
          OR: [
            { userId },
            { meeting: { userId } },
          ],
        };

    if (filters.search) {
      where.AND = [
        {
          OR: [
            { title: { contains: filters.search, mode: 'insensitive' } },
            { description: { contains: filters.search, mode: 'insensitive' } },
            { meeting: { title: { contains: filters.search, mode: 'insensitive' } } },
          ],
        },
      ];
    }

    if (filters.from || filters.to) {
      where.decidedAt = {};
      if (filters.from) {
        where.decidedAt.gte = filters.from;
      }
      if (filters.to) {
        where.decidedAt.lte = filters.to;
      }
    }

    const [total, items] = await Promise.all([
      prisma.decision.count({ where }),
      prisma.decision.findMany({
        where,
        orderBy: { decidedAt: 'desc' },
        skip: filters.offset,
        take: filters.limit,
        include: {
          meeting: {
            select: {
              id: true,
              title: true,
              startedAt: true,
              location: true,
              status: true,
            },
          },
        },
      }),
    ]);

    return {
      total,
      limit: filters.limit,
      offset: filters.offset,
      items,
    };
  }

  /**
   * Unified Extension Ingestion: Upsert Meeting from Browser/Teams extension,
   * optionally decompose transcript with AI into actions/decisions/follow-ups,
   * and index into Vector Memory.
   */
  public static async ingestTranscript(
    userId: string,
    orgId: string | undefined,
    input: IngestMeetingInput
  ) {
    const startedAt = input.startedAt || new Date();
    const status = input.isLive ? 'SCHEDULED' : 'COMPLETED';

    let existing = null;
    if (input.externalMeetingId) {
      existing = await prisma.meeting.findFirst({
        where: { userId, externalMeetingId: input.externalMeetingId },
        include: { actions: true, decisions: true },
      });
    } else if (input.meetingUrl) {
      const dayStart = new Date(startedAt);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(startedAt);
      dayEnd.setHours(23, 59, 59, 999);
      existing = await prisma.meeting.findFirst({
        where: {
          userId,
          meetingUrl: input.meetingUrl,
          startedAt: { gte: dayStart, lte: dayEnd },
        },
        include: { actions: true, decisions: true },
      });
    }

    let meeting;
    if (existing) {
      meeting = await prisma.meeting.update({
        where: { id: existing.id },
        data: {
          title: input.title || existing.title,
          status,
          endedAt: input.endedAt ?? (input.isLive ? null : new Date()),
          notesMarkdown: input.transcript,
          participants: input.participants ?? (existing.participants as any) ?? undefined,
          sourceSystem: input.sourceSystem || existing.sourceSystem,
          externalMeetingId: input.externalMeetingId || existing.externalMeetingId,
        },
      });
    } else {
      meeting = await prisma.meeting.create({
        data: {
          userId,
          orgId: orgId ?? null,
          title: input.title,
          description: `Captured automatically via ${input.sourceSystem || 'BROWSER_EXT'}`,
          status,
          startedAt,
          endedAt: input.endedAt ?? (input.isLive ? null : new Date()),
          meetingUrl: input.meetingUrl || null,
          participants: input.participants ?? undefined,
          notesMarkdown: input.transcript,
          sourceSystem: input.sourceSystem || 'BROWSER_EXT',
          externalMeetingId: input.externalMeetingId || null,
        },
      });
    }

    let actionsCount = 0;
    let decisionsCount = 0;
    let followUpsCount = 0;
    let aiProvider = 'NONE';

    if (input.autoDecompose && input.transcript.trim().length > 15) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true },
      });
      const decomp = await AiDecompositionService.decompose(
        input.transcript,
        user?.timezone || 'Asia/Karachi',
        orgId
      );
      aiProvider = decomp.provider || 'LOCAL_HEURISTIC';

      if (decomp.summary && !meeting.description?.includes(decomp.summary)) {
        await prisma.meeting.update({
          where: { id: meeting.id },
          data: { description: decomp.summary.slice(0, 1900) },
        });
      }

      const existingActionTitles = new Set(
        (existing?.actions || []).map((a) => a.title.toLowerCase().trim())
      );
      for (const t of decomp.tasks || []) {
        const cleanTitle = (t.title || '').trim();
        if (!cleanTitle || existingActionTitles.has(cleanTitle.toLowerCase())) continue;
        await prisma.meetingAction.create({
          data: {
            meetingId: meeting.id,
            title: cleanTitle.slice(0, 250),
            ownerName: t.assigneeName || null,
            dueAt: t.dueAt ? new Date(t.dueAt) : null,
          },
        });
        existingActionTitles.add(cleanTitle.toLowerCase());
        actionsCount++;
      }

      const existingDecisionTitles = new Set(
        (existing?.decisions || []).map((d) => d.title.toLowerCase().trim())
      );
      for (const d of decomp.decisions || []) {
        const cleanTitle = (d.title || '').trim();
        if (!cleanTitle || existingDecisionTitles.has(cleanTitle.toLowerCase())) continue;
        await prisma.decision.create({
          data: {
            userId,
            meetingId: meeting.id,
            title: cleanTitle.slice(0, 250),
            description: d.description || null,
            decidedAt: d.decidedAt ? new Date(d.decidedAt) : new Date(),
          },
        });
        existingDecisionTitles.add(cleanTitle.toLowerCase());
        decisionsCount++;
      }

      for (const f of decomp.followUps || []) {
        const contactName = (f.contactName || '').trim();
        const subject = (f.subject || '').trim();
        if (!contactName || !subject) continue;
        await prisma.followUp.create({
          data: {
            userId,
            contactName: contactName.slice(0, 120),
            subject: subject.slice(0, 240),
            context: f.context || `Captured from meeting: ${meeting.title}`,
            expectedOutcome: f.expectedOutcome || null,
            nextFollowUpAt: f.nextFollowUpAt ? new Date(f.nextFollowUpAt) : new Date(Date.now() + 86400000),
          },
        });
        followUpsCount++;
      }
    }

    if (orgId) {
      await VectorMemoryService.indexDocument(orgId, {
        entityType: 'MEETING',
        entityId: meeting.id,
        title: meeting.title,
        content: input.transcript,
        metadata: { sourceSystem: input.sourceSystem, startedAt },
      }).catch(() => {});
    }

    const fullMeeting = await this.getMeetingById(userId, meeting.id);
    return {
      meeting: fullMeeting,
      extracted: {
        actionsCount,
        decisionsCount,
        followUpsCount,
        provider: aiProvider,
      },
    };
  }
}
