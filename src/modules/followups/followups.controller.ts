import { Request, Response } from 'express';
import {
  createFollowUpSchema,
  updateFollowUpSchema,
  snoozeFollowUpSchema,
  completeFollowUpSchema,
  followUpQuerySchema,
  nudgeEmailSchema,
} from './followups.types';
import { FollowUpsService } from './followups.service';
import { sendSuccess, sendError } from '../../common/response';
import { extractRequestOrgId, resolveVerifiedOrgId } from '../../common/utils/org-scope';

export class FollowUpsController {
  public static async create(req: Request, res: Response) {
    const userId = req.user!.userId;
    const parseResult = createFollowUpSchema.safeParse(req.body);

    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid follow-up payload.', 400, parseResult.error.errors);
    }

    let orgId: string | undefined;
    try {
      orgId = await resolveVerifiedOrgId(userId, req, parseResult.data.orgId);
    } catch (err: any) {
      return sendError(res, 'FORBIDDEN', err.message, 403);
    }

    const followUp = await FollowUpsService.create(userId, parseResult.data, orgId);
    return sendSuccess(res, { followUp }, undefined, 201);
  }

  public static async list(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const parseResult = followUpQuerySchema.safeParse(req.query);

    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid query parameters.', 400, parseResult.error.errors);
    }

    const followUps = await FollowUpsService.list(userId, parseResult.data, orgId);
    return sendSuccess(res, { followUps });
  }

  public static async getById(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const followUp = await FollowUpsService.getById(userId, id, orgId);
    if (!followUp) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }

    return sendSuccess(res, { followUp });
  }

  public static async update(req: Request, res: Response) {
    const userId = req.user!.userId;
    const activeOrgId = extractRequestOrgId(req);
    const { id } = req.params;

    const parseResult = updateFollowUpSchema.safeParse(req.body);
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

    const updated = await FollowUpsService.update(userId, id, parseResult.data, activeOrgId, targetOrgId);
    if (!updated) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }

    return sendSuccess(res, { followUp: updated });
  }

  public static async snooze(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const parseResult = snoozeFollowUpSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid snooze parameters.', 400, parseResult.error.errors);
    }

    const days = parseResult.data.days || 1;
    const customDate = parseResult.data.newDate;

    const snoozed = await FollowUpsService.snooze(userId, id, days, customDate, orgId);
    if (!snoozed) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }

    return sendSuccess(res, { followUp: snoozed, message: `Follow-up rescheduled.` });
  }

  public static async complete(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const parseResult = completeFollowUpSchema.safeParse(req.body);
    const notes = parseResult.success ? parseResult.data.resolutionNotes : undefined;

    const completed = await FollowUpsService.complete(userId, id, notes, orgId);
    if (!completed) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }

    return sendSuccess(res, { followUp: completed, message: 'Follow-up marked completed.' });
  }

  public static async delete(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const deleted = await FollowUpsService.delete(userId, id, orgId);
    if (!deleted) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }

    return sendSuccess(res, { message: 'Follow-up deleted successfully.' });
  }

  public static async convertToTask(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;

    const result = await FollowUpsService.convertToTask(userId, id, orgId);
    if (!result) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }

    return sendSuccess(res, result);
  }

  public static async nudgeEmail(req: Request, res: Response) {
    const userId = req.user!.userId;
    const orgId = extractRequestOrgId(req);
    const { id } = req.params;
    const parseResult = nudgeEmailSchema.safeParse(req.body || {});
    if (!parseResult.success) {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid email nudge payload.', 400, parseResult.error.errors);
    }

    const result = await FollowUpsService.sendNudgeEmail(userId, id, parseResult.data, orgId);
    if (!result.found) {
      return sendError(res, 'NOT_FOUND', 'Follow-up not found.', 404);
    }
    if (!result.sent) {
      return sendError(res, 'EMAIL_NUDGE_FAILED', result.message, 400);
    }

    return sendSuccess(res, {
      followUp: result.followUp,
      recipientEmail: result.recipientEmail,
      message: result.message,
    });
  }
}
