import { prisma } from '../../common/prisma';
import { AttachmentsService } from '../attachments/attachments.service';
import { CreateTaskInput, UpdateTaskInput, TaskQueryInput } from './tasks.types';
import { Task, TaskStatus, Prisma } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JiraLinearSyncService } from '../integrations/jira-linear-sync.service';
import { orgFilter } from '../../common/utils/org-scope';

const DEFAULT_LIST_LIMIT = 500;
const RESTORE_DAYS = 30;

// ai_generated_code: the owner manages a task; its assignee can view it and update its status and subtasks
function accessibleBy(userId: string): Prisma.TaskWhereInput {
  return { OR: [{ userId }, { assigneeUserId: userId }] };
}

// Only an active member of the task's organization gets access; other addresses stay plain contact details
export async function resolveAssigneeUserId(
  orgId: string | null | undefined,
  email: string | null | undefined,
  ownerId: string
): Promise<string | null> {
  if (!orgId || !email?.trim()) return null;
  const member = await prisma.orgMembership.findFirst({
    where: {
      orgId,
      isActive: true,
      userId: { not: ownerId },
      user: { isActive: true, email: { equals: email.trim(), mode: 'insensitive' } },
    },
    select: { userId: true },
  });
  return member?.userId ?? null;
}

async function dispatchTaskAssignmentNotice(
  assignerUserId: string,
  task: {
    orgId?: string | null;
    assigneeUserId?: string | null;
    title: string;
    description?: string | null;
    priority: string;
    dueAt?: Date | null;
    assigneeName?: string | null;
    assigneeEmail?: string | null;
  }
) {
  if (!task.assigneeEmail) return;
  try {
    const assigner = await prisma.user.findUnique({
      where: { id: assignerUserId },
      select: { displayName: true, email: true },
    });

    if (assigner?.email.toLowerCase() === task.assigneeEmail.toLowerCase().trim()) {
      return;
    }

    await EmailService.sendTaskAssignedEmail({
      toEmail: task.assigneeEmail,
      assigneeName: task.assigneeName,
      assignerName: assigner?.displayName || 'Team Lead',
      taskTitle: task.title,
      taskDescription: task.description,
      priority: task.priority,
      dueAt: task.dueAt,
      userId: assignerUserId,
      orgId: task.orgId,
    });

    if (task.assigneeUserId) {
      await NotificationsService.sendToUser(task.assigneeUserId, {
        title: `Task Assigned: ${task.title}`,
        body: `${assigner?.displayName || 'Team Lead'} assigned "${task.title}" (${task.priority}) to you.`,
        type: 'TASK_ASSIGNED',
        actionUrl: '/tasks?view=assigned',
      });
    }
  } catch (err) {
    console.error('Task assignment notification failed:', err);
  }
}

export class TasksService {
  public static async create(userId: string, data: CreateTaskInput, orgId?: string) {
    const created = await prisma.task.create({
      data: {
        userId,
        orgId: orgId ?? null,
        title: data.title,
        description: data.description,
        priority: data.priority,
        type: data.type,
        status: data.status,
        dueAt: data.dueAt ? new Date(data.dueAt) : null,
        assigneeName: data.assigneeName,
        assigneeEmail: data.assigneeEmail,
        assigneeUserId: await resolveAssigneeUserId(orgId, data.assigneeEmail, userId),
        sourceUrl: data.sourceUrl,
        sourceSystem: data.sourceSystem,
      },
      include: {
        subtasks: true,
      },
    });

    if (created.assigneeEmail) {
      dispatchTaskAssignmentNotice(userId, created).catch(() => {});
    }

    return created;
  }

