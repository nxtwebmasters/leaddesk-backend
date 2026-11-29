import { Router } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { CalendarController } from './calendar.controller';

const router = Router();

// iCal subscription feed (supports ?token= query param for calendar clients)
router.get('/feed.ics', CalendarController.getIcalFeed);

// Protected endpoints
router.get('/events', authenticateJwt, requirePermission('calendar:access'), CalendarController.getEvents);
router.post('/events', authenticateJwt, requirePermission('calendar:access'), CalendarController.createEvent);
router.delete('/events/:id', authenticateJwt, requirePermission('calendar:access'), CalendarController.deleteEvent);
router.post('/reschedule', authenticateJwt, requirePermission('calendar:access'), CalendarController.rescheduleEvent);
router.get('/feed-token', authenticateJwt, requirePermission('calendar:access'), CalendarController.getFeedToken);
router.post('/feed-token/rotate', authenticateJwt, requirePermission('calendar:access'), CalendarController.rotateFeedToken);
router.post('/import-ics', authenticateJwt, requirePermission('calendar:access'), CalendarController.importIcsFeed);

export { router as calendarRouter };
