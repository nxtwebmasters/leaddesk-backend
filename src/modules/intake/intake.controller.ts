import fs from 'fs';
import { Request, Response } from 'express';
import { IntakeAttachmentsService } from './intake-attachments.service';
import { sendError, sendSuccess } from '../../common/response';
import { IntakeService } from './intake.service';
import { IntakeStatusSyncService } from './intake-status-sync.service';
import { IntakeTargetActionsService } from './intake-target-actions.service';
import {
  convertItemSchema,
  createProfileSchema,
  duplicateCheckSchema,
  linkAttachmentsSchema,
  linkCommentSchema,
  linkExistingSchema,
  linkSyncSchema,
  linkTransitionSchema,
  listItemsQuerySchema,
  syncSourceSchema,
  targetFieldsQuerySchema,
  targetOptionsQuerySchema,
  targetUsersQuerySchema,
  updateProfileSchema,
} from './intake.types';

// ai_generated_code: Read verified req.orgId populated by tenantContext instead of raw client header
function orgOf(req: Request): string {
  const orgId = req.orgId;
  if (!orgId) {
    const err: any = new Error('Active organization context is required.');
    err.status = 403;
    throw err;
  }
  return orgId;
}

function metaOf(req: Request) {
  return { userId: req.user?.userId, ipAddress: req.ip, userAgent: req.get('user-agent') || undefined };
}

function fail(res: Response, err: any, status = 400) {
  const codeStatus = err?.status || status;
  const code = codeStatus === 404 ? 'NOT_FOUND' : codeStatus === 403 ? 'FORBIDDEN' : 'BAD_REQUEST';
  return sendError(res, code, err?.message || 'Request failed', codeStatus);
}

function invalid(res: Response, error: { errors: Array<{ message: string }> }) {
  return sendError(res, 'VALIDATION_ERROR', error.errors[0]?.message || 'Invalid input', 400);
}