  public static async list(userId: string, query: TaskQueryInput, orgId?: string) {
    const where: Prisma.TaskWhereInput = {
      ...(query.view === 'assigned' ? { assigneeUserId: userId } : { userId }),
      ...orgFilter(orgId),
      archivedAt: null,
    };

    if (query.status) {
      where.status = query.status;
    }

    if (query.priority) {
      where.priority = query.priority;
    }

    if (query.type) {
      where.type = query.type;
    }

    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
        { assigneeName: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    if (query.dueFrom || query.dueTo) {
      where.dueAt = {};
      if (query.dueFrom) {
        where.dueAt.gte = new Date(query.dueFrom);
      }
      if (query.dueTo) {
        where.dueAt.lte = new Date(query.dueTo);
      }
    }

    const [tasks, total] = await Promise.all([
      prisma.task.findMany({
        where,
        include: {
          subtasks: {
            orderBy: { sortOrder: 'asc' },
          },
          user: { select: { displayName: true } },
        },
        orderBy: [
          { sortOrder: 'asc' },
          { dueAt: 'asc' },
          { createdAt: 'desc' },
          { id: 'asc' },
        ],
        skip: query.offset ?? 0,
        take: query.limit ?? DEFAULT_LIST_LIMIT,
      }),
      prisma.task.count({ where }),
    ]);
    return { tasks, total };
  }

  public static async getById(userId: string, id: string, orgId?: string) {
    const task = await prisma.task.findFirst({
      where: { id, ...accessibleBy(userId), ...orgFilter(orgId) },
      include: {
        subtasks: {
          orderBy: { sortOrder: 'asc' },
        },
        followUps: true,
        tags: {
          include: { tag: true },
        },
        user: { select: { displayName: true } },
      },
    });
    // Follow-ups are the owner's private records
    return task && task.userId !== userId ? { ...task, followUps: [] } : task;
  }

  public static async update(userId: string, id: string, data: UpdateTaskInput, orgId?: string, targetOrgId?: string) {
    const existing = await prisma.task.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const nextOrgId = targetOrgId !== undefined ? targetOrgId : existing.orgId;
    const nextEmail = data.assigneeEmail !== undefined ? data.assigneeEmail : existing.assigneeEmail;
    const updated = await prisma.task.update({
      where: { id },
      data: {
        assigneeUserId: await resolveAssigneeUserId(nextOrgId, nextEmail, userId),
        orgId: targetOrgId !== undefined ? targetOrgId : existing.orgId,
        integrationId: targetOrgId !== undefined && targetOrgId !== existing.orgId ? null : existing.integrationId,
        title: data.title ?? existing.title,
        description: data.description !== undefined ? data.description : existing.description,
        priority: data.priority ?? existing.priority,
        type: data.type ?? existing.type,
        status: data.status ?? existing.status,
        dueAt: data.dueAt !== undefined ? (data.dueAt ? new Date(data.dueAt) : null) : existing.dueAt,
        assigneeName: data.assigneeName !== undefined ? data.assigneeName : existing.assigneeName,
        assigneeEmail: data.assigneeEmail !== undefined ? data.assigneeEmail : existing.assigneeEmail,
        sourceUrl: data.sourceUrl !== undefined ? data.sourceUrl : existing.sourceUrl,
        sourceSystem: data.sourceSystem !== undefined ? data.sourceSystem : existing.sourceSystem,
        completedAt:
          data.status === 'COMPLETED' && existing.status !== 'COMPLETED'
            ? new Date()
            : data.status && data.status !== 'COMPLETED'
            ? null
            : existing.completedAt,
      },
      include: {
        subtasks: true,
      },
    });

    if (
      data.assigneeEmail &&
      data.assigneeEmail.toLowerCase().trim() !== (existing.assigneeEmail || '').toLowerCase().trim()
    ) {
      dispatchTaskAssignmentNotice(userId, updated).catch(() => {});
    }

    if (
      updated.status !== existing.status &&
      updated.externalKey &&
      (updated.sourceSystem === 'JIRA' || updated.sourceSystem === 'LINEAR')
    ) {
      JiraLinearSyncService.syncTaskToExternal(id).catch(() => {});
    }

    return updated;
  }

  public static async updateStatus(userId: string, id: string, status: TaskStatus, orgId?: string) {
    const existing = await prisma.task.findFirst({
      where: { id, ...(status === 'ARCHIVED' ? { userId } : accessibleBy(userId)), ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const updated = await prisma.task.update({
      where: { id },
      data: {
        status,
        completedAt: status === 'COMPLETED' ? existing.completedAt || new Date() : null,
      },
      include: {
        subtasks: { orderBy: { sortOrder: 'asc' } },
        user: { select: { displayName: true } },
      },
    });

    if (
      updated.status !== existing.status &&
      updated.externalKey &&
      (updated.sourceSystem === 'JIRA' || updated.sourceSystem === 'LINEAR')
    ) {
      JiraLinearSyncService.syncTaskToExternal(id).catch(() => {});
    }

    return updated;
  }

  public static async bulkUpdateStatus(userId: string, taskIds: string[], status: TaskStatus, orgId?: string) {
    const matchingTasks = await prisma.task.findMany({
      where: {
        id: { in: taskIds },
        ...(status === 'ARCHIVED' ? { userId } : accessibleBy(userId)),
        ...orgFilter(orgId),
      },
      select: { id: true, status: true, externalKey: true, sourceSystem: true },
    });

    if (matchingTasks.length === 0) {
      return { updatedCount: 0, tasks: [] };
    }

    const ids = matchingTasks.map((t) => t.id);
    await prisma.task.updateMany({
      where: {
        id: { in: ids },
        ...orgFilter(orgId),
      },
      data: {
        status,
        completedAt: status === 'COMPLETED' ? new Date() : null,
      },
    });

    for (const task of matchingTasks) {
      if (
        task.status !== status &&
        task.externalKey &&
        (task.sourceSystem === 'JIRA' || task.sourceSystem === 'LINEAR')
      ) {
        JiraLinearSyncService.syncTaskToExternal(task.id).catch(() => {});
      }
    }

    const updatedTasks = await prisma.task.findMany({
      where: { id: { in: ids }, ...orgFilter(orgId) },
      include: { subtasks: { orderBy: { sortOrder: 'asc' } }, user: { select: { displayName: true } } },
    });

    return { updatedCount: updatedTasks.length, tasks: updatedTasks };
  }

  public static async syncToExternal(userId: string, id: string, orgId?: string) {
    const existing = await prisma.task.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return { found: false, synced: false, message: 'Task not found' };
    }

    if (!existing.externalKey || (existing.sourceSystem !== 'JIRA' && existing.sourceSystem !== 'LINEAR')) {
      return { found: true, synced: false, message: 'Task is not linked to an external Jira or Linear issue' };
    }

    const result = await JiraLinearSyncService.syncTaskToExternal(id);
    const updatedTask = await prisma.task.findUnique({
      where: { id },
      include: { subtasks: true },
    });

    return {
      found: true,
      synced: result.synced,
      message: result.message,
      task: updatedTask,
    };
  }

  public static async delete(userId: string, id: string, orgId?: string) {
    const existing = await prisma.task.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return false;
    }

    await prisma.task.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    return true;
  }

  public static async restore(userId: string, id: string, orgId?: string) {
    const deleted = await prisma.task.findFirst({
      where: {
        id,
        userId,
        ...orgFilter(orgId),
        deletedAt: { gte: new Date(Date.now() - RESTORE_DAYS * 24 * 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (!deleted) return null;
    return prisma.task.update({
      where: { id },
      data: { deletedAt: null },
      include: { subtasks: { orderBy: { sortOrder: 'asc' } } },
    });
  }

  // Reminds the assignee of a delegated task: in the app for a member, otherwise by email
  public static async nudgeAssignee(task: Task): Promise<boolean> {
    const title = 'Reminder about a task assigned to you';
    const body = `"${task.title}" is still open${task.dueAt ? ` and was due ${task.dueAt.toISOString().slice(0, 10)}` : ''}.`;
    if (task.assigneeUserId) {
      await NotificationsService.sendToUser(task.assigneeUserId, {
        title,
        body,
        type: 'TASK_ASSIGNED',
        actionUrl: '/tasks?view=assigned',
      });
      return true;
    }
    if (!task.assigneeEmail) return false;
    const result = await EmailService.sendNotificationEmail({
      toEmail: task.assigneeEmail,
      title,
      body,
      type: 'TASK_ASSIGNED',
      actionUrl: '/tasks',
      userId: task.userId,
    });
    return result.sent;
  }

  // Called by the cleanup job
  public static async purgeDeleted(): Promise<number> {
    const holds = await prisma.retentionPolicy.findMany({
      where: { entityType: 'TASKS', legalHold: true },
      select: { orgId: true },
    });
    const where = {
      deletedAt: { lt: new Date(Date.now() - RESTORE_DAYS * 24 * 60 * 60 * 1000) },
      OR: [{ orgId: null }, { orgId: { notIn: holds.map((h) => h.orgId) } }],
    };
    const result = await AttachmentsService.withFileCleanup({ task: where }, () => prisma.task.deleteMany({ where }));
    return result.count;
  }

  // Subtask Management
  public static async addSubtask(userId: string, taskId: string, title: string, orgId?: string) {
    const task = await prisma.task.findFirst({
      where: { id: taskId, ...accessibleBy(userId), ...orgFilter(orgId) },
    });

    if (!task) {
      return null;
    }

    const count = await prisma.subtask.count({ where: { taskId } });

    return prisma.subtask.create({
      data: {
        taskId,
        title,
        sortOrder: count,
      },
    });
  }

  public static async updateSubtask(
    userId: string,
    taskId: string,
    subtaskId: string,
    data: { title?: string; isCompleted?: boolean },
    orgId?: string
  ) {
    const task = await prisma.task.findFirst({
      where: { id: taskId, ...accessibleBy(userId), ...orgFilter(orgId) },
    });

    if (!task) {
      return null;
    }

    const subtask = await prisma.subtask.findFirst({
      where: { id: subtaskId, taskId },
    });
    if (!subtask) {
      return null;
    }

    return prisma.subtask.update({
      where: { id: subtaskId },
      data,
    });
  }

  public static async deleteSubtask(userId: string, taskId: string, subtaskId: string, orgId?: string) {
    const task = await prisma.task.findFirst({
      where: { id: taskId, ...accessibleBy(userId), ...orgFilter(orgId) },
    });

    if (!task) {
      return false;
    }

    const subtask = await prisma.subtask.findFirst({
      where: { id: subtaskId, taskId },
    });
    if (!subtask) {
      return false;
    }

    await prisma.subtask.delete({
      where: { id: subtaskId },
    });

    return true;
  }
}
