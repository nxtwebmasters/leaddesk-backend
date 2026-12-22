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
import { env } from '../../config/env';

export const leadAutomationRouter = Router();

leadAutomationRouter.get('/calendar/oauth/callback/:provider', async (req: Request, res: Response) => {
  try {
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const result = await CalendarOAuthService.handleCallback(provider, code, state);
    return res.redirect(`${env.APP_URL}/settings/calendar-sync?connected=${result.provider}`);
  } catch (err: any) {
    return res.redirect(`${env.APP_URL}/settings/calendar-sync?error=${encodeURIComponent(err.message || 'oauth_failed')}`);
  }
});

leadAutomationRouter.post('/integrations/actions/slack', async (req: Request, res: Response) => {
  try {
    const payload = typeof req.body?.payload === 'string' ? JSON.parse(req.body.payload) : req.body;
    const action = payload?.actions?.[0]?.action_id || payload?.action || 'OPEN_DASHBOARD';
    const targetId = payload?.actions?.[0]?.value || payload?.targetId;
    const userId = payload?.userId || req.body?.userId;
    const orgId = payload?.orgId || req.body?.orgId;
    if (!userId || !orgId) return sendError(res, 'VALIDATION_ERROR', 'userId and orgId are required', 400);
    const result = await LeadBriefingService.handleInteractiveAction({ userId, orgId, action, targetId });
    return sendSuccess(res, result);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Slack action failed', 400);
  }
});

leadAutomationRouter.post('/integrations/actions/teams', async (req: Request, res: Response) => {
  try {
    const userId = req.body?.userId;
    const orgId = req.body?.orgId;
    if (!userId || !orgId) return sendError(res, 'VALIDATION_ERROR', 'userId and orgId are required', 400);
    const result = await LeadBriefingService.handleInteractiveAction({
      userId,
      orgId,
      action: req.body?.action || 'OPEN_DASHBOARD',
      targetId: req.body?.targetId,
    });
    return sendSuccess(res, result);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Teams action failed', 400);
  }
});

leadAutomationRouter.use(authenticateJwt);

leadAutomationRouter.get('/calendar/oauth/:provider/start', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  try {
    const orgId = requireVerifiedOrgIdOrSend(req, res);
    if (!orgId) return;
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const url = CalendarOAuthService.buildAuthUrl(provider, req.user!.userId, orgId);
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
    const result = await CalendarOAuthService.syncConnection(req.user!.userId, provider);
    return sendSuccess(res, result);
  } catch (err: any) {
    return sendError(res, 'BAD_REQUEST', err.message || 'Calendar sync failed', 400);
  }
});

leadAutomationRouter.post('/calendar/connections/:provider/shield', requirePermission('calendar:access'), async (req: Request, res: Response) => {
  try {
    const provider = String(req.params.provider || '').toUpperCase() === 'MICROSOFT' ? 'MICROSOFT' : 'GOOGLE';
    const updated = await CalendarOAuthService.updateShield(
      req.user!.userId,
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
  const dateKey = new Date().toISOString().slice(0, 10);
  const result = await LeadBriefingService.deliverMorningBrief(req.user!.userId, orgId, dateKey);
  return sendSuccess(res, result);
});