export class IntakeController {
  public static async listConnections(req: Request, res: Response) {
    try {
      return sendSuccess(res, { connections: await IntakeService.listConnections(orgOf(req)) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async listItems(req: Request, res: Response) {
    try {
      const parsed = listItemsQuerySchema.safeParse(req.query);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeService.listItems(orgOf(req), parsed.data));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async getItem(req: Request, res: Response) {
    try {
      return sendSuccess(res, await IntakeService.getItem(orgOf(req), req.params.id));
    } catch (err: any) {
      return fail(res, err, 404);
    }
  }

  public static async ignoreItem(req: Request, res: Response) {
    try {
      return sendSuccess(res, await IntakeService.setTriageStatus(orgOf(req), req.params.id, 'IGNORED', metaOf(req)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async restoreItem(req: Request, res: Response) {
    try {
      return sendSuccess(res, await IntakeService.setTriageStatus(orgOf(req), req.params.id, 'NEW', metaOf(req)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async convertItem(req: Request, res: Response) {
    try {
      const parsed = convertItemSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeService.convertItem(orgOf(req), req.params.id, parsed.data, metaOf(req)), undefined, 201);
    } catch (err: any) {
      console.error('[intake.convert]', err?.message);
      return fail(res, err);
    }
  }

  public static async refreshLink(req: Request, res: Response) {
    try {
      return sendSuccess(res, await IntakeStatusSyncService.refreshLink(orgOf(req), req.params.id));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async syncSource(req: Request, res: Response) {
    try {
      const parsed = syncSourceSchema.safeParse(req.body || {});
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeService.syncSource(orgOf(req), req.params.id, parsed.data.full));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async listTargetOptions(req: Request, res: Response) {
    try {
      const parsed = targetOptionsQuerySchema.safeParse(req.query);
      if (!parsed.success) return invalid(res, parsed.error);
      const { kind, ...params } = parsed.data;
      return sendSuccess(res, { options: await IntakeService.listTargetOptions(orgOf(req), req.params.id, kind, params) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // ---------- Guided conversion: read-only lookups ----------

  public static async listTargetFields(req: Request, res: Response) {
    try {
      const parsed = targetFieldsQuerySchema.safeParse(req.query);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, { fields: await IntakeTargetActionsService.listFields(orgOf(req), req.params.id, parsed.data) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async searchTargetUsers(req: Request, res: Response) {
    try {
      const parsed = targetUsersQuerySchema.safeParse(req.query);
      if (!parsed.success) return invalid(res, parsed.error);
      const users = await IntakeTargetActionsService.searchUsers(orgOf(req), req.params.id, {
        projectKey: parsed.data.projectKey,
        query: parsed.data.q,
      });
      return sendSuccess(res, { users });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async listTargetLinkTypes(req: Request, res: Response) {
    try {
      return sendSuccess(res, { linkTypes: await IntakeTargetActionsService.listLinkTypes(orgOf(req), req.params.id) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async checkDuplicates(req: Request, res: Response) {
    try {
      const parsed = duplicateCheckSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, {
        candidates: await IntakeTargetActionsService.checkDuplicates(orgOf(req), req.params.id, parsed.data),
      });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // ---------- Guided conversion: writes (each one explicit and audited) ----------

  public static async linkExisting(req: Request, res: Response) {
    try {
      const parsed = linkExistingSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const orgId = orgOf(req);
      const { link, steps } = await IntakeTargetActionsService.linkExisting(orgId, req.params.id, parsed.data, metaOf(req));
      return sendSuccess(res, { link, steps, item: await IntakeService.getItem(orgId, req.params.id) }, undefined, 201);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async listLinkComments(req: Request, res: Response) {
    try {
      return sendSuccess(res, { comments: await IntakeTargetActionsService.listLinkComments(orgOf(req), req.params.id) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async addLinkComment(req: Request, res: Response) {
    try {
      const parsed = linkCommentSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeTargetActionsService.addLinkComment(orgOf(req), req.params.id, parsed.data.text, metaOf(req)), undefined, 201);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async listLinkTransitions(req: Request, res: Response) {
    try {
      return sendSuccess(res, { transitions: await IntakeTargetActionsService.listLinkTransitions(orgOf(req), req.params.id) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async transitionLink(req: Request, res: Response) {
    try {
      const parsed = linkTransitionSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeTargetActionsService.transitionLink(orgOf(req), req.params.id, parsed.data, metaOf(req)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async uploadLinkAttachments(req: Request, res: Response) {
    try {
      const parsed = linkAttachmentsSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeTargetActionsService.uploadLinkAttachments(orgOf(req), req.params.id, parsed.data.urls, metaOf(req)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async setLinkSync(req: Request, res: Response) {
    try {
      const parsed = linkSyncSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeTargetActionsService.setLinkSync(orgOf(req), req.params.id, parsed.data, metaOf(req)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async getItemAttachment(req: Request, res: Response) {
    try {
      const index = Number(req.params.index);
      const file = await IntakeAttachmentsService.getOrFetchAttachment(orgOf(req), req.params.id, index);
      const safeName = file.name.replace(/["\r\n]/g, '_');
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Length', String(file.sizeBytes));
      res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      fs.createReadStream(file.filePath).pipe(res);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async listProfiles(req: Request, res: Response) {
    try {
      const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : undefined;
      return sendSuccess(res, { profiles: await IntakeService.listProfiles(orgOf(req), targetId) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async createProfile(req: Request, res: Response) {
    try {
      const parsed = createProfileSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeService.createProfile(orgOf(req), parsed.data), undefined, 201);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async updateProfile(req: Request, res: Response) {
    try {
      const parsed = updateProfileSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      return sendSuccess(res, await IntakeService.updateProfile(orgOf(req), req.params.id, parsed.data));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  public static async deleteProfile(req: Request, res: Response) {
    try {
      await IntakeService.deleteProfile(orgOf(req), req.params.id);
      return sendSuccess(res, { message: 'Profile deleted' });
    } catch (err: any) {
      return fail(res, err);
    }
  }
}
