import { Request, Response } from 'express';
import { AiProviderService } from '../../common/ai/ai-provider.service';
import { VectorMemoryService } from './vector-memory.service';
import { DecisionRagService } from './decision-rag.service';
import { AgendaCopilotService } from './agenda-copilot.service';
import { QbrGeneratorService } from './qbr-generator.service';
import { DailyCoachService } from './daily-coach.service';
import {
  indexDocumentSchema,
  searchVectorSchema,
  askRagSchema,
  generate1on1AgendaSchema,
  update1on1AgendaSchema,
  generateQbrSchema,
  updateAiConfigSchema,
  activateAiProviderSchema,
  testAiConfigSchema,
  dailyCoachSchema,
} from './ai-decision.types';
import { sendSuccess, sendError } from '../../common/response';
import { requireVerifiedOrgIdOrSend } from '../../common/utils/org-scope';
import { AuditService } from '../compliance/audit.service';

export class AiDecisionController {
  /**
   * Index document into Semantic Vector Memory
   */
  public static async indexDocument(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = indexDocumentSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      // ai_generated_code: meetings stay private, and private memory of another member cannot be replaced
      const userId = req.user!.userId;
      if (parsed.data.entityId && (await VectorMemoryService.isPrivateToOther(orgId, parsed.data, userId))) {
        return sendError(res, 'FORBIDDEN', 'This record belongs to another member.', 403);
      }
      const doc = await VectorMemoryService.indexDocument(orgId, {
        ...parsed.data,
        ...(parsed.data.entityType === 'MEETING' ? { visibility: 'PERSONAL', ownerUserId: userId } : {}),
      });
      return sendSuccess(res, doc, undefined, 201);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to index document', 400);
    }
  }

  /**
   * Search Vector Memory using Cosine Similarity
   */
  public static async searchVector(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = searchVectorSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const results = await VectorMemoryService.search(
        orgId,
        parsed.data.query,
        parsed.data.limit,
        parsed.data.minSimilarity,
        parsed.data.entityType,
        req.user?.userId
      );
      return sendSuccess(res, { results });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Vector search failed', 500);
    }
  }

  /**
   * Synchronize core database entities into Semantic Vector Memory
   */
  public static async syncCoreEntities(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const indexedCount = await VectorMemoryService.syncCoreEntities(orgId);
      return sendSuccess(res, { indexedCount, message: `Successfully synchronized ${indexedCount} entities into vector memory.` });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Sync failed', 500);
    }
  }

  /**
   * Ask the Architecture Decision RAG Assistant
   */
  public static async askRag(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = askRagSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid question', 400);
      }

      const answer = await DecisionRagService.ask(orgId, parsed.data, (req as any).user?.userId);
      return sendSuccess(res, answer);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'RAG reasoning failed', 500);
    }
  }

  /**
   * Generate 1-on-1 Agenda Copilot
   */
  public static async generate1on1Agenda(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const leadId = (req as any).user?.userId;
      if (!leadId) return sendError(res, 'UNAUTHORIZED', 'Authentication required.', 401);

      const parsed = generate1on1AgendaSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const agenda = await AgendaCopilotService.generateAgenda(orgId, leadId, parsed.data);
      return sendSuccess(res, agenda, undefined, 201);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to generate 1-on-1 agenda', 400);
    }
  }

  /**
   * List 1-on-1 Agendas
   */
  public static async list1on1Agendas(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const leadId = (req as any).user?.userId;
      if (!leadId) return sendError(res, 'UNAUTHORIZED', 'Authentication required.', 401);

      const agendas = await AgendaCopilotService.listAgendas(orgId, leadId);
      return sendSuccess(res, { agendas });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to list agendas', 500);
    }
  }

  /**
   * Update 1-on-1 Agenda
   */
  public static async update1on1Agenda(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const leadId = (req as any).user?.userId;
      if (!orgId || !leadId) return sendError(res, 'FORBIDDEN', 'Verified organization context required', 403);
      const { id } = req.params;
      const parsed = update1on1AgendaSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const updated = await AgendaCopilotService.updateAgenda(orgId, leadId, id, parsed.data);
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to update agenda', 400);
    }
  }

  /**
   * Generate Quarterly Executive Retro & QBR
   */
  public static async generateQbr(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const userId = (req as any).user?.userId;
      if (!userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required.', 401);

      const parsed = generateQbrSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const qbr = await QbrGeneratorService.generate(orgId, userId, parsed.data);
      return sendSuccess(res, qbr, undefined, 201);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to generate QBR report', 400);
    }
  }

  /**
   * List Quarterly Reviews
   */
  public static async listQbrs(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const reviews = await QbrGeneratorService.list(orgId);
      return sendSuccess(res, { reviews });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to list reviews', 500);
    }
  }

  /**
   * Get QBR by Quarter
   */
  public static async getQbrByQuarter(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const { quarter } = req.params;

      const review = await QbrGeneratorService.getByQuarter(orgId, quarter);
      if (!review) return sendError(res, 'NOT_FOUND', `No review found for quarter ${quarter}`, 404);

      return sendSuccess(res, review);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to get review', 500);
    }
  }

  /**
   * Get Multi-Provider AI configuration status for the tenant
   */
  public static async getConfig(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const status = await AiProviderService.getOrgConfigStatus(orgId);
      return sendSuccess(res, status);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to load AI configuration', 500);
    }
  }

  /**
   * Save encrypted AI provider API key & model for the tenant
   */
  public static async updateConfig(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = updateAiConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid AI configuration', 400);
      }

      const status = await AiProviderService.saveOrgConfig(orgId, parsed.data);
      await AuditService.logSafe({
        orgId,
        userId: req.user?.userId,
        action: 'AI_PROVIDER_CONFIG_UPDATED',
        entityType: 'OrganizationAiConfig',
        payload: { provider: parsed.data.provider, model: parsed.data.model },
      });
      return sendSuccess(res, status);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to save AI configuration', 500);
    }
  }

  /**
   * Activate a configured AI provider for the tenant
   */
  public static async activateProvider(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = activateAiProviderSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid provider', 400);
      }

      const status = await AiProviderService.activateProvider(orgId, parsed.data.provider);
      return sendSuccess(res, status);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to activate provider', 400);
    }
  }

  /**
   * Test live AI provider connection
   */
  public static async testConfig(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = testAiConfigSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid test payload', 400);
      }

      const result = await AiProviderService.testConnection(orgId, parsed.data);
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to test AI connection', 500);
    }
  }

  /**
   * Generate AI Daily Work Coach Brief for the Lead
   */
  public static async generateDailyBrief(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const userId = (req as any).user?.userId;
      if (!userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required.', 401);

      const parsed = dailyCoachSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid focus input', 400);
      }

      const brief = await DailyCoachService.generateDailyBrief(orgId, userId, parsed.data.focusGoal, Boolean(parsed.data.regenerate));
      return sendSuccess(res, brief);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to generate daily work brief', 500);
    }
  }

  public static async getUsage(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const summary = await AiProviderService.getUsageSummary(orgId, Number(req.query.days) || 30);
      return sendSuccess(res, summary);
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to load AI usage', 500);
    }
  }

  public static async updateBudget(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const { prisma } = await import('../../common/prisma');
      const updated = await prisma.organization.update({
        where: { id: orgId },
        data: {
          monthlyAiBudgetUsd: req.body?.monthlyAiBudgetUsd ?? null,
          monthlyAiTokenLimit: req.body?.monthlyAiTokenLimit ?? null,
        },
        select: { monthlyAiBudgetUsd: true, monthlyAiTokenLimit: true },
      });
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to update AI budget', 400);
    }
  }
}
