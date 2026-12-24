import './common/async-errors';
import express, { Application, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { env } from './config/env';
import { sendError } from './common/response';
import { createRateLimiter } from './common/middleware/rate-limit.middleware';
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
import { jobsRouter } from './modules/jobs/jobs.router';
import { leadAutomationRouter } from './modules/lead-automation/lead-automation.router';
import { platformRouter } from './modules/platform/platform.router';
import { authenticateJwt } from './common/middleware/auth.middleware';
import { TokenService } from './modules/auth/token.service';
import { requirePermission } from './common/middleware/tenant.middleware';
import { MeetingsController } from './modules/meetings/meetings.controller';

// ai_generated_code: limiters run before authentication, so signed-in users are identified from their verified token.
// Without this, everyone behind one office address shares a single limit.
function rateLimitClientKey(req: Request): string {
  const header = req.headers.authorization;
  const user = header?.startsWith('Bearer ') ? TokenService.verifyAccessToken(header.slice(7).trim()) : null;
  return user ? `user:${user.userId}` : `ip:${req.ip || 'unknown'}`;
}

export function createApp(): Application {
  const app = express();
  app.set('trust proxy', env.TRUST_PROXY_HOPS);

  // Security & Core Middleware
  app.use(helmet());

  // ai_generated_code: Attach X-Request-Id correlation header and emit structured JSON request logs
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = (req.headers['x-request-id'] as string) || crypto.randomUUID();
    (req as any).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const startMs = Date.now();
    res.on('finish', () => {
      if (req.path === '/api/v1/health' || req.path === '/api/v1/health/ready') return;
      if (res.statusCode >= 400 || env.NODE_ENV === 'production') {
        console.log(
          JSON.stringify({
            level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
            requestId,
            method: req.method,
            path: req.path,
            statusCode: res.statusCode,
            durationMs: Date.now() - startMs,
            orgId: req.orgId || null,
            userId: req.user?.userId || null,
          })
        );
      }
    });
    next();
  });

  // ai_generated_code: Restrict extension CORS origins via explicit ALLOWED_EXTENSION_IDS allowlist in production
  const allowedOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);
  const allowedExtIds = new Set(
    (env.ALLOWED_EXTENSION_IDS || '')
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean)
  );

  const corsMiddleware = cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      const extMatch = origin.match(/^(?:chrome-extension|moz-extension|extension):\/\/([^/]+)$/i);
      if (extMatch) {
        const extId = extMatch[1].toLowerCase();
        if (allowedExtIds.size > 0 ? allowedExtIds.has(extId) : env.NODE_ENV !== 'production') {
          return callback(null, true);
        }
      }
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  });
  // ai_generated_code: SAML ACS is a top-level IdP form POST, so its Origin is the identity provider rather than CORS_ORIGIN
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api/v1/auth/sso/callback') {
      return next();
    }
    return corsMiddleware(req, res, next);
  });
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

  // ai_generated_code: Multi-replica PostgreSQL-backed rate limiters protecting auth, AI, webhooks, and general API
  const globalApiLimiter = createRateLimiter({
    name: 'api-global',
    maxRequests: 300,
    windowMs: 60_000,
    keyGenerator: rateLimitClientKey,
  });
  const authLimiter = createRateLimiter({
    name: 'auth',
    maxRequests: 30,
    windowMs: 60_000,
    keyGenerator: (req) => req.ip || 'unknown',
  });
  const aiLimiter = createRateLimiter({
    name: 'ai',
    maxRequests: 40,
    windowMs: 60_000,
    keyGenerator: rateLimitClientKey,
  });
  const webhookLimiter = createRateLimiter({
    name: 'webhooks',
    maxRequests: 120,
    windowMs: 60_000,
    // The path contains the integration; providers such as GitHub send all customers' events from the same addresses
    keyGenerator: (req) => `${req.ip || 'unknown'}:${req.path}`,
  });

  app.use('/api/v1', globalApiLimiter);
  app.use('/api/v1/auth/login', authLimiter);
  app.use('/api/v1/auth/register', authLimiter);
  app.use('/api/v1/auth/forgot-password', authLimiter);
  app.use('/api/v1/auth/reset-password', authLimiter);
  app.use('/api/v1/auth/resend-verification', authLimiter);
  app.use('/api/v1/auth/change-password', authLimiter);
  app.use('/api/v1/auth/sso/exchange', authLimiter);
  app.use('/api/v1/auth/mfa', authLimiter);
  app.use('/api/v1/integrations/webhooks', webhookLimiter);
  app.use('/api/v1/engops/webhooks', webhookLimiter);
  app.use('/api/v1/pr-reviews/webhooks', webhookLimiter);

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
  app.use('/api/v1/platform', platformRouter);
  app.use('/api/v1/integrations', integrationsRouter);
  app.use('/api/v1/intake', intakeRouter);
  app.use('/api/v1/engops', engopsRouter);
  app.use('/api/v1/compliance', complianceRouter);
  app.use('/api/v1/ai', aiLimiter, aiDecisionRouter);
  app.use('/api/v1/pr-reviews', prReviewRouter);
  app.use('/api/v1/jobs', jobsRouter);
  app.use('/api/v1', leadAutomationRouter);

  // 404 Handler
  app.use((req: Request, res: Response) => {
    return sendError(res, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`, 404);
  });

  // Global Error Handler
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    // ai_generated_code: requests the client got wrong are not server errors
    if (err.message === 'Not allowed by CORS') {
      return sendError(res, 'FORBIDDEN', 'Origin is not allowed.', 403);
    }
    if (err.code === 'P2023') {
      return sendError(res, 'VALIDATION_ERROR', 'Invalid identifier.', 400);
    }
    if (err.code === 'P2025') {
      return sendError(res, 'NOT_FOUND', 'Record not found.', 404);
    }
    if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
      return sendError(
        res,
        err.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
        err.status === 413 ? 'The request is too large.' : 'The request could not be read.',
        err.status
      );
    }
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
