import { Prisma, TaskStatus, TaskType } from '@prisma/client';
import { AttachmentsService } from '../attachments/attachments.service';
import { prisma } from '../../common/prisma';
import { EmailService } from '../email/email.service';
import { AiDecompositionService } from '../inbox/ai-decomposition.service';
import { VectorMemoryService } from '../ai-decision/vector-memory.service';
import { orgFilter } from '../../common/utils/org-scope';
import { escapeHtml } from '../../common/html';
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

const titleKey = (value: string) => value.toLowerCase().trim();

// Dates come from the AI and are not always valid
function toDate(value?: string | Date | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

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

    if (updated.orgId !== existing.orgId) {
      await prisma.decision.updateMany({ where: { meetingId }, data: { orgId: updated.orgId } });
      await this.removeMemory([meetingId]);
    }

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
          visibility: 'PERSONAL',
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

    await this.removeMemory([meetingId]);
    await AttachmentsService.withFileCleanup({ meetingId }, () => prisma.meeting.delete({ where: { id: meetingId } }));

    return true;
  }

  // ai_generated_code: clear AI memory of meetings and their decisions before the records go away
  public static async removeMemory(meetingIds: string[]): Promise<void> {
    const decisions = await prisma.decision.findMany({
      where: { meetingId: { in: meetingIds } },
      select: { id: true },
    });
    await VectorMemoryService.removeEntities('DECISION', decisions.map((d) => d.id));
    await VectorMemoryService.removeEntities('MEETING', meetingIds);
  }

  // ----------------------------------------------------
  // Meeting Actions Sub-Operations
  // ----------------------------------------------------

  public static async addAction(userId: string, meetingId: string, data: CreateMeetingActionInput, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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
    data: UpdateMeetingActionInput,
    orgId?: string
  ) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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

  public static async deleteAction(userId: string, meetingId: string, actionId: string, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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

  public static async convertActionToTask(userId: string, meetingId: string, actionId: string, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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
      // Lock the action so two requests cannot both create a task for it
      const [locked] = await tx.$queryRaw<Array<{ taskId: string | null }>>`
        SELECT "taskId" FROM "meeting_actions" WHERE "id" = ${actionId}::uuid FOR UPDATE
      `;
      const linkedTask = locked?.taskId ? await tx.task.findUnique({ where: { id: locked.taskId } }) : null;
      if (linkedTask) {
        return { action: { ...action, taskId: linkedTask.id }, task: linkedTask, alreadyConverted: true };
      }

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

  public static async convertAllActions(userId: string, meetingId: string, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
      include: { actions: true },
    });

    if (!meeting) {
      return null;
    }

    const pendingActions = meeting.actions.filter((a) => !a.taskId && !a.isCompleted);
    const createdTasks: any[] = [];

    for (const action of pendingActions) {
      const converted = await this.convertActionToTask(userId, meetingId, action.id, orgId);
      if (converted && !converted.alreadyConverted) {
        createdTasks.push(converted.task);
      }
    }

    const updatedMeeting = await this.getMeetingById(userId, meetingId, orgId);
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
    customNote?: string,
    orgId?: string
  ) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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
      select: { displayName: true, timezone: true },
    });
    const organizer = user?.displayName || 'Meeting Organizer';

    const actionsHtml =
      meeting.actions.length > 0
        ? `<ul>${meeting.actions
            .map(
              (a) =>
                `<li>${a.isCompleted ? '<s>' : ''}${escapeHtml(a.title)}${a.isCompleted ? '</s>' : ''}${
                  a.ownerName ? ` <em>(${escapeHtml(a.ownerName)})</em>` : ''
                }</li>`
            )
            .join('')}</ul>`
        : '<p style="color:#64748b;">No action items recorded.</p>';

    const decisionsHtml =
      meeting.decisions.length > 0
        ? `<ul>${meeting.decisions
            .map((d) => `<li><strong>${escapeHtml(d.title)}</strong>${d.description ? `: ${escapeHtml(d.description)}` : ''}</li>`)
            .join('')}</ul>`
        : '<p style="color:#64748b;">No formal decisions logged.</p>';

    const htmlBody = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #0f172a;">
        <h2 style="margin-bottom: 4px;">Meeting Recap: ${escapeHtml(meeting.title)}</h2>
        <p style="font-size: 13px; color: #64748b; margin-top: 0;">Organized by ${escapeHtml(organizer)} • ${meeting.startedAt.toLocaleString('en-US', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: user?.timezone || 'UTC',
        })}</p>
        ${customNote ? `<p style="background:#eef2ff;padding:10px 14px;border-radius:6px;font-size:14px;">${escapeHtml(customNote)}</p>` : ''}
        ${meeting.description ? `<p style="font-size:14px;color:#334155;">${escapeHtml(meeting.description)}</p>` : ''}
        <h3 style="font-size:15px;margin-top:18px;">Decisions</h3>
        ${decisionsHtml}
        <h3 style="font-size:15px;margin-top:18px;">Action Items</h3>
        ${actionsHtml}
        ${
          meeting.notesMarkdown
            ? `<h3 style="font-size:15px;margin-top:18px;">Notes</h3><pre style="white-space:pre-wrap;font-family:inherit;background:#f8fafc;padding:12px;border-radius:6px;font-size:13px;">${escapeHtml(meeting.notesMarkdown)}</pre>`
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

  public static async addDecision(userId: string, meetingId: string, data: CreateDecisionInput, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
    });

    if (!meeting) {
      return null;
    }

    const decision = await prisma.decision.create({
      data: {
        userId,
        orgId: meeting.orgId,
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
    data: UpdateDecisionInput,
    orgId?: string
  ) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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

  public static async deleteDecision(userId: string, meetingId: string, decisionId: string, orgId?: string) {
    const meeting = await prisma.meeting.findFirst({
      where: { id: meetingId, userId, ...orgFilter(orgId) },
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

    await VectorMemoryService.removeEntities('DECISION', [decisionId]);
    await prisma.decision.delete({
      where: { id: decisionId },
    });

    return true;
  }

  // ----------------------------------------------------
  // Global Decisions Log Across All Meetings
  // ----------------------------------------------------

  public static async findDecisions(userId: string, filters: DecisionFilters, orgId?: string) {
    const where: Prisma.DecisionWhereInput = {
      ...orgFilter(orgId),
      OR: [{ userId }, { meeting: { userId } }],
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
  public static async ingestTranscript(userId: string, orgId: string, input: IngestMeetingInput) {
    const startedAt = input.startedAt || new Date();
    const status = input.isLive ? 'SCHEDULED' : 'COMPLETED';
    const sourceSystem = input.sourceSystem || 'BROWSER_EXT';

    // The AI call can take a while, so it runs before the transaction
    let extracted: Awaited<ReturnType<typeof AiDecompositionService.decompose>> | null = null;
    if (input.autoDecompose && input.transcript.trim().length > 15) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true },
      });
      extracted = await AiDecompositionService.decompose(
        input.transcript,
        user?.timezone || 'Asia/Karachi',
        orgId
      );
    }

    // ai_generated_code: the extension retries captures, so everything is saved together and matched to the same meeting
    const saved = await prisma.$transaction(
      async (tx) => {
        const captureKey = `meeting-ingest:${orgId}:${userId}:${input.externalMeetingId || input.meetingUrl || input.title}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${captureKey}, 0))`;

        const matchWhere = this.captureMatch(input, startedAt);
        const existing = matchWhere
          ? await tx.meeting.findFirst({
              where: { userId, ...orgFilter(orgId), ...matchWhere },
              include: { actions: true, decisions: true, followUps: true },
            })
          : null;

        const summary = extracted?.summary?.slice(0, 1900);
        const endedAt = input.endedAt ?? (input.isLive ? null : new Date());
        const meeting = existing
          ? await tx.meeting.update({
              where: { id: existing.id },
              data: {
                title: input.title || existing.title,
                description: summary || undefined,
                status,
                endedAt,
                notesMarkdown: input.transcript,
                participants: input.participants ?? undefined,
                sourceSystem: input.sourceSystem || existing.sourceSystem,
                externalMeetingId: input.externalMeetingId || existing.externalMeetingId,
              },
            })
          : await tx.meeting.create({
              data: {
                userId,
                orgId,
                title: input.title,
                description: summary || `Captured automatically via ${sourceSystem}`,
                status,
                startedAt,
                endedAt,
                meetingUrl: input.meetingUrl || null,
                participants: input.participants ?? undefined,
                notesMarkdown: input.transcript,
                sourceSystem,
                externalMeetingId: input.externalMeetingId || null,
              },
            });

        const actionTitles = new Set((existing?.actions || []).map((a) => titleKey(a.title)));
        const actionIds: string[] = [];
        for (const t of extracted?.tasks || []) {
          const title = (t.title || '').trim().slice(0, 250);
          if (!title || actionTitles.has(titleKey(title))) continue;
          actionTitles.add(titleKey(title));
          const action = await tx.meetingAction.create({
            data: {
              meetingId: meeting.id,
              title,
              ownerName: t.assigneeName || null,
              dueAt: toDate(t.dueAt),
            },
          });
          actionIds.push(action.id);
        }

        const decisionTitles = new Set((existing?.decisions || []).map((d) => titleKey(d.title)));
        let decisionsCount = 0;
        for (const d of extracted?.decisions || []) {
          const title = (d.title || '').trim().slice(0, 250);
          if (!title || decisionTitles.has(titleKey(title))) continue;
          decisionTitles.add(titleKey(title));
          await tx.decision.create({
            data: {
              userId,
              orgId,
              meetingId: meeting.id,
              title,
              description: d.description || null,
              decidedAt: toDate(d.decidedAt) ?? new Date(),
            },
          });
          decisionsCount++;
        }

        const followUpKeys = new Set(
          (existing?.followUps || []).map((f) => `${titleKey(f.contactName)}|${titleKey(f.subject)}`)
        );
        let followUpsCount = 0;
        for (const f of extracted?.followUps || []) {
          const contactName = (f.contactName || '').trim().slice(0, 120);
          const subject = (f.subject || '').trim().slice(0, 240);
          const key = `${titleKey(contactName)}|${titleKey(subject)}`;
          if (!contactName || !subject || followUpKeys.has(key)) continue;
          followUpKeys.add(key);
          await tx.followUp.create({
            data: {
              userId,
              orgId,
              meetingId: meeting.id,
              contactName,
              subject,
              context: f.context || `Captured from meeting: ${meeting.title}`,
              expectedOutcome: f.expectedOutcome || null,
              nextFollowUpAt: toDate(f.nextFollowUpAt) ?? new Date(Date.now() + 86400000),
            },
          });
          followUpsCount++;
        }

        return { meeting, actionsCount: actionIds.length, decisionsCount, followUpsCount };
      },
      { timeout: 20_000 }
    );

    await VectorMemoryService.indexDocument(orgId, {
      entityType: 'MEETING',
      entityId: saved.meeting.id,
      title: saved.meeting.title,
      content: input.transcript,
      metadata: { sourceSystem: input.sourceSystem, startedAt },
      visibility: 'PERSONAL',
      ownerUserId: userId,
    }).catch((err) => console.error('Failed to index captured meeting:', err));

    const fullMeeting = await this.getMeetingById(userId, saved.meeting.id, orgId);
    return {
      meeting: fullMeeting,
      extracted: {
        actionsCount: saved.actionsCount,
        decisionsCount: saved.decisionsCount,
        followUpsCount: saved.followUpsCount,
        provider: extracted ? extracted.provider || 'LOCAL_HEURISTIC' : 'NONE',
      },
    };
  }

  // Same external id, or the same meeting link within 12 hours. A fixed distance works in every time zone.
  private static captureMatch(input: IngestMeetingInput, startedAt: Date): Prisma.MeetingWhereInput | null {
    if (input.externalMeetingId) return { externalMeetingId: input.externalMeetingId };
    if (!input.meetingUrl) return null;
    const halfDay = 12 * 60 * 60 * 1000;
    return {
      meetingUrl: input.meetingUrl,
      startedAt: { gte: new Date(startedAt.getTime() - halfDay), lte: new Date(startedAt.getTime() + halfDay) },
    };
  }
}
