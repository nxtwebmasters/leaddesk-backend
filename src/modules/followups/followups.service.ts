import { prisma } from '../../common/prisma';
import { getTimezoneDayBounds } from '../../common/timezone';
import { EmailService } from '../email/email.service';
import { CreateFollowUpInput, UpdateFollowUpInput, FollowUpQueryInput } from './followups.types';
import { Prisma, Priority, TaskStatus, TaskType } from '@prisma/client';
import { orgFilter } from '../../common/utils/org-scope';

export class FollowUpsService {
  public static async create(userId: string, data: CreateFollowUpInput, orgId?: string) {
    return prisma.followUp.create({
      data: {
        userId,
        orgId: orgId ?? null,
        contactName: data.contactName,
        organization: data.organization,
        subject: data.subject,
        context: data.context,
        expectedOutcome: data.expectedOutcome,
        nextFollowUpAt: new Date(data.nextFollowUpAt),
        taskId: data.taskId,
        meetingId: data.meetingId,
        status: 'OPEN',
      },
      include: {
        task: {
          select: { id: true, title: true },
        },
      },
    });
  }

  public static async list(userId: string, query: FollowUpQueryInput, orgId?: string) {
    const where: Prisma.FollowUpWhereInput = {
      userId,
      ...orgFilter(orgId),
    };

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    const { startOfDay: startOfToday, endOfDay: endOfToday } = getTimezoneDayBounds(user?.timezone || 'UTC');

    if (query.overdue) {
      where.status = 'OPEN';
      where.nextFollowUpAt = { lt: startOfToday };
    } else if (query.dueToday) {
      where.status = 'OPEN';
      where.nextFollowUpAt = {
        gte: startOfToday,
        lte: endOfToday,
      };
    } else if (query.status) {
      where.status = query.status;
    }

    if (query.search) {
      where.OR = [
        { contactName: { contains: query.search, mode: 'insensitive' } },
        { subject: { contains: query.search, mode: 'insensitive' } },
        { organization: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    return prisma.followUp.findMany({
      where,
      include: {
        task: {
          select: { id: true, title: true },
        },
      },
      orderBy: [
        { status: 'asc' },
        { nextFollowUpAt: 'asc' },
      ],
    });
  }

  public static async getById(userId: string, id: string, orgId?: string) {
    return prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
      include: {
        task: true,
        meeting: true,
      },
    });
  }

  public static async update(userId: string, id: string, data: UpdateFollowUpInput, orgId?: string, targetOrgId?: string) {
    const existing = await prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    return prisma.followUp.update({
      where: { id },
      data: {
        orgId: targetOrgId !== undefined ? targetOrgId : existing.orgId,
        contactName: data.contactName ?? existing.contactName,
        organization: data.organization !== undefined ? data.organization : existing.organization,
        subject: data.subject ?? existing.subject,
        context: data.context !== undefined ? data.context : existing.context,
        expectedOutcome: data.expectedOutcome !== undefined ? data.expectedOutcome : existing.expectedOutcome,
        nextFollowUpAt: data.nextFollowUpAt ? new Date(data.nextFollowUpAt) : existing.nextFollowUpAt,
        status: data.status ?? existing.status,
        taskId: data.taskId !== undefined ? data.taskId : existing.taskId,
        meetingId: data.meetingId !== undefined ? data.meetingId : existing.meetingId,
        completedAt: data.status === 'COMPLETED' ? new Date() : existing.completedAt,
      },
    });
  }

  public static async snooze(userId: string, id: string, days = 1, customDate?: string, orgId?: string) {
    const existing = await prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    let newNextDate: Date;
    if (customDate) {
      newNextDate = new Date(customDate);
    } else {
      newNextDate = new Date();
      newNextDate.setDate(newNextDate.getDate() + days);
    }

    return prisma.followUp.update({
      where: { id },
      data: {
        nextFollowUpAt: newNextDate,
        status: 'OPEN',
      },
    });
  }

  public static async complete(userId: string, id: string, resolutionNotes?: string, orgId?: string) {
    const existing = await prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const updatedContext = resolutionNotes
      ? `${existing.context || ''}\n\n[Resolution Note ${new Date().toLocaleDateString()}]: ${resolutionNotes}`
      : existing.context;

    return prisma.followUp.update({
      where: { id },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        context: updatedContext,
      },
    });
  }

  public static async delete(userId: string, id: string, orgId?: string) {
    const existing = await prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return false;
    }

    await prisma.followUp.delete({
      where: { id },
    });

