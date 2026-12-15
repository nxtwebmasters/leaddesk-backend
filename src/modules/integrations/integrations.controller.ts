import { Request, Response } from 'express';
import { IntegrationsService } from './integrations.service';
import { createIntegrationSchema, pullRequestIdsSchema, updateIntegrationSchema } from './integrations.types';
import { sendSuccess, sendError } from '../../common/response';
import { resolveVerifiedOrgId } from '../../common/utils/org-scope';

export class IntegrationsController {
  /**
   * List configured integrations
   */
  public static async listIntegrations(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const hostUrl = `${req.protocol}://${req.get('host')}`;
      const integrations = await IntegrationsService.listIntegrations(orgId, hostUrl);
      return sendSuccess(res, { integrations });
    } catch (err: any) {
      console.error('[listIntegrations Error]', err);
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to list integrations', 500);
    }
  }

  /**
   * Get single integration
   */
  public static async getIntegration(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      const { id } = req.params;
      const hostUrl = `${req.protocol}://${req.get('host')}`;

      const integration = await IntegrationsService.getIntegration(orgId, id, hostUrl);
      return sendSuccess(res, integration);
    } catch (err: any) {
      return sendError(res, 'NOT_FOUND', err.message || 'Integration not found', 404);
    }
  }

  /**
   * Create new integration
   */
  public static async createIntegration(req: Request, res: Response) {
    try {
      const parsed = createIntegrationSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const userId = req.user?.userId;
      let orgId: string | undefined;
      if (userId) {
        try {
          orgId = await resolveVerifiedOrgId(userId, req, parsed.data.orgId);
        } catch (err: any) {
          return sendError(res, 'FORBIDDEN', err.message, 403);
        }
      } else {
        orgId = req.headers['x-org-id'] as string;
      }
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing organization context (x-org-id)', 400);

      const hostUrl = `${req.protocol}://${req.get('host')}`;
      const created = await IntegrationsService.createIntegration(orgId, parsed.data, hostUrl);
      return sendSuccess(res, created, undefined, 201);
    } catch (err: any) {
      console.error('[createIntegration Error]', err);
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to create integration', 400);
    }
  }

  /**
   * Update integration
   */
  public static async updateIntegration(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      const { id } = req.params;

      const parsed = updateIntegrationSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      let targetOrgId: string | undefined;
      if (parsed.data.orgId && req.user?.userId) {
        try {
          targetOrgId = await resolveVerifiedOrgId(req.user.userId, req, parsed.data.orgId);
        } catch (err: any) {
          return sendError(res, 'FORBIDDEN', err.message, 403);
        }
      }

      const hostUrl = `${req.protocol}://${req.get('host')}`;
      const updated = await IntegrationsService.updateIntegration(orgId, id, parsed.data, hostUrl, targetOrgId);
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to update integration', 400);
    }
  }

  /**
   * Delete integration
   */
  public static async deleteIntegration(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      const { id } = req.params;

      await IntegrationsService.deleteIntegration(orgId, id);
      return sendSuccess(res, { message: 'Integration deleted successfully' });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to delete integration', 400);
    }
  }

  /**
   * Universal Webhook Ingress (Event Mesh)
   */
  public static async handleWebhook(req: Request, res: Response) {
    try {
      const { integrationId, provider } = req.params;
      const eventType =
        (req.headers['x-github-event'] as string) ||
        (req.headers['x-gitlab-event'] as string) ||
        (req.headers['x-event-key'] as string) ||
        req.body?.webhookEvent ||
        req.body?.event ||
        provider ||
        'webhook';

      const result = await IntegrationsService.handleInboundEvent(
        integrationId,
        eventType,
        req.body,
        req.headers,
        (req as any).rawBody
      );

      // If Slack responded with a custom payload
      if (result.data?.response) {
        return res.status(200).json(result.data.response);
      }

      return res.status(200).json(result);
    } catch (err: any) {
      console.error('[handleWebhook Error]', err);
      return res.status(400).json({ status: 'ERROR', message: err.message || 'Webhook processing failed' });
    }
  }

  /**
   * PR Watchdog Stats
   */
  public static async getPrWatchdogStats(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const stats = await IntegrationsService.getPrWatchdogStats(orgId);
      return sendSuccess(res, stats);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to fetch PR watchdog stats', 500);
    }
  }

  /**
   * List tracked pull requests
   */
  public static async listPullRequests(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const status = req.query.status as string | undefined;
      const isStalled = req.query.isStalled === 'true' ? true : req.query.isStalled === 'false' ? false : undefined;
      const repository = req.query.repository as string | undefined;
      const provider = req.query.provider as string | undefined;
      const author = req.query.author as string | undefined;
      const search = req.query.search as string | undefined;
      const archived = req.query.archived === 'true';
      // ai_generated_code: optional page size, clamped to 1..1000 (service default stays 250)
      const rawLimit = Number(req.query.limit);
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : undefined;

      const pullRequests = await IntegrationsService.listPullRequests(orgId, {
        status,
        isStalled,
        repository,
        provider,
        author,
        search,
        limit,
        archived,
      });
      return sendSuccess(res, { pullRequests });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to list pull requests', 500);
    }
  }

  /**
   * Archive pull requests (org-wide) so only PRs that need attention stay in the main list
   */
  public static async archivePullRequests(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const parsed = pullRequestIdsSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid pull request ids', 400);
      }

      const result = await IntegrationsService.archivePullRequests(orgId, req.user?.userId ?? null, parsed.data.ids);
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to archive pull requests', 500);
    }
  }

  public static async restorePullRequests(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const parsed = pullRequestIdsSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid pull request ids', 400);
      }

      const result = await IntegrationsService.restorePullRequests(orgId, parsed.data.ids);
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to restore pull requests', 500);
    }
  }

  /**
   * Trigger on-demand PR SLA scan
   */
  public static async triggerPrScan(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const scanResult = await IntegrationsService.triggerPrScan(orgId);
      return sendSuccess(res, scanResult);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to scan pull requests', 500);
    }
  }

  /**
   * List Event Mesh logs
   */
  public static async listEvents(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const take = req.query.take ? parseInt(req.query.take as string, 10) : 50;
      const events = await IntegrationsService.listEvents(orgId, take);
      return sendSuccess(res, { events });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to fetch integration events', 500);
    }
  }

  public static async testIntegration(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const result = await IntegrationsService.testConnection(orgId, req.params.id);
      return sendSuccess(res, result);
    } catch (err: any) {
      console.error('[testIntegration Error]', err);
      const causeMsg = err?.cause?.code || err?.cause?.message;
      const message =
        err?.message === 'fetch failed' && causeMsg
          ? `Connection test failed (${causeMsg})`
          : err?.message || 'Connection test failed';
      return sendError(res, 'BAD_REQUEST', message, 400);
    }
  }

  public static async syncIntegration(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const result = await IntegrationsService.syncIntegration(orgId, req.params.id);
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Sync failed', 400);
    }
  }

  public static async simulateIntegration(req: Request, res: Response) {
    try {
      const orgId = req.headers['x-org-id'] as string;
      if (!orgId) return sendError(res, 'BAD_REQUEST', 'Missing x-org-id header', 400);

      const actorEmail = (req as any).user?.email;
      const result = await IntegrationsService.simulateEvent(orgId, req.params.id, actorEmail);
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Simulation failed', 400);
    }
  }
}
