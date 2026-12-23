import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { sendError, sendSuccess } from '../../common/response';
import { PrReviewApprovalService } from './pr-review-approval.service';
import { PrReviewFollowUpService } from './pr-review-followup.service';
import { PrReviewOrchestratorService } from './pr-review-orchestrator.service';
import { isStaleHeadPure, splitBitbucketDiffByFilePure } from './pr-review-utils';
import { SolutionKnowledgeService } from './solution-knowledge.service';
import { VcsProviderService } from './vcs-provider.service';
import { requireVerifiedOrgIdOrSend } from '../../common/utils/org-scope';
import {
  editCommentSchema,
  linkJiraSchema,
  publishDecisionSchema,
  redactSecrets,
  saveDraftSchema,
  startReviewSchema,
  syncRepoKnowledgeSchema,
  updateFindingSchema,
  updatePolicySchema,
  upsertCommentSchema,
  upsertKnowledgeDocSchema,
} from './pr-review.types';

export function computeVcsCapabilities(provider: string, config: any) {
  if (provider === 'BITBUCKET') {
    const hasBasicUser = Boolean(config?.apiEmail && String(config.apiEmail).trim());
    if (!hasBasicUser) {
      return {
        canApprove: false,
        canRequestChanges: false,
        canComment: true,
        authMode: 'BEARER_ACCESS_TOKEN',
        reason:
          'Bitbucket Username/Email is blank (Bearer Access Token mode). Workspace/Repository Access Tokens can post PR comments, while user-level Approve / Request Changes requires a user Atlassian API Token + Email with write:pullrequest:bitbucket.',
      };
    }
    return {
      canApprove: true,
      canRequestChanges: true,
      canComment: true,
      authMode: 'BASIC_USER_TOKEN',
      reason: 'User credentials configured. Requires write:pullrequest:bitbucket scope for publishing comments and decisions.',
    };
  }
  return {
    canApprove: true,
    canRequestChanges: true,
    canComment: true,
    authMode: 'TOKEN',
    reason: `${provider} review publishing enabled.`,
  };
}

async function loadFullReviewWorkspace(orgId: string, sessionId: string) {
  // Reflect merges/declines done directly on the provider (bounded so a slow provider can't block the page)
  const pending = await prisma.aiPrReviewSession.findFirst({
    where: { id: sessionId, orgId },
    select: { pullRequestWatchId: true },
  });
  if (pending) {
    await Promise.race([
      PrReviewOrchestratorService.refreshExternalPrState(orgId, pending.pullRequestWatchId),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]).catch(() => undefined);
    await Promise.race([
      PrReviewFollowUpService.syncProviderResolution(sessionId),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]).catch(() => undefined);
  }

  const session = await prisma.aiPrReviewSession.findFirst({
    where: { id: sessionId, orgId },
    include: {
      pullRequestWatch: true,
      integration: {
        select: { id: true, name: true, provider: true, externalOrg: true, config: true },
      },
      createdBy: { select: { id: true, displayName: true, email: true } },
      publishedBy: { select: { id: true, displayName: true, email: true } },
      iterations: {
        orderBy: { iterationNumber: 'desc' },
        include: {
          agentExecutions: { orderBy: [{ stageOrder: 'asc' }, { agentName: 'asc' }] },
          criteria: { orderBy: { criterionKey: 'asc' } },
          evidences: { orderBy: { createdAt: 'asc' }, take: 80 },
          testRuns: { orderBy: { createdAt: 'asc' } },
          comments: {
            orderBy: { createdAt: 'asc' },
            include: { author: { select: { id: true, displayName: true, email: true } } },
          },
        },
      },
      findings: {
        orderBy: [{ lastDetectedIteration: 'desc' }, { severity: 'asc' }, { createdAt: 'asc' }],
        include: {
          dismissedBy: { select: { id: true, displayName: true, email: true } },
        },
      },
      decisions: {
        orderBy: { createdAt: 'desc' },
        include: {
          decidedBy: { select: { id: true, displayName: true, email: true } },
        },
      },
      auditLogs: {
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
          actor: { select: { id: true, displayName: true, email: true } },
        },
      },
    },
  });

  if (!session) return null;
  const policy = await PrReviewOrchestratorService.getEffectivePolicy(orgId, session.repository);
  const capabilities = computeVcsCapabilities(session.integration.provider, session.integration.config);
  const { config: _omitConfig, ...safeIntegration } = session.integration as any;

  return {
    session: { ...session, integration: safeIntegration },
    policy,
    capabilities,
  };
}

