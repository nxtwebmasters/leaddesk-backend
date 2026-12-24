import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { MeetingsService } from './meetings.service';
import { requireVerifiedOrgIdOrSend, resolveVerifiedOrgId } from '../../common/utils/org-scope';
import {
  CreateMeetingInputSchema,
  UpdateMeetingInputSchema,
  CreateMeetingActionInputSchema,
  UpdateMeetingActionInputSchema,
  CreateDecisionInputSchema,
  UpdateDecisionInputSchema,
  MeetingFiltersSchema,
  DecisionFiltersSchema,
  EmailMeetingRecapInputSchema,
  IngestMeetingInputSchema,
} from './meetings.types';

export class MeetingsController {
  public static async getMeetings(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const parsedFilters = MeetingFiltersSchema.safeParse(req.query);

      if (!parsedFilters.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid query parameters', 400, parsedFilters.error.format());
      }

      const result = await MeetingsService.findMeetings(userId, parsedFilters.data, orgId);
      return sendSuccess(res, result);
    } catch (error) {
      console.error('Error fetching meetings:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve meetings', 500);
    }
  }

  public static async getMeetingById(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const { id } = req.params;

      const meeting = await MeetingsService.getMeetingById(userId, id, orgId);
      if (!meeting) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found', 404);
      }

      return sendSuccess(res, meeting);
    } catch (error) {
      console.error('Error fetching meeting by id:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve meeting', 500);
    }
  }

  public static async createMeeting(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const parsed = CreateMeetingInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid meeting payload', 400, parsed.error.format());
      }

      let orgId: string | undefined;
      try {
        orgId = await resolveVerifiedOrgId(userId, req, parsed.data.orgId);
      } catch (err: any) {
        return sendError(res, 'FORBIDDEN', err.message, 403);
      }

      const meeting = await MeetingsService.createMeeting(userId, parsed.data, orgId);
      return sendSuccess(res, meeting, undefined, 201);
    } catch (error) {
      console.error('Error creating meeting:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to create meeting', 500);
    }
  }

  public static async updateMeeting(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const activeOrgId = requireVerifiedOrgIdOrSend(req, res);
      if (!activeOrgId) return;
      const { id } = req.params;
      const parsed = UpdateMeetingInputSchema.safeParse(req.body);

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

      const updated = await MeetingsService.updateMeeting(userId, id, parsed.data, activeOrgId, targetOrgId);
      if (!updated) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found or unauthorized', 404);
      }

      return sendSuccess(res, updated);
    } catch (error) {
      console.error('Error updating meeting:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to update meeting', 500);
    }
  }

  public static async deleteMeeting(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const { id } = req.params;

      const deleted = await MeetingsService.deleteMeeting(userId, id, orgId);
      if (!deleted) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found or unauthorized', 404);
      }

      return sendSuccess(res, { message: 'Meeting deleted successfully' });
    } catch (error) {
      console.error('Error deleting meeting:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to delete meeting', 500);
    }
  }

  // Action Items
  public static async addAction(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id } = req.params;
      const parsed = CreateMeetingActionInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid action payload', 400, parsed.error.format());
      }

      const action = await MeetingsService.addAction(userId, id, parsed.data, req.orgId);
      if (!action) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found', 404);
      }

      return sendSuccess(res, action, undefined, 201);
    } catch (error) {
      console.error('Error adding meeting action:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to add action item', 500);
    }
  }

  public static async updateAction(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id, actionId } = req.params;
      const parsed = UpdateMeetingActionInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid action update payload', 400, parsed.error.format());
      }

      const updated = await MeetingsService.updateAction(userId, id, actionId, parsed.data, req.orgId);
      if (!updated) {
        return sendError(res, 'NOT_FOUND', 'Action or meeting not found', 404);
      }

      return sendSuccess(res, updated);
    } catch (error) {
      console.error('Error updating meeting action:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to update action item', 500);
    }
  }

  public static async deleteAction(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id, actionId } = req.params;

      const deleted = await MeetingsService.deleteAction(userId, id, actionId, req.orgId);
      if (!deleted) {
        return sendError(res, 'NOT_FOUND', 'Action or meeting not found', 404);
      }

      return sendSuccess(res, { message: 'Action deleted successfully' });
    } catch (error) {
      console.error('Error deleting meeting action:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to delete action item', 500);
    }
  }

  public static async convertActionToTask(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id, actionId } = req.params;

      const result = await MeetingsService.convertActionToTask(userId, id, actionId, req.orgId);
      if (!result) {
        return sendError(res, 'NOT_FOUND', 'Meeting or action item not found', 404);
      }

      return sendSuccess(res, result);
    } catch (error) {
      console.error('Error converting action to task:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to convert action to task', 500);
    }
  }

  public static async convertAllActions(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id } = req.params;

      const result = await MeetingsService.convertAllActions(userId, id, req.orgId);
      if (!result) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found', 404);
      }

      return sendSuccess(res, result);
    } catch (error) {
      console.error('Error converting all meeting actions:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to convert action items', 500);
    }
  }

  public static async emailRecap(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id } = req.params;
      const parsed = EmailMeetingRecapInputSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid email recap payload', 400, parsed.error.format());
      }

      const result = await MeetingsService.emailRecap(
        userId,
        id,
        parsed.data.recipients,
        parsed.data.customNote,
        req.orgId
      );
      if (!result.found) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found', 404);
      }
      if (result.sentCount === 0) {
        return sendError(res, 'EMAIL_RECAP_FAILED', result.errors[0] || 'Failed to send meeting recap', 400);
      }

      return sendSuccess(res, {
        sentCount: result.sentCount,
        errors: result.errors,
        message: `Recap sent to ${result.sentCount} recipient(s).`,
      });
    } catch (error) {
      console.error('Error sending meeting recap:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to email meeting recap', 500);
    }
  }

  // Decisions
  public static async addDecision(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id } = req.params;
      const parsed = CreateDecisionInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid decision payload', 400, parsed.error.format());
      }

      const decision = await MeetingsService.addDecision(userId, id, parsed.data, req.orgId);
      if (!decision) {
        return sendError(res, 'NOT_FOUND', 'Meeting not found', 404);
      }

      return sendSuccess(res, decision, undefined, 201);
    } catch (error) {
      console.error('Error adding meeting decision:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to add decision', 500);
    }
  }

  public static async updateDecision(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id, decisionId } = req.params;
      const parsed = UpdateDecisionInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid decision update payload', 400, parsed.error.format());
      }

      const updated = await MeetingsService.updateDecision(userId, id, decisionId, parsed.data, req.orgId);
      if (!updated) {
        return sendError(res, 'NOT_FOUND', 'Decision or meeting not found', 404);
      }

      return sendSuccess(res, updated);
    } catch (error) {
      console.error('Error updating meeting decision:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to update decision', 500);
    }
  }

  public static async deleteDecision(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const { id, decisionId } = req.params;

      const deleted = await MeetingsService.deleteDecision(userId, id, decisionId, req.orgId);
      if (!deleted) {
        return sendError(res, 'NOT_FOUND', 'Decision or meeting not found', 404);
      }

      return sendSuccess(res, { message: 'Decision deleted successfully' });
    } catch (error) {
      console.error('Error deleting meeting decision:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to delete decision', 500);
    }
  }

  // Global Decisions Log
  public static async getDecisions(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const parsedFilters = DecisionFiltersSchema.safeParse(req.query);

      if (!parsedFilters.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid query parameters', 400, parsedFilters.error.format());
      }

      const result = await MeetingsService.findDecisions(userId, parsedFilters.data, orgId);
      return sendSuccess(res, result);
    } catch (error) {
      console.error('Error fetching decisions log:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve decisions', 500);
    }
  }

  public static async ingestMeeting(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      // ai_generated_code: Use verified req.orgId from tenantContext instead of raw header
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = IngestMeetingInputSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid meeting ingest payload', 400, parsed.error.format());
      }

      const result = await MeetingsService.ingestTranscript(userId, orgId, parsed.data);
      return sendSuccess(res, result, undefined, 201);
    } catch (error) {
      console.error('Error ingesting meeting transcript:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to ingest meeting transcript', 500);
    }
  }
}
