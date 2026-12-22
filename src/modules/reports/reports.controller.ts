import { Request, Response } from 'express';
import { z } from 'zod';
import { ReportsService } from './reports.service';
import { WeeklyDigestQuerySchema } from './reports.types';
import { EmailService } from '../email/email.service';
import { prisma } from '../../common/prisma';
import { sendSuccess, sendError } from '../../common/response';
import { requireVerifiedOrgIdOrSend } from '../../common/utils/org-scope';

const EmailDigestBodySchema = z.object({
  recipients: z.array(z.string().trim().email()).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

export class ReportsController {
  static async getWeeklyDigest(req: Request, res: Response) {
    try {
      const parsed = WeeklyDigestQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return sendError(
          res,
          'VALIDATION_ERROR',
          parsed.error.errors[0]?.message || 'Invalid query parameters',
          400
        );
      }

      const userId = (req as any).user.userId || (req as any).user.id;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const { startDate, endDate } = parsed.data;

      const digest = await ReportsService.generateWeeklyDigest(userId, startDate, endDate, orgId);
      return sendSuccess(res, digest);
    } catch (error: any) {
      console.error('ReportsController.getWeeklyDigest error:', error);
      return sendError(res, 'INTERNAL_ERROR', 'Failed to generate weekly digest', 500);
    }
  }

  static async emailWeeklyDigest(req: Request, res: Response) {
    try {
      const parsed = EmailDigestBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(
          res,
          'VALIDATION_ERROR',
          parsed.error.errors[0]?.message || 'Invalid email digest request',
          400
        );
      }

      const userId = (req as any).user.userId || (req as any).user.id;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, displayName: true },
      });

      const recipients =
        parsed.data.recipients && parsed.data.recipients.length > 0
          ? parsed.data.recipients
          : user?.email
          ? [user.email]
          : [];

      if (recipients.length === 0) {
        return sendError(res, 'VALIDATION_ERROR', 'At least one recipient email is required', 400);
      }

      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const digest = await ReportsService.generateWeeklyDigest(
        userId,
        parsed.data.startDate,
        parsed.data.endDate,
        orgId
      );

      const emailResult = await EmailService.sendWeeklyDigestEmail({
        toEmails: recipients,
        senderName: user?.displayName || 'Nxt Work Suite User',
        userId,
        digest,
      });

      if (!emailResult.sent) {
        return sendError(res, 'EMAIL_DELIVERY_FAILED', emailResult.error || 'Failed to email digest', 400);
      }

      return sendSuccess(res, { sent: true, recipients, messageId: emailResult.messageId });
    } catch (error: any) {
      console.error('ReportsController.emailWeeklyDigest error:', error);
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to email weekly digest', 500);
    }
  }

  static async publishWeeklyDigest(req: Request, res: Response) {
    try {
      const userId = (req as any).user.userId || (req as any).user.id;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const result = await ReportsService.publishWeeklyDigest(userId, orgId, req.body?.audience || 'CTO');
      return sendSuccess(res, result);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to publish weekly digest', 500);
    }
  }

  static async exportWeeklyDigest(req: Request, res: Response) {
    try {
      const userId = (req as any).user.userId || (req as any).user.id;
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const digest = await ReportsService.generateWeeklyDigest(userId, req.query.startDate as string, req.query.endDate as string, orgId);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(`<!doctype html><html><body><h1>Weekly Digest</h1><pre>${digest.markdown.replace(/</g, '&lt;')}</pre></body></html>`);
    } catch (error: any) {
      return sendError(res, 'INTERNAL_ERROR', error.message || 'Failed to export weekly digest', 500);
    }
  }
}
