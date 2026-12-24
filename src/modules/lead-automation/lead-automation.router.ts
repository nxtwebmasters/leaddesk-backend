// ai_generated_code: Phase 4 lead workflow automation APIs (briefings, calendar OAuth, dossiers, rules, journal)
import { Router, Request, Response } from 'express';
import { authenticateJwt } from '../../common/middleware/auth.middleware';
import { requirePermission } from '../../common/middleware/tenant.middleware';
import { requireVerifiedOrgIdOrSend } from '../../common/utils/org-scope';
import { sendSuccess, sendError } from '../../common/response';
import { LeadBriefingService } from './lead-briefing.service';
import { CalendarOAuthService } from '../calendar/calendar-oauth.service';
import { PreMeetingDossierService } from './pre-meeting-dossier.service';
import { WorkflowAutomationService } from './workflow-automation.service';
import { CareerJournalService } from './career-journal.service';
import crypto from 'crypto';
import { env } from '../../config/env';
import { prisma } from '../../common/prisma';
import { localDateKey } from '../../common/timezone';

const CALENDAR_NONCE_COOKIE = 'calendarOauthNonce';

export const leadAutomationRouter = Router();

leadAutomationRouter.get('/calendar/oauth/callback/:provider', async (req: Request, res: Response) => {
  try {
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const result = await CalendarOAuthService.handleCallback(
      provider,
      code,
      state,
      req.cookies?.[CALENDAR_NONCE_COOKIE]
    );
    res.clearCookie(CALENDAR_NONCE_COOKIE, { path: '/api/v1/calendar/oauth' });
    return res.redirect(`${env.APP_URL}/settings/calendar-sync?connected=${result.provider}`);
  } catch (err: any) {
    return res.redirect(`${env.APP_URL}/settings/calendar-sync?error=${encodeURIComponent(err.message || 'oauth_failed')}`);
  }
});

// Limited to this router's own paths, because it is mounted at the API root and unknown routes must return 404
leadAutomationRouter.use(['/calendar', '/meetings', '/automation', '/journal', '/briefings'], authenticateJwt);

leadAutomationRouter.get('/calendar/oauth/config', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const config = await CalendarOAuthService.getOrgOAuthConfig(orgId);
  return sendSuccess(res, config);
});

leadAutomationRouter.put('/calendar/oauth/config', requirePermission('org:settings'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const config = await CalendarOAuthService.upsertOrgOAuthConfig(orgId, req.body || {});
    return sendSuccess(res, config);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to save calendar OAuth config', 400);
  }
});

leadAutomationRouter.get('/calendar/oauth/:provider/start', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const nonce = crypto.randomBytes(16).toString('hex');
    const url = await CalendarOAuthService.buildAuthUrl(provider, req.user!.userId, orgId, nonce);
    res.cookie(CALENDAR_NONCE_COOKIE, nonce, {
      httpOnly: true,
      secure: env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/v1/calendar/oauth',
      maxAge: 10 * 60 * 1000,
    });
    return sendSuccess(res, { url });
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'OAuth is not configured', 400);
  }
});

leadAutomationRouter.get('/calendar/connections', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const connections = await CalendarOAuthService.listConnections(req.user!.userId, orgId);
  return sendSuccess(res, { connections });
});

leadAutomationRouter.post('/calendar/connections/:provider/sync', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  try {
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const result = await CalendarOAuthService.syncConnection(req.user!.userId, orgId, provider);
    return sendSuccess(res, result);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Calendar sync failed', 400);
  }
});

leadAutomationRouter.delete('/calendar/connections/:provider', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
  const removed = await CalendarOAuthService.disconnect(req.user!.userId, orgId, provider);
  if (!removed) return sendError(res, 'NOT_FOUND', 'Calendar connection not found', 404);
  return sendSuccess(res, { message: 'Calendar disconnected.' });
});

leadAutomationRouter.post('/calendar/connections/:provider/shield', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  try {
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const updated = await CalendarOAuthService.updateShield(
      req.user!.userId,
      orgId,
      provider,
      Boolean(req.body?.autoShieldFocusTime),
      req.body?.focusBlockMinutes
    );
    return sendSuccess(res, updated);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to update focus shield', 400);
  }
});

leadAutomationRouter.get('/meetings/:id/dossier', requirePermission('meetings:access'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const dossier = await PreMeetingDossierService.getForMeeting(orgId, req.user!.userId, req.params.id);
    return sendSuccess(res, dossier);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to load dossier', 400);
  }
});

leadAutomationRouter.get('/automation/rules', requirePermission('org:settings'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const rules = await WorkflowAutomationService.listRules(orgId);
  return sendSuccess(res, { rules });
});

leadAutomationRouter.post('/automation/rules', requirePermission('org:settings'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const rule = await WorkflowAutomationService.upsertRule(orgId, req.user!.userId, req.body || {});
    return sendSuccess(res, rule);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to save rule', 400);
  }
});

leadAutomationRouter.delete('/automation/rules/:id', requirePermission('org:settings'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const deleted = await WorkflowAutomationService.deleteRule(orgId, req.params.id);
  if (!deleted) return sendError(res, 'NOT_FOUND', 'Automation rule not found', 404);
  return sendSuccess(res, { deleted: true });
});

leadAutomationRouter.post('/automation/drafts/:id/dismiss', requirePermission('org:settings'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const dismissed = await WorkflowAutomationService.dismissDraft(orgId, req.params.id);
  if (!dismissed) return sendError(res, 'NOT_FOUND', 'Draft not found or already handled', 404);
  return sendSuccess(res, { dismissed: true });
});

leadAutomationRouter.get('/automation/drafts', requirePermission('org:settings'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const drafts = await WorkflowAutomationService.listDrafts(orgId);
  return sendSuccess(res, { drafts });
});

leadAutomationRouter.post('/automation/drafts/:id/approve', requirePermission('org:settings'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const log = await WorkflowAutomationService.approveDraft(orgId, req.params.id);
    return sendSuccess(res, log);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to approve draft', 400);
  }
});

leadAutomationRouter.post('/automation/meeting-actions/:id/sync', requirePermission('meetings:access'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const result = await WorkflowAutomationService.syncMeetingAction(orgId, req.user!.userId, req.params.id, req.body?.target || 'TASK');
    return sendSuccess(res, result);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to sync meeting action', 400);
  }
});

leadAutomationRouter.get('/journal/:memberId', requirePermission('ai:access'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const memberId = await CareerJournalService.resolveMemberId(orgId, req.params.memberId, String(req.query.email || ''));
  const entries = await CareerJournalService.list(orgId, req.user!.userId, memberId);
  return sendSuccess(res, { entries, memberId });
});

leadAutomationRouter.post('/journal', requirePermission('ai:access'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const entry = await CareerJournalService.addManual(orgId, req.user!.userId, req.body || {});
    return sendSuccess(res, entry);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Failed to add journal entry', 400);
  }
});

leadAutomationRouter.post('/journal/capture', requirePermission('ai:access'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const result = await CareerJournalService.captureOrgEvidence(orgId, req.user!.userId);
  return sendSuccess(res, result);
});

leadAutomationRouter.post('/briefings/morning', requirePermission('settings:personal'), async (req: Request, res: Response) => {
  const orgId = requireVerifiedOrgIdOrSend(req, res);
  if (!orgId) return;
  const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { timezone: true } });
  const dateKey = localDateKey(user?.timezone);
  const result = await LeadBriefingService.deliverMorningBrief(req.user!.userId, orgId, dateKey);
  return sendSuccess(res, result);
});