    return true;
  }

  public static async convertToTask(userId: string, id: string, orgId?: string) {
    const followUp = await prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
      include: { contact: true, task: true },
    });

    if (!followUp) {
      return null;
    }

    if (followUp.task) {
      return { followUp, task: followUp.task, alreadyConverted: true };
    }

    const result = await prisma.$transaction(async (tx) => {
      const task = await tx.task.create({
        data: {
          userId,
          orgId: followUp.orgId ?? orgId ?? null,
          title: `Follow up: ${followUp.subject}`,
          description: [
            followUp.context ? `Context: ${followUp.context}` : null,
            followUp.expectedOutcome ? `Expected outcome: ${followUp.expectedOutcome}` : null,
            `Converted from follow-up with ${followUp.contactName}.`,
          ]
            .filter(Boolean)
            .join('\n'),
          type: TaskType.DELEGATED,
          status: TaskStatus.WAITING,
          priority: Priority.MEDIUM,
          dueAt: followUp.nextFollowUpAt,
          assigneeName: followUp.contactName,
          assigneeEmail: followUp.contact?.email || null,
          contactId: followUp.contactId || null,
          sourceSystem: 'FOLLOW_UP',
        },
      });

      const updatedFollowUp = await tx.followUp.update({
        where: { id: followUp.id },
        data: { taskId: task.id },
        include: {
          task: { select: { id: true, title: true } },
        },
      });

      return { followUp: updatedFollowUp, task, alreadyConverted: false };
    });

    return result;
  }

  public static async sendNudgeEmail(
    userId: string,
    id: string,
    options: { toEmail?: string; customMessage?: string },
    scopedOrgId?: string
  ) {
    const followUp = await prisma.followUp.findFirst({
      where: { id, userId, ...orgFilter(scopedOrgId) },
      include: { contact: true },
    });

    if (!followUp) {
      return { found: false, sent: false, message: 'Follow-up not found.' };
    }

    const sender = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        displayName: true,
        email: true,
        orgMemberships: {
          where: { isActive: true },
          take: 1,
          select: { orgId: true },
        },
      },
    });
    const orgId = sender?.orgMemberships[0]?.orgId;

    let recipientEmail = options.toEmail?.trim() || followUp.contact?.email || null;
    if (!recipientEmail) {
      const contactMatch = await prisma.contact.findFirst({
        where: {
          userId,
          name: { equals: followUp.contactName, mode: 'insensitive' },
          email: { not: null },
        },
        select: { email: true },
      });
      recipientEmail = contactMatch?.email || null;
    }

    if (!recipientEmail && orgId) {
      const orgMember = await prisma.user.findFirst({
        where: {
          displayName: { equals: followUp.contactName, mode: 'insensitive' },
          orgMemberships: { some: { orgId, isActive: true } },
        },
        select: { email: true },
      });
      recipientEmail = orgMember?.email || null;
    }

    if (!recipientEmail) {
      return {
        found: true,
        sent: false,
        message: 'No email address found for this contact. Please provide a recipient email.',
      };
    }

    const senderName = sender?.displayName || 'Your Team Lead';
    const noteBody =
      options.customMessage?.trim() ||
      `Checking in regarding "${followUp.subject}".${
        followUp.expectedOutcome ? ` Looking for: ${followUp.expectedOutcome}` : ''
      }`;

    const htmlBody = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
        <h2 style="font-size: 18px; margin-bottom: 12px;">Follow-Up: ${followUp.subject}</h2>
        <p style="font-size: 14px; line-height: 1.6; color: #334155;">Hi ${followUp.contactName},</p>
        <p style="font-size: 14px; line-height: 1.6; color: #334155;">${noteBody.replace(/\n/g, '<br/>')}</p>
        ${
          followUp.context
            ? `<div style="margin-top: 14px; padding: 10px 14px; background: #f8fafc; border-left: 3px solid #6366f1; font-size: 13px; color: #475569;">${followUp.context}</div>`
            : ''
        }
        <p style="margin-top: 18px; font-size: 13px; color: #64748b;">Sent by ${senderName} via Nxt Work Suite</p>
      </div>
    `;

    const mailResult = await EmailService.sendEmail({
      orgId,
      userId,
      to: recipientEmail,
      subject: `Follow-up: ${followUp.subject}`,
      htmlBody,
      textBody: `Hi ${followUp.contactName},\n\n${noteBody}\n\n— ${senderName}`,
      templateType: 'NOTIFICATION',
    });

    if (!mailResult.sent) {
      return {
        found: true,
        sent: false,
        message: mailResult.error || 'Email delivery failed. Verify SMTP settings.',
      };
    }

    const stamp = new Date().toISOString().split('T')[0];
    const updated = await prisma.followUp.update({
      where: { id: followUp.id },
      data: {
        lastContactedAt: new Date(),
        context: `${followUp.context ? followUp.context + '\n\n' : ''}[Email Nudge ${stamp} -> ${recipientEmail}]: ${noteBody}`,
      },
      include: {
        task: { select: { id: true, title: true } },
      },
    });

    return {
      found: true,
      sent: true,
      recipientEmail,
      followUp: updated,
      message: `Nudge email sent to ${recipientEmail}`,
    };
  }
}
