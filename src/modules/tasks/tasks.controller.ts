import { Request, Response } from 'express';
import {
  createTaskSchema,
  updateTaskSchema,
  updateTaskStatusSchema,
  bulkUpdateTaskStatusSchema,
  taskQuerySchema,
  createSubtaskSchema,
  updateSubtaskSchema,
} from './tasks.types';
import { TasksService } from './tasks.service';
import { sendSuccess, sendError } from '../../common/response';
import { extractRequestOrgId, resolveVerifiedOrgId } from '../../common/utils/org-scope';

export class TasksController {
  public static async create(req: Request, res: Response) {
    const userId = req.user!.userId;
    const parseResult = createTaskSchema.safeParse(req.body);

    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid task payload.', 400, parseResult.error.errors);
    }

    let orgId: string | undefined;
    try {
      orgId = await resolveVerifiedOrgId(userId, req, parseResult.data.orgId);
    } catch (err: any) {
      return sendError(res, 'FORBIDDEN', err.message, 403);
    }

    const task = await TasksService.create(userId, parseResult.data, orgId);
    return sendSuccess(res, { task }, undefined, 201);
  }

  public static async list(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const parseResult = taskQuerySchema.safeParse(req.query);

    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid query parameters.', 400, parseResult.error.errors);
    }

    const { tasks, total } = await TasksService.list(userId, parseResult.data, orgId);
    return sendSuccess(res, { tasks, total });
  }

  public static async getById(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const task = await TasksService.getById(userId, id, orgId);
    if (!task) {
      return sendError(res, 'NOT_FOUND', 'Task not found.', 404);
    }

    return sendSuccess(res, { task });
  }

  public static async update(req: Request, res: Response) {
    const userId = req.user!.userId;
    const activeOrgId = extractRequestOrgId(req);
    const { id } = req.params;

    const parseResult = updateTaskSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid update payload.', 400, parseResult.error.errors);
    }

    let targetOrgId: string | undefined;
    if (parseResult.data.orgId) {
      try {
        targetOrgId = await resolveVerifiedOrgId(userId, req, parseResult.data.orgId);
      } catch (err: any) {
        return sendError(res, 'FORBIDDEN', err.message, 403);
      }
    }

    const updated = await TasksService.update(userId, id, parseResult.data, activeOrgId, targetOrgId);
    if (!updated) {
      return sendError(res, 'NOT_FOUND', 'Task not found.', 404);
    }

    return sendSuccess(res, { task: updated });
  }

  public static async bulkUpdateStatus(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const parseResult = bulkUpdateTaskStatusSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid bulk status payload.', 400, parseResult.error.errors);
    }

    const result = await TasksService.bulkUpdateStatus(userId, parseResult.data.taskIds, parseResult.data.status, orgId);
    return sendSuccess(res, result);
  }

  public static async syncToExternal(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const result = await TasksService.syncToExternal(userId, id, orgId);
    if (!result.found) {
      return sendError(res, 'NOT_FOUND', 'Task not found.', 404);
    }
    if (!result.synced) {
      return sendError(res, 'SYNC_FAILED', result.message, 400);
    }

    return sendSuccess(res, { task: result.task, message: result.message });
  }

  public static async updateStatus(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const parseResult = updateTaskStatusSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid status payload.', 400, parseResult.error.errors);
    }

    const updated = await TasksService.updateStatus(userId, id, parseResult.data.status, orgId);
    if (!updated) {
      return sendError(res, 'NOT_FOUND', 'Task not found.', 404);
    }

    return sendSuccess(res, { task: updated });
  }

  public static async delete(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const deleted = await TasksService.delete(userId, id, orgId);
    if (!deleted) {
      return sendError(res, 'NOT_FOUND', 'Task not found.', 404);
    }

    return sendSuccess(res, { message: 'Task deleted successfully.' });
  }

  public static async restore(req: Request, res: Response) {
    const task = await TasksService.restore(req.user!.userId, req.params.id, extractRequestOrgId(req));
    if (!task) {
      return sendError(res, 'NOT_FOUND', 'This task can no longer be restored.', 404);
    }
    return sendSuccess(res, { task });
  }

  // Subtasks
  public static async addSubtask(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id: taskId } = req.params;

    const parseResult = createSubtaskSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid subtask payload.', 400, parseResult.error.errors);
    }

    const subtask = await TasksService.addSubtask(userId, taskId, parseResult.data.title, orgId);
    if (!subtask) {
      return sendError(res, 'NOT_FOUND', 'Parent task not found.', 404);
    }

    return sendSuccess(res, { subtask }, undefined, 201);
  }

  public static async updateSubtask(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id: taskId, subtaskId } = req.params;

    const parseResult = updateSubtaskSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid subtask update.', 400, parseResult.error.errors);
    }

    const subtask = await TasksService.updateSubtask(userId, taskId, subtaskId, parseResult.data, orgId);
    if (!subtask) {
      return sendError(res, 'NOT_FOUND', 'Subtask or task not found.', 404);
    }

    return sendSuccess(res, { subtask });
  }

  public static async deleteSubtask(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id: taskId, subtaskId } = req.params;

    const deleted = await TasksService.deleteSubtask(userId, taskId, subtaskId, orgId);
    if (!deleted) {
      return sendError(res, 'NOT_FOUND', 'Subtask or task not found.', 404);
    }

    return sendSuccess(res, { message: 'Subtask deleted successfully.' });
  }
}