export class PrReviewController {
  public static async getAnalytics(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const [sessions, iterations, findings, decisions] = await Promise.all([
        prisma.aiPrReviewSession.findMany({ where: { orgId } }),
        prisma.aiPrReviewIteration.findMany({
          where: { session: { orgId } },
          select: { actualCostUsd: true, actualTokens: true, status: true },
        }),
        prisma.aiPrReviewFinding.findMany({
          where: { session: { orgId } },
          select: { severity: true, status: true },
        }),
        prisma.aiPrReviewDecision.findMany({
          where: { session: { orgId }, confirmedByHuman: true },
          select: { action: true, recommendedDecision: true },
        }),
      ]);

      const totalCostUsd = Number(
        iterations.reduce((acc, i) => acc + (i.actualCostUsd || 0), 0).toFixed(4)
      );
      const totalTokens = iterations.reduce((acc, i) => acc + (i.actualTokens || 0), 0);
      const activeFindings = findings.filter((f) =>
        ['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED'].includes(f.status)
      );
      const agreementCount = decisions.filter(
        (d) => d.action === (d.recommendedDecision as string)
      ).length;

      return sendSuccess(res, {
        totalSessions: sessions.length,
        awaitingHumanApproval: sessions.filter((s) =>
          ['AWAITING_HUMAN_APPROVAL', 'DRAFT_SAVED'].includes(s.status)
        ).length,
        runningSessions: sessions.filter((s) => ['QUEUED', 'RUNNING'].includes(s.status)).length,
        publishedSessions: sessions.filter((s) => s.status === 'PUBLISHED').length,
        totalIterations: iterations.length,
        totalTokens,
        totalCostUsd,
        activeCriticalFindings: activeFindings.filter((f) => f.severity === 'CRITICAL').length,
        activeHighFindings: activeFindings.filter((f) => f.severity === 'HIGH').length,
        humanAgreementRatePercent: decisions.length
          ? Math.round((agreementCount / decisions.length) * 100)
          : 100,
      });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to compute PR review analytics', 500);
    }
  }

  public static async getPolicies(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const repository = (req.query.repository as string) || '*';
      const [policies, effective] = await Promise.all([
        prisma.aiPrReviewPolicy.findMany({ where: { orgId }, orderBy: { repository: 'asc' } }),
        PrReviewOrchestratorService.getEffectivePolicy(orgId, repository),
      ]);
      return sendSuccess(res, { policies, effective });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to load review policies', 500);
    }
  }

  public static async upsertPolicy(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = updatePolicySchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid policy input', 400);
      }

      const data = parsed.data;
      const policy = await prisma.aiPrReviewPolicy.upsert({
        where: { orgId_repository: { orgId, repository: data.repository } },
        create: {
          orgId,
          repository: data.repository,
          reviewDepth: data.reviewDepth || 'STANDARD',
          autoReviewOnWebhook: data.autoReviewOnWebhook ?? true,
          requireJiraIssue: data.requireJiraIssue ?? true,
          blockApprovalOnCritical: data.blockApprovalOnCritical ?? true,
          blockApprovalOnHigh: data.blockApprovalOnHigh ?? true,
          blockApprovalOnUnsatisfiedCriteria: data.blockApprovalOnUnsatisfiedCriteria ?? true,
          blockApprovalOnFailedTests: data.blockApprovalOnFailedTests ?? true,
          enableSandboxTests: data.enableSandboxTests ?? false,
          customInstructions: data.customInstructions || null,
          ...(data.knowledgeBasePaths ? { knowledgeBasePaths: data.knowledgeBasePaths } : {}),
          agentModelOverrides: data.agentModelOverrides ?? undefined,
          routing: data.routing ?? undefined,
          maxDiffBytes: data.maxDiffBytes ?? 180000,
          tokenBudget: data.tokenBudget ?? 60000,
        },
        update: {
          ...(data.reviewDepth !== undefined ? { reviewDepth: data.reviewDepth } : {}),
          ...(data.autoReviewOnWebhook !== undefined ? { autoReviewOnWebhook: data.autoReviewOnWebhook } : {}),
          ...(data.requireJiraIssue !== undefined ? { requireJiraIssue: data.requireJiraIssue } : {}),
          ...(data.blockApprovalOnCritical !== undefined ? { blockApprovalOnCritical: data.blockApprovalOnCritical } : {}),
          ...(data.blockApprovalOnHigh !== undefined ? { blockApprovalOnHigh: data.blockApprovalOnHigh } : {}),
          ...(data.blockApprovalOnUnsatisfiedCriteria !== undefined
            ? { blockApprovalOnUnsatisfiedCriteria: data.blockApprovalOnUnsatisfiedCriteria }
            : {}),
          ...(data.blockApprovalOnFailedTests !== undefined ? { blockApprovalOnFailedTests: data.blockApprovalOnFailedTests } : {}),
          ...(data.enableSandboxTests !== undefined ? { enableSandboxTests: data.enableSandboxTests } : {}),
          ...(data.customInstructions !== undefined ? { customInstructions: data.customInstructions } : {}),
          ...(data.knowledgeBasePaths !== undefined ? { knowledgeBasePaths: data.knowledgeBasePaths } : {}),
          ...(data.agentModelOverrides !== undefined ? { agentModelOverrides: data.agentModelOverrides ?? {} } : {}),
          ...(data.routing !== undefined
            ? { routing: data.routing === null ? Prisma.DbNull : data.routing }
            : {}),
          ...(data.maxDiffBytes !== undefined ? { maxDiffBytes: data.maxDiffBytes } : {}),
          ...(data.tokenBudget !== undefined ? { tokenBudget: data.tokenBudget } : {}),
        },
      });

      return sendSuccess(res, policy);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to save policy', 400);
    }
  }

  public static async listKnowledge(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const repository = (req.query.repository as string) || undefined;
      const docs = await SolutionKnowledgeService.listDocs(orgId, repository);
      return sendSuccess(res, { docs });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to load knowledge base', 400);
    }
  }

  public static async upsertKnowledge(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = upsertKnowledgeDocSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid knowledge doc', 400);
      }

      const docs = await SolutionKnowledgeService.upsertDoc(orgId, req.user?.userId, parsed.data);
      return sendSuccess(res, { docs, count: docs.length }, undefined, 201);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to save knowledge document', 400);
    }
  }

  public static async deleteKnowledge(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      await SolutionKnowledgeService.deleteDoc(orgId, req.params.docId);
      return sendSuccess(res, { deleted: true });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to delete knowledge document', 400);
    }
  }

  public static async syncRepoKnowledge(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = syncRepoKnowledgeSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid sync input', 400);
      }

      const result = await SolutionKnowledgeService.syncRepoDocs({
        orgId,
        integrationId: parsed.data.integrationId,
        repository: parsed.data.repository,
        branch: parsed.data.branch,
        paths: parsed.data.paths,
      });
      return sendSuccess(res, result);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to sync repository docs', 400);
    }
  }

  public static async getByPullRequest(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const prWatch = await prisma.pullRequestWatch.findFirst({
        where: { id: req.params.pullRequestWatchId, orgId },
      });
      if (!prWatch) return sendError(res, 'NOT_FOUND', 'Pull Request not found', 404);

      const session = await PrReviewOrchestratorService.ensureSession(orgId, prWatch, req.user?.userId);
      const workspace = await loadFullReviewWorkspace(orgId, session.id);
      return sendSuccess(res, workspace);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to load PR review workspace', 400);
    }
  }

  public static async startReviewForPr(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = startReviewSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid input', 400);
      }

      const result = await PrReviewOrchestratorService.enqueueReview({
        orgId,
        pullRequestWatchId: req.params.pullRequestWatchId,
        userId: req.user?.userId,
        triggerType: parsed.data.triggerType,
        explicitJiraKeys: parsed.data.jiraKeys,
        reviewDepth: parsed.data.reviewDepth,
      });

      return sendSuccess(res, result, undefined, 202);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to start AI review', 400);
    }
  }

  public static async getSession(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const workspace = await loadFullReviewWorkspace(orgId, req.params.sessionId);
      if (!workspace) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);
      return sendSuccess(res, workspace);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch review session', 400);
    }
  }

  public static async getStatus(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
        include: {
          iterations: {
            orderBy: { iterationNumber: 'desc' },
            take: 1,
            include: {
              agentExecutions: {
                orderBy: [{ stageOrder: 'asc' }, { agentName: 'asc' }],
                select: {
                  agentName: true,
                  stageOrder: true,
                  status: true,
                  model: true,
                  durationMs: true,
                  estimatedCostUsd: true,
                  errorMessage: true,
                },
              },
            },
          },
        },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      return sendSuccess(res, {
        id: session.id,
        status: session.status,
        progressPercent: session.progressPercent,
        currentStage: session.currentStage,
        currentIterationNumber: session.currentIterationNumber,
        lastError: session.lastError,
        recommendedDecision: session.recommendedDecision,
        latestIteration: session.iterations[0] || null,
      });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch status', 400);
    }
  }

  public static async getFindings(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      const findings = await prisma.aiPrReviewFinding.findMany({
        where: { sessionId: session.id },
        orderBy: [{ lastDetectedIteration: 'desc' }, { severity: 'asc' }],
      });
      return sendSuccess(res, { findings });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch findings', 400);
    }
  }

  public static async getDiff(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
        include: { integration: true },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      const prCtx = await VcsProviderService.getPullRequestContext(
        session.integration,
        session.repository,
        session.prNumber,
        240000
      );

      const chunks = splitBitbucketDiffByFilePure(redactSecrets(prCtx.rawDiff));
      const statMap = new Map(prCtx.diffStats.map((s) => [s.filePath, s]));
      const files = chunks.map((c) => {
        const st = statMap.get(c.filePath);
        return {
          filePath: c.filePath,
          status: st?.status || 'modified',
          linesAdded: st?.linesAdded ?? 0,
          linesRemoved: st?.linesRemoved ?? 0,
          diffChunk: c.diffChunk,
        };
      });

      return sendSuccess(res, {
        headCommitSha: prCtx.headCommitSha,
        diffTruncated: prCtx.diffTruncated,
        totalDiffBytes: prCtx.totalDiffBytes,
        files,
      });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch PR diff', 400);
    }
  }

  public static async getCriteria(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
        include: { iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 } },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      const latestId = session.iterations[0]?.id;
      const criteria = latestId
        ? await prisma.aiPrReviewCriterion.findMany({
            where: { iterationId: latestId },
            orderBy: { criterionKey: 'asc' },
          })
        : [];
      return sendSuccess(res, { criteria });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch acceptance criteria', 400);
    }
  }

  public static async getTests(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
        include: { iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 } },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      const latestId = session.iterations[0]?.id;
      const testRuns = latestId
        ? await prisma.aiPrReviewTestRun.findMany({
            where: { iterationId: latestId },
            orderBy: { createdAt: 'asc' },
          })
        : [];
      return sendSuccess(res, { testRuns });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch test runs', 400);
    }
  }

  // Live branch freshness (behind destination / conflicts) for the review workspace
  public static async getBranchStatus(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
        include: { integration: true },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      const freshness = await VcsProviderService.getBranchFreshness(
        session.integration,
        session.repository,
        session.prNumber
      );
      // ai_generated_code: live head is used to warn that the reviewed commit is stale before publish
      let liveHeadCommitSha: string | null = null;
      let livePrState: string | null = null;
      try {
        const liveHead = await VcsProviderService.getPullRequestHeadState(
          session.integration,
          session.repository,
          session.prNumber
        );
        liveHeadCommitSha = liveHead.headCommitSha || null;
        livePrState = liveHead.state || null;
      } catch {
        liveHeadCommitSha = null;
        livePrState = null;
      }
      return sendSuccess(res, {
        ...freshness,
        checkedAt: new Date().toISOString(),
        reviewedHeadCommitSha: session.headCommitSha || null,
        liveHeadCommitSha,
        livePrState,
        headMoved: isStaleHeadPure(session.headCommitSha, liveHeadCommitSha),
      });
    } catch (err: any) {
      return sendError(res, 'INTERNAL_ERROR', err.message || 'Failed to check branch status', 500);
    }
  }

  public static async getHistory(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
        include: {
          iterations: { orderBy: { iterationNumber: 'desc' } },
          decisions: {
            orderBy: { createdAt: 'desc' },
            include: { decidedBy: { select: { id: true, displayName: true, email: true } } },
          },
          auditLogs: {
            orderBy: { createdAt: 'desc' },
            take: 100,
            include: { actor: { select: { id: true, displayName: true, email: true } } },
          },
        },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);
      return sendSuccess(res, {
        iterations: session.iterations,
        decisions: session.decisions,
        auditLogs: session.auditLogs,
      });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to fetch history', 400);
    }
  }

  public static async linkJira(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;

      const parsed = linkJiraSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid Jira keys', 400);
      }

      const session = await prisma.aiPrReviewSession.findFirst({
        where: { id: req.params.sessionId, orgId },
      });
      if (!session) return sendError(res, 'NOT_FOUND', 'Review session not found', 404);

      const normalizedKeys = Array.from(
        new Set(parsed.data.jiraKeys.map((k) => k.trim().toUpperCase()))
      );

      const updated = await prisma.aiPrReviewSession.update({
        where: { id: session.id },
        data: { linkedJiraKeys: normalizedKeys },
      });

      await prisma.aiPrReviewAuditLog.create({
        data: {
          orgId,
          sessionId: session.id,
          actorId: req.user?.userId || null,
          action: 'JIRA_KEYS_LINKED',
          details: { linkedJiraKeys: normalizedKeys },
        },
      });

      if (parsed.data.reRunReview) {
        const queued = await PrReviewOrchestratorService.enqueueReview({
          orgId,
          pullRequestWatchId: session.pullRequestWatchId,
          userId: req.user?.userId,
          triggerType: 'JIRA_LINKED',
          explicitJiraKeys: normalizedKeys,
        });
        return sendSuccess(res, queued, undefined, 202);
      }

      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to link Jira keys', 400);
    }
  }

  public static async updateFinding(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const parsed = updateFindingSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid finding update', 400);
      }

      const updated = await PrReviewApprovalService.updateFinding({
        orgId,
        sessionId: req.params.sessionId,
        findingId: req.params.findingId,
        userId: req.user.userId,
        ...parsed.data,
      });
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to update finding', 400);
    }
  }

  public static async addComment(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const parsed = upsertCommentSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid comment input', 400);
      }

      const comment = await PrReviewApprovalService.addCustomComment({
        orgId,
        sessionId: req.params.sessionId,
        userId: req.user.userId,
        ...parsed.data,
      });
      return sendSuccess(res, comment, undefined, 201);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to add comment', 400);
    }
  }

  public static async editComment(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const parsed = editCommentSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid comment edit', 400);
      }

      const updated = await PrReviewApprovalService.updateComment({
        orgId,
        sessionId: req.params.sessionId,
        commentId: req.params.commentId,
        userId: req.user.userId,
        ...parsed.data,
      });
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to update comment', 400);
    }
  }

  public static async deleteComment(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      await PrReviewApprovalService.deleteComment({
        orgId,
        sessionId: req.params.sessionId,
        commentId: req.params.commentId,
        userId: req.user.userId,
      });
      return sendSuccess(res, { deleted: true });
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to delete comment', 400);
    }
  }

  public static async saveDraft(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const parsed = saveDraftSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid draft input', 400);
      }

      const updated = await PrReviewApprovalService.saveDraft({
        orgId,
        sessionId: req.params.sessionId,
        userId: req.user.userId,
        ...parsed.data,
      });
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to save draft', 400);
    }
  }

  public static async cancelReview(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const updated = await PrReviewApprovalService.cancelPendingReview({
        orgId,
        sessionId: req.params.sessionId,
        userId: req.user.userId,
      });
      return sendSuccess(res, updated);
    } catch (err: any) {
      return sendError(res, 'BAD_REQUEST', err.message || 'Failed to cancel review', 400);
    }
  }

  public static async runSingleAgent(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const { sessionId, agentName } = req.params;
      const iterationId = typeof req.body?.iterationId === 'string' && req.body.iterationId.trim()
        ? req.body.iterationId.trim()
        : undefined;

      const result = await PrReviewOrchestratorService.runSingleAgent({
        orgId,
        userId: req.user.userId,
        sessionId,
        agentName,
        iterationId,
      });

      return sendSuccess(res, result);
    } catch (err: any) {
      const status = err?.statusCode === 409 ? 409 : err?.statusCode === 404 ? 404 : 400;
      const code = status === 409 ? 'CONFLICT' : status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST';
      return sendError(res, code, err.message || 'Failed to run review agent', status);
    }
  }

  public static async publishDecision(req: Request, res: Response) {
    try {
      const orgId = requireVerifiedOrgIdOrSend(req, res);
      if (!orgId) return;
      if (!orgId || !req.user?.userId) return sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);

      const parsed = publishDecisionSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(res, 'VALIDATION_ERROR', parsed.error.errors[0]?.message || 'Invalid publish request', 400);
      }

      const result = await PrReviewApprovalService.publishDecision({
        orgId,
        sessionId: req.params.sessionId,
        userId: req.user.userId,
        action: parsed.data.action,
        confirmed: parsed.data.confirmed,
        generalSummary: parsed.data.generalSummary,
        selectedCommentIds: parsed.data.selectedCommentIds,
        expectedHeadCommitSha: parsed.data.expectedHeadCommitSha,
        allowStaleHead: parsed.data.allowStaleHead,
        acceptIncompleteReview: parsed.data.acceptIncompleteReview,
        idempotencyKey: parsed.data.idempotencyKey,
        notes: parsed.data.notes,
        mergeAfterApprove: parsed.data.mergeAfterApprove,
        mergeStrategy: parsed.data.mergeStrategy,
        deleteSourceBranch: parsed.data.deleteSourceBranch,
        ipAddress: req.ip,
        userAgent: req.get('user-agent') || undefined,
      });

      return sendSuccess(res, result);
    } catch (err: any) {
      const status = err?.statusCode === 409 ? 409 : 400;
      return sendError(res, status === 409 ? 'CONFLICT' : 'BAD_REQUEST', err.message || 'Failed to publish decision', status);
    }
  }
}
