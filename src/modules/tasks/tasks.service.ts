import { prisma } from '../../common/prisma';
import { CreateTaskInput, UpdateTaskInput, TaskQueryInput } from './tasks.types';
import { TaskStatus, Prisma } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JiraLinearSyncService } from '../integrations/jira-linear-sync.service';
import { orgFilter } from '../../common/utils/org-scope';

async function dispatchTaskAssignmentNotice(
  assignerUserId: string,
  task: {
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
    const [assigner, assigneeUser] = await Promise.all([
      prisma.user.findUnique({ where: { id: assignerUserId }, select: { displayName: true, email: true } }),
      prisma.user.findUnique({
        where: { email: task.assigneeEmail.toLowerCase().trim() },
        select: { id: true },
      }),
    ]);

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
    });

    if (assigneeUser && assigneeUser.id !== assignerUserId) {
      await NotificationsService.sendToUser(assigneeUser.id, {
        title: `Task Assigned: ${task.title}`,
        body: `${assigner?.displayName || 'Team Lead'} assigned "${task.title}" (${task.priority}) to you.`,
        type: 'TASK_ASSIGNED',
        actionUrl: '/tasks',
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
      userId,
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

    return prisma.task.findMany({
      where,
      include: {
        subtasks: {
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: [
        { sortOrder: 'asc' },
        { dueAt: 'asc' },
        { createdAt: 'desc' },
      ],
    });
  }

  public static async getById(userId: string, id: string, orgId?: string) {
    return prisma.task.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
      include: {
        subtasks: {
          orderBy: { sortOrder: 'asc' },
        },
        followUps: true,
        tags: {
          include: { tag: true },
        },
      },
    });
  }

  public static async update(userId: string, id: string, data: UpdateTaskInput, orgId?: string, targetOrgId?: string) {
    const existing = await prisma.task.findFirst({
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const updated = await prisma.task.update({
      where: { id },
      data: {
        orgId: targetOrgId !== undefined ? targetOrgId : existing.orgId,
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
      where: { id, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const updated = await prisma.task.update({
      where: { id },
      data: {
        status,
        completedAt: status === 'COMPLETED' ? new Date() : null,
      },
      include: {
        subtasks: true,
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
        userId,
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
        userId,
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
      where: { id: { in: ids }, userId, ...orgFilter(orgId) },
      include: { subtasks: true },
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

    await prisma.task.delete({
      where: { id },
    });

    return true;
  }

  // Subtask Management
  public static async addSubtask(userId: string, taskId: string, title: string, orgId?: string) {
    const task = await prisma.task.findFirst({
      where: { id: taskId, userId, ...orgFilter(orgId) },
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
      where: { id: taskId, userId, ...orgFilter(orgId) },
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
      where: { id: taskId, userId, ...orgFilter(orgId) },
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
