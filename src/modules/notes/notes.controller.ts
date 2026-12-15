import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { NotesService } from './notes.service';
import { extractRequestOrgId, resolveVerifiedOrgId } from '../../common/utils/org-scope';
import {
  CreateNoteInputSchema,
  UpdateNoteInputSchema,
  NoteFiltersSchema,
} from './notes.types';

export class NotesController {
  public static async getNotes(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = extractRequestOrgId(req);
      const parsedFilters = NoteFiltersSchema.safeParse(req.query);

      if (!parsedFilters.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid query parameters', 400, parsedFilters.error.format());
      }

      const result = await NotesService.findNotes(userId, parsedFilters.data, orgId);
      return sendSuccess(res, result);
    } catch (error) {
      console.error('Error fetching notes:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve notes', 500);
    }
  }

  public static async getNoteById(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = extractRequestOrgId(req);
      const { id } = req.params;

      const note = await NotesService.getNoteById(userId, id, orgId);
      if (!note) {
        return sendError(res, 'NOT_FOUND', 'Note not found', 404);
      }

      return sendSuccess(res, note);
    } catch (error) {
      console.error('Error fetching note by id:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve note', 500);
    }
  }

  public static async createNote(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const parsed = CreateNoteInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid note payload', 400, parsed.error.format());
      }

      let orgId: string | undefined;
      try {
        orgId = await resolveVerifiedOrgId(userId, req, parsed.data.orgId);
      } catch (err: any) {
        return sendError(res, 'FORBIDDEN', err.message, 403);
      }

      const note = await NotesService.createNote(userId, parsed.data, orgId);
      return sendSuccess(res, note, undefined, 201);
    } catch (error) {
      console.error('Error creating note:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to create note', 500);
    }
  }

  public static async updateNote(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const activeOrgId = extractRequestOrgId(req);
      const { id } = req.params;
      const parsed = UpdateNoteInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid update payload', 400, parsed.error.format());
      }

      let targetOrgId: string | undefined;
      if (parsed.data.orgId) {
        try {
          targetOrgId = await resolveVerifiedOrgId(userId, req, parsed.data.orgId);
        } catch (err: any) {
          return sendError(res, 'FORBIDDEN', err.message, 403);
        }
      }

      const updated = await NotesService.updateNote(userId, id, parsed.data, activeOrgId, targetOrgId);
      if (!updated) {
        return sendError(res, 'NOT_FOUND', 'Note not found or unauthorized', 404);
      }

      return sendSuccess(res, updated);
    } catch (error) {
      console.error('Error updating note:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to update note', 500);
    }
  }

  public static async deleteNote(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = extractRequestOrgId(req);
      const { id } = req.params;

      const deleted = await NotesService.deleteNote(userId, id, orgId);
      if (!deleted) {
        return sendError(res, 'NOT_FOUND', 'Note not found or unauthorized', 404);
      }

      return sendSuccess(res, { message: 'Note deleted successfully' });
    } catch (error) {
      console.error('Error deleting note:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to delete note', 500);
    }
  }

  public static async getTags(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = extractRequestOrgId(req);
      const tags = await NotesService.getTags(userId, orgId);
      return sendSuccess(res, tags);
    } catch (error) {
      console.error('Error fetching tags:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve tags', 500);
    }
  }
}
