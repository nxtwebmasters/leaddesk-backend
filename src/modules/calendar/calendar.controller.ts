import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../common/response';
import { CalendarService } from './calendar.service';
import {
  CalendarEventsQuerySchema,
  CreateCalendarEventSchema,
  ImportIcsFeedSchema,
  RescheduleEventInputSchema,
} from './calendar.types';
import { TokenService } from '../auth/token.service';
import { extractRequestOrgId, resolveVerifiedOrgId, normalizeOrgId } from '../../common/utils/org-scope';
import { prisma } from '../../common/prisma';

export class CalendarController {
  public static async getEvents(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = extractRequestOrgId(req);
      const parsed = CalendarEventsQuerySchema.safeParse(req.query);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid calendar query', 400, parsed.error.format());
      }

      const events = await CalendarService.getEvents(userId, parsed.data, orgId);
      return sendSuccess(res, { events, count: events.length });
    } catch (error) {
      console.error('Error fetching calendar events:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to retrieve calendar events', 500);
    }
  }

  public static async rescheduleEvent(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const orgId = extractRequestOrgId(req);
      const parsed = RescheduleEventInputSchema.safeParse(req.body);

      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', 'Invalid reschedule payload', 400, parsed.error.format());
      }

      const updated = await CalendarService.rescheduleEvent(userId, parsed.data, orgId);
      if (!updated) {
        return sendError(res, 'NOT_FOUND', 'Event or entity not found', 404);
      }

      return sendSuccess(res, updated);
    } catch (error) {
      console.error('Error rescheduling calendar event:', error);
      return sendError(res, 'INTERNAL_SERVER_ERROR', 'Failed to reschedule event', 500);
    }
  }

  public static async getIcalFeed(req: Request, res: Response) {
    try {
      let userId: string | null = req.user ? req.user.userId : null;

      // Also allow persistent calendarFeedToken OR JWT via query parameter ?token=...
      if (!userId && req.query['token']) {
        const rawTok = String(req.query['token']);
        userId = await CalendarService.findUserIdByFeedToken(rawTok);
        if (!userId) {
          const payload = TokenService.verifyAccessToken(rawTok);
          if (payload) userId = payload.userId;
        }
        if (!userId) {
          return res.status(401).send('Invalid or expired calendar feed token');
        }
      }

      if (!userId) {
        return res.status(401).send('Authentication required for iCal feed');
      }

      const orgId = normalizeOrgId(typeof req.query.orgId === 'string' ? req.query.orgId : req.orgId);
      if (!orgId) {
        return res.status(403).send('Active organization context is required.');
      }

      const membership = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId, userId } },
        include: { organization: { select: { status: true } } },
      });
      if (!membership?.isActive || membership.organization.status === 'SUSPENDED') {
        return res.status(403).send('Access denied for this organization calendar feed');
      }

      const ics = await CalendarService.generateIcalFeed(userId, orgId);
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="leaddesk-calendar.ics"');
      return res.status(200).send(ics);
    } catch (error) {
      console.error('Error generating iCal feed:', error);
      return res.status(500).send('Error generating calendar feed');
    }
  }

  public static async getFeedToken(req: Request, res: Response) {
    try {
      const { token, externalIcsUrl } = await CalendarService.getOrCreateFeedToken(req.user!.userId);
      const baseHost = `${req.protocol}://${req.get('host')}`;
      return sendSuccess(res, {
        token,
        feedUrl: `${baseHost}/api/v1/calendar/feed.ics?token=${encodeURIComponent(token)}&orgId=${encodeURIComponent(req.orgId || '')}`,
        externalIcsUrl,
      });
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to load feed token', 500);
    }
  }

  public static async rotateFeedToken(req: Request, res: Response) {
    try {
      const token = await CalendarService.rotateFeedToken(req.user!.userId);
      const baseHost = `${req.protocol}://${req.get('host')}`;
      return sendSuccess(res, {
        token,
        feedUrl: `${baseHost}/api/v1/calendar/feed.ics?token=${encodeURIComponent(token)}&orgId=${encodeURIComponent(req.orgId || '')}`,
      });
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to rotate feed token', 500);
    }
  }

  public static async createEvent(req: Request, res: Response) {
    try {
      const userId = req.user!.userId;
      const parsed = CreateCalendarEventSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid event input', 400);
      }
      let orgId: string | undefined;
      try {
        orgId = await resolveVerifiedOrgId(userId, req, parsed.data.orgId);
      } catch (err: any) {
        return sendError(res, 'FORBIDDEN', err.message, 403);
      }
      const created = await CalendarService.createPersonalEvent(userId, parsed.data, orgId);
      return sendSuccess(res, { event: created }, undefined, 201);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to create calendar event', 500);
    }
  }

  public static async deleteEvent(req: Request, res: Response) {
    try {
      const orgId = extractRequestOrgId(req);
      const ok = await CalendarService.deletePersonalEvent(req.user!.userId, req.params.id, orgId);
      if (!ok) return sendError(res, 'NOT_FOUND', 'Calendar event not found', 404);
      return sendSuccess(res, { deleted: true });
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to delete calendar event', 500);
    }
  }

  public static async importIcsFeed(req: Request, res: Response) {
    try {
      const parsed = ImportIcsFeedSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid ICS URL', 400);
      }
      const orgId = extractRequestOrgId(req);
      if (!orgId) {
        return sendError(res, 'FORBIDDEN', 'Active organization context is required.', 403);
      }
      const result = await CalendarService.importExternalIcsFeed(req.user!.userId, parsed.data.icsUrl, orgId);
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'BAD_REQUEST', error.message || 'Failed to import external ICS feed', 400);
    }
  }
}
