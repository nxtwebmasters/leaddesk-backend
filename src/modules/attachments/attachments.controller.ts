import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { AttachmentsService } from './attachments.service';
import { AttachmentQuerySchema, UploadAttachmentBodySchema } from './attachments.types';
import { sendFile } from '../../common/utils/file-response';
import { requireVerifiedOrgIdOrSend } from '../../common/utils/org-scope';

export class AttachmentsController {
  public static async upload(req: Request, res: Response) {
    try {
      if (!req.file) {
        return sendError(res, 'VALIDATION_ERROR', 'No file was provided for upload', 400);
      }

      const bodyResult = UploadAttachmentBodySchema.safeParse(req.body);
      if (!bodyResult.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid attachment metadata', 400, bodyResult.error.format());
      }

      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const attachment = await AttachmentsService.createAttachment(
        userId,
        req.file,
        bodyResult.data,
        orgId
      );

      return sendSuccess(res, attachment, undefined, 201);
    } catch (error: any) {
      console.error('Error uploading attachment:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to upload attachment', 500);
    }
  }

  public static async list(req: Request, res: Response) {
    try {
      const queryResult = AttachmentQuerySchema.safeParse(req.query);
      if (!queryResult.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid query parameters', 400, queryResult.error.format());
      }

      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const attachments = await AttachmentsService.getAttachments(userId, queryResult.data, orgId);
      return sendSuccess(res, attachments);
    } catch (error: any) {
      console.error('Error listing attachments:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve attachments', 500);
    }
  }

  public static async getById(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const attachment = await AttachmentsService.getAttachmentById(userId, req.params.id, orgId);
      return sendSuccess(res, attachment);
    } catch (error: any) {
      console.error('Error getting attachment:', error);
      return sendError(res, 'NOT_FOUND', error.message || 'Attachment not found', 404);
    }
  }

  public static download(req: Request, res: Response) {
    return AttachmentsController.stream(req, res, false);
  }

  public static view(req: Request, res: Response) {
    return AttachmentsController.stream(req, res, true);
  }

  private static async stream(req: Request, res: Response, inline: boolean) {
    const userId = AttachmentsService.verifyLink(req.params.id, String(req.query['link'] || ''));
    if (!userId) {
      return res.status(401).send('This link has expired. Open the file again from Nxt Work Suite.');
    }
    try {
      const file = await AttachmentsService.getAttachmentStream(userId, req.params.id);
      return sendFile(res, file, inline);
    } catch (error: any) {
      console.error('Error sending attachment:', error.message);
      return res.status(404).send('File not found');
    }
  }

  public static async delete(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      await AttachmentsService.deleteAttachment(userId, req.params.id, orgId);
      return sendSuccess(res, { deleted: true });
    } catch (error: any) {
      console.error('Error deleting attachment:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', error.message || 'Failed to delete attachment', 500);
    }
  }
}
