import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { env } from './config/env';
import { sendError } from './common/response';
import { healthRouter } from './modules/health/health.router';
import { authRouter } from './modules/auth/auth.router';
import { inboxRouter } from './modules/inbox/inbox.router';
import { tasksRouter } from './modules/tasks/tasks.router';
import { followupsRouter } from './modules/followups/followups.router';
import { meetingsRouter } from './modules/meetings/meetings.router';
import { notesRouter } from './modules/notes/notes.router';
import { dashboardRouter } from './modules/dashboard/dashboard.router';
import { contactsRouter } from './modules/contacts/contacts.router';
import { calendarRouter } from './modules/calendar/calendar.router';
import { attachmentsRouter } from './modules/attachments/attachments.router';
import { notificationsRouter } from './modules/notifications/notifications.router';
import { searchRouter } from './modules/search/search.router';
import { reportsRouter } from './modules/reports/reports.router';
import { organizationsRouter } from './modules/organizations/organizations.router';
import { integrationsRouter } from './modules/integrations/integrations.router';
import { intakeRouter } from './modules/intake/intake.router';
import { scimRouter } from './modules/scim/scim.router';
import { engopsRouter } from './modules/engops/engops.router';
import { complianceRouter } from './modules/compliance/compliance.router';
import { aiDecisionRouter } from './modules/ai-decision/ai-decision.router';
import { prReviewRouter } from './modules/pr-review/pr-review.router';
import { authenticateJwt } from './common/middleware/auth.middleware';
import { requirePermission } from './common/middleware/tenant.middleware';
import { MeetingsController } from './modules/meetings/meetings.controller';

export function createApp(): Application {
  const app = express();
  app.set('trust proxy', 1);

  // Security & Core Middleware
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (
          origin === env.CORS_ORIGIN ||
          origin.startsWith('chrome-extension://') ||
          origin.startsWith('extension://') ||
          origin.startsWith('moz-extension://')
        ) {
          return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
      },
      credentials: true,
    })
  );
  app.use(
    express.json({
      limit: '10mb',
      type: ['application/json', 'application/scim+json'],
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    })
  );
  app.use(
    express.urlencoded({
      extended: true,
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    })
  );
  app.use(cookieParser());

  // RFC 7644 SCIM 2.0 Identity Management Routes
  app.use('/scim/v2', scimRouter);

  // Base API v1 Routes
  app.use('/api/v1/health', healthRouter);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/inbox', inboxRouter);
  app.use('/api/v1/tasks', tasksRouter);
  app.use('/api/v1/followups', followupsRouter);
  app.use('/api/v1/meetings', meetingsRouter);
  app.use('/api/v1/decisions', authenticateJwt, requirePermission('meetings:access'), MeetingsController.getDecisions);
  app.use('/api/v1/notes', notesRouter);
  app.use('/api/v1/dashboard', dashboardRouter);
  app.use('/api/v1/contacts', contactsRouter);
  app.use('/api/v1/calendar', calendarRouter);
  app.use('/api/v1/attachments', attachmentsRouter);
  app.use('/api/v1/notifications', notificationsRouter);
  app.use('/api/v1/search', searchRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/orgs', organizationsRouter);
  app.use('/api/v1/integrations', integrationsRouter);
  app.use('/api/v1/intake', intakeRouter);
  app.use('/api/v1/engops', engopsRouter);
  app.use('/api/v1/compliance', complianceRouter);
  app.use('/api/v1/ai', aiDecisionRouter);
  app.use('/api/v1/pr-reviews', prReviewRouter);

  // 404 Handler
  app.use((req: Request, res: Response) => {
    return sendError(res, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`, 404);
  });

  // Global Error Handler
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled Server Error:', err);
    return sendError(
      res,
      'INTERNAL_SERVER_ERROR',
      env.NODE_ENV === 'production' ? 'An unexpected error occurred.' : err.message,
      500
    );
  });

  return app;
}
