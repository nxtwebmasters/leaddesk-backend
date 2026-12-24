import { AiReviewSessionStatus, Integration, PullRequestWatch } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { NotificationsService } from '../notifications/notifications.service';
import { PrFollowUpLifecycleService } from '../integrations/pr-followup-lifecycle.service';
import { AiReviewAgentsService } from './ai-review-agents.service';
import { ContextIntelligenceService } from './context-intelligence.service';
import { evaluateReviewDecision } from './decision-engine.service';
import { FindingsEngineService } from './findings-engine.service';
import { PrReviewFollowUpService } from './pr-review-followup.service';
import { TestExecutionEngineService } from './test-execution-engine.service';
import { VcsProviderService } from './vcs-provider.service';
import {
  AgentCriterionOutput,
  AgentExecutionResult,
  AgentTestScenarioOutput,
  ReviewAgentName,
  ReviewRoutingConfig,
  redactSecrets,
} from './pr-review.types';
import { JobQueueService } from '../../common/queue/job-queue.service';

// A review without these agents is incomplete and cannot be approved unless explicitly accepted.
const CORE_REVIEW_AGENTS: ReviewAgentName[] = [
  'RequirementsReviewAgent',
  'BusinessLogicReviewAgent',
  'CodeQualityReviewAgent',
  'SecurityReviewAgent',
];

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIdx = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      try {
        const value = await fn(items[idx]);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  });

  await Promise.all(workers);
  return results;
}

export class PrReviewOrchestratorService {
  /**
   * Resolves repository-specific policy or falls back to org default ("*").
   */
  public static async getEffectivePolicy(orgId: string, repository: string) {
    const repoPolicy = await prisma.aiPrReviewPolicy.findUnique({
      where: { orgId_repository: { orgId, repository } },
    });
    if (repoPolicy && repoPolicy.routing) return repoPolicy;

    const orgDefault = await prisma.aiPrReviewPolicy.findUnique({
      where: { orgId_repository: { orgId, repository: '*' } },
    });
    // A repository policy without its own routing inherits the org-wide tier routing
    if (repoPolicy) return { ...repoPolicy, routing: orgDefault?.routing ?? null };
    if (orgDefault) return orgDefault;

    return prisma.aiPrReviewPolicy.create({
      data: {
        orgId,
        repository: '*',
      },
    });
  }

  /**
   * Ensures an AiPrReviewSession row exists for a PullRequestWatch.
   */
  public static async ensureSession(
    orgId: string,
    prWatch: PullRequestWatch,
    userId?: string
  ) {
    let session = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: prWatch.id },
    });

    if (!session) {
      session = await prisma.aiPrReviewSession.create({
        data: {
          orgId,
          integrationId: prWatch.integrationId,
          pullRequestWatchId: prWatch.id,
          repository: prWatch.repository,
          prNumber: prWatch.prNumber,
          status: 'IDLE',
          createdById: userId || null,
        },
      });
    }

    return session;
  }

  /**
   * Queues a background AI Engineering Review iteration and returns immediately.
   */
  public static async enqueueReview(params: {
    orgId: string;
    pullRequestWatchId: string;
    userId?: string;
    triggerType?: 'MANUAL' | 'WEBHOOK' | 'JIRA_LINKED' | 'RE_RUN' | 'FOLLOW_UP';
    explicitJiraKeys?: string[];
    reviewDepth?: 'LIGHT' | 'STANDARD' | 'DEEP';
    headCommitShaHint?: string;
  }) {
    const {
      orgId,
      pullRequestWatchId,
      userId,
      triggerType = 'MANUAL',
      explicitJiraKeys,
      reviewDepth,
      headCommitShaHint,
    } = params;

    const prWatch = await prisma.pullRequestWatch.findFirst({
      where: { id: pullRequestWatchId, orgId },
      include: { integration: true },
    });
    if (!prWatch) {
      throw new Error('Pull Request not found');
    }
    if (!VcsProviderService.isSupportedProvider(prWatch.integration.provider)) {
      throw new Error(`AI PR Review supports Bitbucket, GitHub, and GitLab PRs (found ${prWatch.integration.provider}).`);
    }

    const session = await this.ensureSession(orgId, prWatch, userId);

    if (session.status === 'RUNNING' || session.status === 'QUEUED') {
      return {
        alreadyRunning: true,
        session,
      };
    }

    const mergedJiraKeys = explicitJiraKeys?.length
      ? Array.from(new Set([...session.linkedJiraKeys, ...explicitJiraKeys.map((k) => k.toUpperCase())]))
      : session.linkedJiraKeys;

    const nextIterationNumber = session.currentIterationNumber + 1;

    // Atomic database lease prevents concurrent duplicate runs across multiple backend instances
    const iteration = await prisma.$transaction(async (tx) => {
      const acquired = await tx.aiPrReviewSession.updateMany({
        where: {
          id: session.id,
          status: { notIn: ['QUEUED', 'RUNNING'] },
        },
        data: {
          status: 'QUEUED',
          currentIterationNumber: nextIterationNumber,
          linkedJiraKeys: mergedJiraKeys,
          progressPercent: 5,
          currentStage: 'Queued for Context Retrieval',
          lastError: null,
        },
      });

      if (acquired.count === 0) {
        return null;
      }

      const createdIter = await tx.aiPrReviewIteration.create({
        data: {
          sessionId: session.id,
          iterationNumber: nextIterationNumber,
          triggerType,
          headCommitSha: headCommitShaHint || null,
          status: 'QUEUED',
          progressPercent: 5,
          currentStage: 'Queued for Context Retrieval',
        },
      });

      await tx.aiPrReviewAuditLog.create({
        data: {
          orgId,
          sessionId: session.id,
          iterationId: createdIter.id,
          actorId: userId || null,
          action: 'REVIEW_QUEUED',
          details: { triggerType, iterationNumber: nextIterationNumber, linkedJiraKeys: mergedJiraKeys },
        },
      });

      return createdIter;
    });

    if (!iteration) {
      const fresh = await prisma.aiPrReviewSession.findUnique({ where: { id: session.id } });
      return {
        alreadyRunning: true,
        session: fresh || session,
      };
    }

    await JobQueueService.enqueue({
      orgId,
      type: 'PR_REVIEW_RUN',
      payload: {
        orgId,
        sessionId: session.id,
        iterationId: iteration.id,
        iterationNumber: nextIterationNumber,
        pullRequestWatchId: prWatch.id,
        explicitJiraKeys: mergedJiraKeys,
        reviewDepthOverride: reviewDepth,
        actorId: userId,
      },
      idempotencyKey: `pr_review_run:${iteration.id}`,
    }).catch(() => {
      setImmediate(() => {
        this.executeIteration({
          orgId,
          sessionId: session.id,
          iterationId: iteration.id,
          iterationNumber: nextIterationNumber,
          integration: prWatch.integration,
          prWatch,
          explicitJiraKeys: mergedJiraKeys,
          reviewDepthOverride: reviewDepth,
          actorId: userId,
        })
          .catch((err) => {
            console.error(`[AI PR Review Execution Error] session=${session.id}:`, err);
          });
      });
    });

    const freshSession = await prisma.aiPrReviewSession.findUnique({ where: { id: session.id } });
    return {
      alreadyRunning: false,
      session: freshSession,
      iteration,
    };
  }

  private static async updateProgress(
    sessionId: string,
    iterationId: string,
    progressPercent: number,
    currentStage: string,
    status?: AiReviewSessionStatus
  ) {
    await Promise.all([
      prisma.aiPrReviewSession.update({
        where: { id: sessionId },
        data: {
          progressPercent,
          currentStage,
          ...(status ? { status } : {}),
        },
      }),
      prisma.aiPrReviewIteration.update({
        where: { id: iterationId },
        data: {
          progressPercent,
          currentStage,
          ...(status ? { status } : {}),
        },
      }),
    ]).catch(() => { });
  }

  private static async executeIteration(params: {
    orgId: string;
    sessionId: string;
    iterationId: string;
    iterationNumber: number;
    integration: Integration;
    prWatch: PullRequestWatch;
    explicitJiraKeys: string[];
    reviewDepthOverride?: 'LIGHT' | 'STANDARD' | 'DEEP';
    actorId?: string;
  }) {
    const {
      orgId,
      sessionId,
      iterationId,
      iterationNumber,
      integration,
      prWatch,
      explicitJiraKeys,
      reviewDepthOverride,
      actorId,
    } = params;

    try {
      await prisma.aiPrReviewIteration.update({
        where: { id: iterationId },
        data: { status: 'RUNNING', startedAt: new Date(), progressPercent: 8, currentStage: 'Fetching Bitbucket & Jira Context' },
      });
      await prisma.aiPrReviewSession.update({
        where: { id: sessionId },
        data: { status: 'RUNNING', progressPercent: 8, currentStage: 'Fetching Bitbucket & Jira Context' },
      });

      const policy = await this.getEffectivePolicy(orgId, prWatch.repository);
      const effectiveDepth = reviewDepthOverride || policy.reviewDepth || 'STANDARD';

      // Stage 0: Context Intelligence
      const { context, warnings } = await ContextIntelligenceService.buildContext({
        orgId,
        integration,
        prWatch,
        explicitJiraKeys,
        maxDiffBytes: policy.maxDiffBytes,
        forceRefresh: true,
      });

      const overflowResult = await AiReviewAgentsService.summarizeOverflowDiff(
        orgId,
        context.bitbucket.rawDiff
      );
      if (overflowResult.summary) {
        context.overflowDiffSummary = overflowResult.summary;
      }

      await prisma.aiPrReviewSession.update({
        where: { id: sessionId },
        data: {
          linkedJiraKeys: context.linkedJiraKeys,
          headCommitSha: context.bitbucket.headCommitSha || null,
          sourceBranch: context.bitbucket.sourceBranch || null,
          destinationBranch: context.bitbucket.destinationBranch || null,
          progressPercent: 18,
          currentStage: 'Running Requirements Compliance Agent',
        },
      });

      await prisma.aiPrReviewIteration.update({
        where: { id: iterationId },
        data: {
          headCommitSha: context.bitbucket.headCommitSha || null,
          baseCommitSha: context.bitbucket.baseCommitSha || null,
          hasJiraContext: context.hasJiraContext,
          progressPercent: 18,
          currentStage: 'Running Requirements Compliance Agent',
          contextSnapshotJson: {
            title: context.bitbucket.title,
            author: context.bitbucket.author,
            sourceBranch: context.bitbucket.sourceBranch,
            destinationBranch: context.bitbucket.destinationBranch,
            headCommitSha: context.bitbucket.headCommitSha,
            changedFilesCount: context.bitbucket.changedFiles.length,
            changedFiles: context.bitbucket.changedFiles.slice(0, 50),
            commitsCount: context.bitbucket.commits.length,
            totalDiffBytes: context.bitbucket.totalDiffBytes,
            diffTruncated: context.bitbucket.diffTruncated,
            linkedJiraKeys: context.linkedJiraKeys,
            jiraIssues: context.jiraIssues.map((j) => ({
              key: j.key,
              summary: j.summary,
              issueType: j.issueType,
              status: j.status,
              priority: j.priority,
              browseUrl: j.browseUrl,
              acceptanceCriteriaCount: j.acceptanceCriteria.length,
            })),
            solutionDocs: context.solutionDocs.map((d) => ({
              id: d.id,
              entityType: d.entityType,
              title: d.title,
              excerpt: d.excerpt,
              similarity: d.similarity,
              repository: d.repository,
              sourceRef: d.sourceRef || null,
              pinned: Boolean(d.pinned),
            })),
            standardsSummary: context.standardsSummary,
            warnings,
          },
        },
      });

      // Pre-create all 10 agent execution rows as PENDING
      const agentDefs = AiReviewAgentsService.getAgentDefinitions();
      await prisma.aiPrReviewAgentExecution.createMany({
        data: agentDefs.map((d) => ({
          iterationId,
          agentName: d.name,
          stageOrder: d.stageOrder,
          status: 'PENDING',
        })),
        skipDuplicates: true,
      });

      let accumulatedTokens = overflowResult.tokensUsed || 0;
      const runAndTrackAgent = async (
        agentName: ReviewAgentName,
        extra: { priorCriteria?: AgentCriterionOutput[]; priorFindingsSummary?: string } = {}
      ): Promise<AgentExecutionResult | null> => {
        if (policy.tokenBudget > 0 && accumulatedTokens >= policy.tokenBudget) {
          await prisma.aiPrReviewAgentExecution.update({
            where: { iterationId_agentName: { iterationId, agentName } },
            data: {
              status: 'SKIPPED',
              errorMessage: `Skipped: iteration token budget (${policy.tokenBudget.toLocaleString()} tokens) reached.`,
              completedAt: new Date(),
            },
          });
          return null;
        }

        await prisma.aiPrReviewAgentExecution.update({
          where: { iterationId_agentName: { iterationId, agentName } },
          data: { status: 'RUNNING', startedAt: new Date() },
        });
        try {
          const result = await AiReviewAgentsService.runAgent({
            orgId,
            agentName,
            context,
            reviewDepth: effectiveDepth,
            customInstructions: policy.customInstructions,
            agentModelOverrides: (policy.agentModelOverrides as Record<string, string>) || null,
            routing: (policy.routing as ReviewRoutingConfig | null) || null,
            priorCriteria: extra.priorCriteria,
            priorFindingsSummary: extra.priorFindingsSummary,
          });
          accumulatedTokens += result.promptTokens + result.completionTokens;

          await prisma.aiPrReviewAgentExecution.update({
            where: { iterationId_agentName: { iterationId, agentName } },
            data: {
              status: 'COMPLETED',
              provider: result.provider || null,
              model: result.model || null,
              promptTokens: result.promptTokens,
              completionTokens: result.completionTokens,
              estimatedCostUsd: result.estimatedCostUsd,
              durationMs: result.durationMs,
              attempts: result.attempts ?? 1,
              usedFallback: result.usedFallback ?? false,
              summary: result.assessmentSummary,
              structuredOutput: result as any,
              completedAt: new Date(),
            },
          });
          return result;
        } catch (err: any) {
          await prisma.aiPrReviewAgentExecution.update({
            where: { iterationId_agentName: { iterationId, agentName } },
            data: {
              status: 'FAILED',
              errorMessage: err?.message || 'Agent execution failed',
              completedAt: new Date(),
            },
          });
          throw err;
        }
      };

      const completedAgents: AgentExecutionResult[] = [];

      // Stage 1: Requirements Review Agent (must run before acceptance-criteria verification in Stage 2)
      // A failure here does not stop the review; the agent is recorded as incomplete and blocks approval.
      const reqResult = await runAndTrackAgent('RequirementsReviewAgent').catch(() => null);
      if (reqResult) completedAgents.push(reqResult);

      const extractedCriteria: AgentCriterionOutput[] =
        reqResult?.criteria && reqResult.criteria.length > 0
          ? reqResult.criteria
          : context.jiraIssues.flatMap((j) =>
            j.acceptanceCriteria.map((ac, i) => ({
              jiraIssueKey: j.key,
              criterionKey: `${j.key}-AC-${i + 1}`,
              title: ac.slice(0, 120),
              description: ac,
              status: 'UNVERIFIED' as const,
              isMandatory: true,
              evidenceSummary: 'Extracted from Jira description.',
              reasoning: 'Requires verification against implementation.',
              mappedFiles: [],
            }))
          );

      // Persist criteria
      const persistedCriteria = [];
      for (const c of extractedCriteria) {
        const createdCrit = await prisma.aiPrReviewCriterion.create({
          data: {
            sessionId,
            iterationId,
            jiraIssueKey: c.jiraIssueKey || null,
            criterionKey: c.criterionKey,
            title: c.title,
            description: c.description,
            status: c.status,
            isMandatory: c.isMandatory,
            evidenceSummary: c.evidenceSummary || null,
            reasoning: c.reasoning || null,
            mappedFiles: c.mappedFiles || [],
          },
        });
        persistedCriteria.push(createdCrit);
      }

      // Stage 2: Domain & Engineering Agents (bounded concurrency)
      await this.updateProgress(sessionId, iterationId, 34, 'Running Domain, Architecture & Security Agents');

      const stage2Agents: ReviewAgentName[] = [
        'FunctionalReviewAgent',
        'BusinessLogicReviewAgent',
        'CodeQualityReviewAgent',
        'ArchitectureReviewAgent',
        'SecurityReviewAgent',
        'DatabaseReviewAgent',
        'ApiContractReviewAgent',
      ];

      const stage2Settled = await runWithConcurrency(stage2Agents, 3, (name) =>
        runAndTrackAgent(name, { priorCriteria: extractedCriteria })
      );

      for (const s of stage2Settled) {
        if (s.status === 'fulfilled' && s.value) completedAgents.push(s.value);
      }

      if (completedAgents.length === 0) {
        throw new Error('All review agents failed. Check your AI provider configuration and API quota.');
      }

      // Stage 3: QA & Regression Agents (dependent on Stage 1 + Stage 2)
      await this.updateProgress(sessionId, iterationId, 72, 'Running QA & Regression Analysis Agents');
      const stage2Summary = completedAgents
        .map((a) => `${a.agentName} [${a.riskLevel}]: ${a.assessmentSummary}`)
        .join('\n');

      const stage3Settled = await runWithConcurrency<ReviewAgentName, AgentExecutionResult | null>(
        ['QaTestingAgent', 'RegressionAnalysisAgent'],
        2,
        (name) =>
          runAndTrackAgent(name, {
            priorCriteria: extractedCriteria,
            priorFindingsSummary: stage2Summary,
          })
      );

      for (const s of stage3Settled) {
        if (s.status === 'fulfilled' && s.value) completedAgents.push(s.value);
      }

      // Core agents that failed (after retries and fallbacks) or were skipped by the token budget
      const incompleteAgents = CORE_REVIEW_AGENTS.filter(
        (name) => !completedAgents.some((a) => a.agentName === name)
      );
      await prisma.aiPrReviewIteration.update({
        where: { id: iterationId },
        data: { incompleteAgents },
      });

      // Stage 4: Automated Test Execution Engine
      await this.updateProgress(sessionId, iterationId, 82, 'Evaluating Automated Test Execution');
      const generatedScenarios: AgentTestScenarioOutput[] = completedAgents.flatMap(
        (a) => a.testScenarios || []
      );
      const testRuns = await TestExecutionEngineService.executeAndRecordTests({
        iterationId,
        integration,
        context,
        generatedScenarios,
      });

      // Stage 5: Findings Consolidation & Proposed Comments
      await this.updateProgress(sessionId, iterationId, 90, 'Consolidating Findings & Preparing Review Proposal');
      const publishedCommentCount = await prisma.aiPrReviewComment.count({
        where: { sessionId, isPublished: true },
      });
      const isFollowUp = publishedCommentCount > 0;
      const { findings: currentFindings, stats: findingStats } =
        await FindingsEngineService.reconcileAndPersistFindings({
          orgId,
          sessionId,
          iterationId,
          iterationNumber,
          changedFilesInIteration: context.bitbucket.changedFiles,
          rawDiff: context.bitbucket.rawDiff,
          agentResults: completedAgents,
          followUp: isFollowUp,
        });
      const followUpSummary = isFollowUp
        ? await PrReviewFollowUpService.verifyPublishedComments({
            orgId,
            sessionId,
            iterationNumber,
            headCommitSha: context.bitbucket.headCommitSha,
            changedFiles: context.bitbucket.changedFiles,
            rawDiff: context.bitbucket.rawDiff,
            rediscoveredFindingIds: new Set(currentFindings.map((finding) => finding.id)),
          })
        : null;

      // Load all session findings for full decision evaluation
      const allSessionFindings = await prisma.aiPrReviewFinding.findMany({
        where: { sessionId },
      });

      // Create evidence entries for top findings and cited Solution KB docs
      for (const doc of context.solutionDocs.slice(0, 6)) {
        await prisma.aiPrReviewEvidence.create({
          data: {
            iterationId,
            sourceType: 'SOLUTION_KB',
            sourceRef: `${doc.entityType}: ${doc.title}`,
            excerpt: redactSecrets(doc.excerpt).slice(0, 1500),
          },
        });
      }

      for (const f of currentFindings.slice(0, 40)) {
        await prisma.aiPrReviewEvidence.create({
          data: {
            iterationId,
            findingId: f.id,
            sourceType: f.filePath ? 'DIFF' : 'COMMIT',
            sourceRef: f.filePath ? `${f.filePath}${f.lineStart ? `:${f.lineStart}` : ''}` : context.bitbucket.headCommitSha || 'PR',
            excerpt: redactSecrets(f.evidence).slice(0, 3000),
          },
        });
      }

      // Generate proposed Bitbucket inline/general comments for active findings (avoiding duplicate comments already published for the same finding)
      const alreadyPublishedForFinding = new Set(
        (
          await prisma.aiPrReviewComment.findMany({
            where: { sessionId, isPublished: true, findingId: { not: null } },
            select: { findingId: true },
          })
        )
          .map((c) => c.findingId)
          .filter(Boolean)
      );

      for (const f of currentFindings) {
        if (!['OPEN', 'REOPENED'].includes(f.status)) continue;
        if (alreadyPublishedForFinding.has(f.id)) continue;
        const body =
          f.suggestedComment ||
          `**[${f.severity}] ${f.title}**\n\n${f.description}${f.recommendedCorrection ? `\n\n**Suggested fix:** ${f.recommendedCorrection}` : ''}`;

        await prisma.aiPrReviewComment.create({
          data: {
            sessionId,
            iterationId,
            findingId: f.id,
            commentType: f.filePath ? 'INLINE' : 'GENERAL',
            filePath: f.filePath || null,
            lineNumber: f.lineStart || null,
            originalBody: body,
            editedBody: body,
            isSelected: ['CRITICAL', 'HIGH', 'MEDIUM'].includes(f.severity),
            isCustom: false,
            isPublished: false,
          },
        });
      }

      // Stage 6: Policy Decision Recommendation & Executive Summary
      const decisionEval = evaluateReviewDecision({
        policy: {
          requireJiraIssue: policy.requireJiraIssue,
          blockApprovalOnCritical: policy.blockApprovalOnCritical,
          blockApprovalOnHigh: policy.blockApprovalOnHigh,
          blockApprovalOnUnsatisfiedCriteria: policy.blockApprovalOnUnsatisfiedCriteria,
          blockApprovalOnFailedTests: policy.blockApprovalOnFailedTests,
        },
        hasJiraContext: context.hasJiraContext,
        findings: allSessionFindings,
        criteria: persistedCriteria,
        testRuns,
        incompleteAgents,
      });

      const counts = FindingsEngineService.summarizeCounts(allSessionFindings);
      const criteriaSummary = {
        satisfied: persistedCriteria.filter((c) => c.status === 'SATISFIED').length,
        partial: persistedCriteria.filter((c) => c.status === 'PARTIALLY_SATISFIED').length,
        unsatisfied: persistedCriteria.filter((c) => c.status === 'NOT_SATISFIED').length,
        unverified: persistedCriteria.filter((c) => c.status === 'UNVERIFIED').length,
      };
      const executedCount = testRuns.filter((t) => ['PASSED', 'FAILED', 'TIMED_OUT', 'ERROR'].includes(t.status)).length;
      const generatedCount = testRuns.filter((t) => t.status === 'GENERATED').length;
      const testSummaryText = `${executedCount} executed, ${generatedCount} AI-generated scenarios/specs.`;

      const synthesis = await AiReviewAgentsService.synthesizeExecutiveSummary({
        orgId,
        context,
        agentResults: completedAgents,
        consolidatedFindingsCount: counts,
        criteriaSummary,
        testSummaryText,
        recommendedDecision: decisionEval.recommendation,
      });

      const agentMap = new Map(completedAgents.map((a) => [a.agentName, a]));
      const totalPromptTokens =
        completedAgents.reduce((acc, a) => acc + a.promptTokens, 0) + synthesis.promptTokens;
      const totalCompletionTokens =
        completedAgents.reduce((acc, a) => acc + a.completionTokens, 0) + synthesis.completionTokens;
      const totalCostUsd = Number(
        (
          completedAgents.reduce((acc, a) => acc + a.estimatedCostUsd, 0) + synthesis.estimatedCostUsd
        ).toFixed(6)
      );

      const assessmentsJson = {
        requirements: agentMap.get('RequirementsReviewAgent')?.assessmentSummary || null,
        functional: agentMap.get('FunctionalReviewAgent')?.assessmentSummary || null,
        businessLogic: agentMap.get('BusinessLogicReviewAgent')?.assessmentSummary || null,
        codeQuality: agentMap.get('CodeQualityReviewAgent')?.assessmentSummary || null,
        architecture: agentMap.get('ArchitectureReviewAgent')?.assessmentSummary || null,
        security: agentMap.get('SecurityReviewAgent')?.assessmentSummary || null,
        database: agentMap.get('DatabaseReviewAgent')?.assessmentSummary || null,
        apiContract: agentMap.get('ApiContractReviewAgent')?.assessmentSummary || null,
        qaTesting: agentMap.get('QaTestingAgent')?.assessmentSummary || null,
        regression: {
          summary: agentMap.get('RegressionAnalysisAgent')?.assessmentSummary || null,
          impactedAreas: agentMap.get('RegressionAnalysisAgent')?.impactedAreas || [],
        },
        decisionReasons: decisionEval.reasons,
        blockingReasons: decisionEval.blockingReasons,
        recommendedActions: synthesis.recommendedActions,
        findingDelta: findingStats,
        followUp: followUpSummary,
      };

      const defaultGeneralReviewComment = [
        `### Nxt Work Suite AI Engineering Review (Iteration #${iterationNumber})`,
        `**Recommendation:** \`${decisionEval.recommendation}\``,
        '',
        synthesis.executiveSummary,
        '',
        `**Findings Summary:** ${counts.critical} Critical · ${counts.high} High · ${counts.medium} Medium · ${counts.low} Low`,
        context.linkedJiraKeys.length
          ? `**Linked Jira:** ${context.linkedJiraKeys.join(', ')}`
          : '**Jira Context:** None linked (limited-context review)',
      ].join('\n');

      await prisma.$transaction([
        prisma.aiPrReviewIteration.update({
          where: { id: iterationId },
          data: {
            status: 'AWAITING_HUMAN_APPROVAL',
            progressPercent: 100,
            currentStage: 'Awaiting Human Review & Approval',
            executiveSummary: synthesis.executiveSummary,
            assessmentsJson: assessmentsJson as any,
            recommendedDecision: decisionEval.recommendation,
            estimatedTokens: totalPromptTokens + totalCompletionTokens,
            estimatedCostUsd: totalCostUsd,
            actualTokens: totalPromptTokens + totalCompletionTokens,
            actualCostUsd: totalCostUsd,
            completedAt: new Date(),
          },
        }),
        prisma.aiPrReviewSession.update({
          where: { id: sessionId },
          data: {
            status: 'AWAITING_HUMAN_APPROVAL',
            progressPercent: 100,
            currentStage: 'Awaiting Human Review & Approval',
            recommendedDecision: decisionEval.recommendation,
            draftSummary: defaultGeneralReviewComment,
            lastError: null,
          },
        }),
        prisma.aiPrReviewAuditLog.create({
          data: {
            orgId,
            sessionId,
            iterationId,
            actorId: actorId || null,
            action: 'ITERATION_COMPLETED',
            details: {
              iterationNumber,
              recommendedDecision: decisionEval.recommendation,
              counts,
              estimatedCostUsd: totalCostUsd,
            },
          },
        }),
      ]);

      await JobQueueService.enqueue({
        orgId,
        type: 'VECTOR_INDEX',
        payload: {
          orgId,
          entityType: 'REPO_DOC',
          entityId: sessionId,
          title: `PR review summary: ${prWatch.title}`,
          content: synthesis.executiveSummary,
          visibility: 'ORG',
        },
        idempotencyKey: `vector_index:pr_review:${iterationId}`,
      }).catch(() => {});

      // The PR may have been merged/closed on the provider while this review was running
      const livePrWatch = await prisma.pullRequestWatch.findUnique({
        where: { id: prWatch.id },
        select: { status: true },
      });
      if (livePrWatch && (livePrWatch.status === 'MERGED' || livePrWatch.status === 'CLOSED')) {
        await this.closeOutSessionForClosedPr(prWatch.id, livePrWatch.status);
        return;
      }

      // Notify org leads that AI review proposal is ready for human approval
      const ownerMembership = await prisma.orgMembership.findFirst({
        where: { orgId, isActive: true, role: { in: ['OWNER', 'ORG_ADMIN'] } },
        select: { userId: true },
      });
      const notifyUserId = actorId || ownerMembership?.userId;
      if (notifyUserId) {
        await NotificationsService.sendToUser(notifyUserId, {
          title: `🤖 AI PR Review Ready: ${prWatch.repository} #${prWatch.prNumber}`,
          body: `Recommendation: ${decisionEval.recommendation} (${counts.critical} Critical, ${counts.high} High). Human approval required before publishing.`,
          type: 'GENERAL',
          actionUrl: `/integrations/pr-reviews/${prWatch.id}`,
          urgent: counts.critical > 0 || counts.high > 0,
        }).catch(() => { });
      }
    } catch (err: any) {
      const errMsg = err?.message || 'AI review execution failed';
      await Promise.all([
        prisma.aiPrReviewIteration.update({
          where: { id: iterationId },
          data: {
            status: 'FAILED',
            currentStage: 'Failed',
            errorMessage: errMsg,
            completedAt: new Date(),
          },
        }),
        prisma.aiPrReviewSession.update({
          where: { id: sessionId },
          data: {
            status: 'FAILED',
            currentStage: 'Failed',
            lastError: errMsg,
          },
        }),
        prisma.aiPrReviewAuditLog.create({
          data: {
            orgId,
            sessionId,
            iterationId,
            actorId: actorId || null,
            action: 'ITERATION_FAILED',
            details: { error: errMsg },
          },
        }),
      ]).catch(() => { });
    }
  }

  /**
   * Closes out a review that was still waiting for a human decision when the PR/MR was
   * merged or closed on the provider (e.g. approved + merged directly in Bitbucket).
   * The review findings/history are kept; only the pending-approval state is cleared.
   */
  public static async closeOutSessionForClosedPr(
    prWatchId: string,
    outcome: 'MERGED' | 'CLOSED'
  ): Promise<boolean> {
    const pendingStatuses = ['AWAITING_HUMAN_APPROVAL', 'DRAFT_SAVED'];
    const session = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: prWatchId },
      include: { iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 } },
    });
    if (!session || !pendingStatuses.includes(session.status)) return false;

    const stage =
      outcome === 'MERGED'
        ? 'PR merged on the provider before a decision was published'
        : 'PR closed on the provider before a decision was published';
    const latest = session.iterations[0];

    await prisma.$transaction(async (tx) => {
      await tx.aiPrReviewSession.update({
        where: { id: session.id },
        data: { status: 'CANCELLED', currentStage: stage },
      });
      if (latest && pendingStatuses.includes(latest.status)) {
        await tx.aiPrReviewIteration.update({
          where: { id: latest.id },
          data: { status: 'CANCELLED', currentStage: stage },
        });
      }
      await tx.aiPrReviewAuditLog.create({
        data: {
          orgId: session.orgId,
          sessionId: session.id,
          iterationId: latest?.id || null,
          actorId: null,
          action: 'PR_CLOSED_EXTERNALLY',
          details: { outcome, previousStatus: session.status },
        },
      });
    });
    return true;
  }

  /**
   * Live-checks the PR on the provider and, if it was merged/closed outside Nxt Work Suite,
   * syncs the local PullRequestWatch and closes out any pending review. Throttled per PR.
   */
  private static readonly EXTERNAL_STATE_CHECKED_AT = new Map<string, number>();

  public static async refreshExternalPrState(
    orgId: string,
    prWatchId: string,
    options?: { force?: boolean }
  ): Promise<'OPEN' | 'MERGED' | 'CLOSED' | 'UNKNOWN'> {
    const watch = await prisma.pullRequestWatch.findFirst({
      where: { id: prWatchId, orgId },
      include: { integration: true },
    });
    if (!watch) return 'UNKNOWN';

    if (watch.status === 'MERGED' || watch.status === 'CLOSED') {
      await this.closeOutSessionForClosedPr(watch.id, watch.status);
      return watch.status;
    }
    if (!VcsProviderService.isSupportedProvider(watch.integration.provider)) return 'UNKNOWN';

    const lastChecked = this.EXTERNAL_STATE_CHECKED_AT.get(watch.id) || 0;
    if (!options?.force && Date.now() - lastChecked < 60_000) return 'OPEN';
    this.EXTERNAL_STATE_CHECKED_AT.set(watch.id, Date.now());

    let liveState: string;
    try {
      const live = await VcsProviderService.getPullRequestHeadState(
        watch.integration,
        watch.repository,
        watch.prNumber
      );
      liveState = String(live.state || '').toUpperCase();
    } catch {
      return 'UNKNOWN';
    }

    const next: 'MERGED' | 'CLOSED' | null =
      liveState === 'MERGED'
        ? 'MERGED'
        : ['DECLINED', 'SUPERSEDED', 'CLOSED'].includes(liveState)
          ? 'CLOSED'
          : null;
    if (!next) return 'OPEN';

    const now = new Date();
    await prisma.pullRequestWatch.update({
      where: { id: watch.id },
      data: {
        status: next,
        closedAt: watch.closedAt || now,
        mergedAt: next === 'MERGED' ? watch.mergedAt || now : null,
        isStalled: false,
        lastActivityAt: now,
      },
    });
    await this.closeOutSessionForClosedPr(watch.id, next);
    await PrFollowUpLifecycleService.resolveForPr(watch.id, next).catch(() => 0);
    return next;
  }

  /**
   * Resolves who should hear about developer activity on a reviewed PR: the reviewer who published
   * the review, else the session creator, else an org owner/admin.
   */
  private static async resolveReviewerUserId(session: {
    orgId: string;
    publishedById: string | null;
    createdById: string | null;
  }): Promise<string | null> {
    if (session.publishedById) return session.publishedById;
    if (session.createdById) return session.createdById;
    const owner = await prisma.orgMembership.findFirst({
      where: { orgId: session.orgId, isActive: true, role: { in: ['OWNER', 'ORG_ADMIN'] } },
      select: { userId: true },
    });
    return owner?.userId || null;
  }

  /**
   * When the developer pushes new commits to an OPEN PR whose review was already published,
   * tell the reviewer. A follow-up review is queued separately when webhook auto-review is on.
   * Idempotent per commit, because both the webhook and the pull sync can report the same push.
   */
  public static async notifyPrUpdatedAfterReview(params: {
    prWatchId: string;
    headCommitSha?: string | null;
  }): Promise<boolean> {
    const headCommitSha = (params.headCommitSha || '').toLowerCase();
    if (!headCommitSha) return false;

    const session = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: params.prWatchId },
      include: { pullRequestWatch: true, integration: true },
    });
    if (!session || session.status !== 'PUBLISHED' || !session.headCommitSha) return false;
    if (session.pullRequestWatch.status !== 'OPEN') return false;

    // Providers may report abbreviated hashes (e.g. 12 chars), so compare by prefix
    const reviewedSha = session.headCommitSha.toLowerCase();
    if (reviewedSha.startsWith(headCommitSha) || headCommitSha.startsWith(reviewedSha)) return false;

    const shortSha = headCommitSha.slice(0, 12);
    const alreadyReported = await prisma.aiPrReviewAuditLog.findFirst({
      where: {
        sessionId: session.id,
        action: 'PR_UPDATED_AFTER_REVIEW',
        details: { path: ['shortSha'], equals: shortSha },
      },
      select: { id: true },
    });
    if (alreadyReported) return false;

    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: session.orgId,
        sessionId: session.id,
        actorId: null,
        action: 'PR_UPDATED_AFTER_REVIEW',
        details: {
          shortSha,
          reviewedCommitSha: session.headCommitSha,
          humanDecision: session.humanDecision,
        },
      },
    });

    // Say what changed: the commits pushed since the reviewed head (generic text if the provider can't answer)
    const newCommits = await VcsProviderService.listCommitsBetween(
      session.integration,
      session.repository,
      headCommitSha,
      reviewedSha,
      5
    ).catch(() => null);
    const changeSummary = newCommits?.length
      ? `${newCommits.length} new commit(s): ${newCommits
          .map((c) => `"${c.message.split('\n')[0].slice(0, 90)}" (${c.author || 'unknown'})`)
          .join('; ')}.`
      : `New commits pushed (${shortSha.slice(0, 8)}).`;

    const reviewerId = await this.resolveReviewerUserId(session);
    if (reviewerId) {
      const policy = await this.getEffectivePolicy(session.orgId, session.repository);
      const afterChangeRequest = session.humanDecision === 'REQUEST_CHANGES';
      const followUpQueued = policy.autoReviewOnWebhook;
      await NotificationsService.sendToUser(reviewerId, {
        title: `New commits on reviewed PR: ${session.repository} #${session.prNumber}`,
        body: `${changeSummary} ${
          followUpQueued
            ? 'A follow-up AI review was queued to verify the fixes.'
            : afterChangeRequest
              ? 'Re-run the AI review to verify the fixes.'
              : 'Re-run the AI review before approving or merging.'
        }`,
        type: 'GENERAL',
        actionUrl: `/integrations/pr-reviews/${params.prWatchId}`,
      }).catch(() => { });
    }
    return true;
  }

  /**
   * Notify-only: the developer marked one of Nxt Work Suite's published review comments as resolved on
   * the provider. Further resolutions within 10 minutes are logged without another alert.
   */
  public static async notifyReviewCommentResolution(params: {
    prWatchId: string;
    commentId?: string | number | null;
    resolved: boolean;
    resolvedBy?: string | null;
  }): Promise<boolean> {
    if (!params.resolved) {
      return PrReviewFollowUpService.recordProviderClaim({
        prWatchId: params.prWatchId,
        commentId: params.commentId,
        resolved: false,
        resolvedBy: params.resolvedBy,
      });
    }
    return this.notifyReviewCommentResolved({
      prWatchId: params.prWatchId,
      commentId: params.commentId,
      resolvedBy: params.resolvedBy,
    });
  }

  public static async notifyReviewCommentResolved(params: {
    prWatchId: string;
    commentId?: string | number | null;
    resolvedBy?: string | null;
  }): Promise<boolean> {
    if (params.commentId === undefined || params.commentId === null) return false;

    const session = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: params.prWatchId },
      include: { pullRequestWatch: true },
    });
    if (!session || session.pullRequestWatch.status !== 'OPEN') return false;

    const recorded = await PrReviewFollowUpService.recordProviderClaim({
      prWatchId: params.prWatchId,
      commentId: params.commentId,
      resolved: true,
      resolvedBy: params.resolvedBy,
    });
    if (!recorded) return false;

    const comment = await prisma.aiPrReviewComment.findFirst({
      where: { sessionId: session.id, bitbucketCommentId: String(params.commentId) },
      select: { filePath: true, lineNumber: true, editedBody: true },
    });
    if (!comment) return false; // not one of Nxt Work Suite's published comments

    const recentlyNotified = await prisma.aiPrReviewAuditLog.findFirst({
      where: {
        sessionId: session.id,
        action: 'REVIEW_COMMENT_RESOLVED_BY_DEV',
        createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) },
      },
      select: { id: true },
    });

    const location = comment.filePath
      ? `${comment.filePath}${comment.lineNumber ? `:${comment.lineNumber}` : ''}`
      : null;
    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: session.orgId,
        sessionId: session.id,
        actorId: null,
        action: 'REVIEW_COMMENT_RESOLVED_BY_DEV',
        details: { commentId: String(params.commentId), location },
      },
    });
    if (recentlyNotified) return true;

    const reviewerId = await this.resolveReviewerUserId(session);
    if (reviewerId) {
      await NotificationsService.sendToUser(reviewerId, {
        title: `Review comment resolved: ${session.repository} #${session.prNumber}`,
        body: `${location ? `On ${location}` : 'On a general comment'}, the developer marked this review comment resolved: "${comment.editedBody.replace(/\s+/g, ' ').slice(0, 200)}"`,
        type: 'GENERAL',
        actionUrl: `/integrations/pr-reviews/${params.prWatchId}`,
      }).catch(() => { });
    }
    return true;
  }

  /**
   * Webhook hook: triggers a new AI review iteration when a PR/MR is opened or updated
   * with a new commit SHA (idempotent per commit SHA).
   */
  public static async handleBitbucketWebhookTrigger(params: {
    orgId: string;
    prWatchId: string;
    eventType: string;
    headCommitSha?: string | null;
  }) {
    const { orgId, prWatchId, eventType, headCommitSha } = params;
    const supportedEvents = [
      'pullrequest:created',
      'pullrequest:updated',
      'pull_request:opened',
      'pull_request:synchronize',
      'pull_request:reopened',
      'merge_request:open',
      'merge_request:update',
    ];
    if (!supportedEvents.includes(eventType)) return;

    const prWatch = await prisma.pullRequestWatch.findUnique({ where: { id: prWatchId } });
    if (!prWatch || prWatch.status !== 'OPEN') return;

    const policy = await this.getEffectivePolicy(orgId, prWatch.repository);
    if (!policy.autoReviewOnWebhook) return;

    const existingSession = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: prWatchId },
    });

    const publishedFollowUp =
      existingSession?.status === 'PUBLISHED' && existingSession.currentIterationNumber > 0;

    if (
      existingSession &&
      headCommitSha &&
      existingSession.headCommitSha &&
      existingSession.currentIterationNumber > 0 &&
      (existingSession.headCommitSha === headCommitSha ||
        existingSession.headCommitSha.toLowerCase().startsWith(headCommitSha.toLowerCase()) ||
        headCommitSha.toLowerCase().startsWith(existingSession.headCommitSha.toLowerCase()))
    ) {
      // Duplicate webhook / unchanged commit SHA
      return;
    }

    if (publishedFollowUp && !headCommitSha) return;

    await this.enqueueReview({
      orgId,
      pullRequestWatchId: prWatchId,
      triggerType: publishedFollowUp ? 'FOLLOW_UP' : 'WEBHOOK',
      headCommitShaHint: headCommitSha || undefined,
    }).catch((err) => {
      console.warn(`[Webhook Auto-Review Skipped] ${prWatch.repository}#${prWatch.prNumber}: ${err.message}`);
    });
  }

  /**
   * Manually executes a single specialized review agent on an existing iteration,
   * bypassing the automatic iteration token budget and re-evaluating merge readiness.
   */
  public static async runSingleAgent(params: {
    orgId: string;
    userId: string;
    sessionId: string;
    agentName: string;
    iterationId?: string;
  }) {
    const { orgId, userId, sessionId, agentName, iterationId } = params;

    const agentDefs = AiReviewAgentsService.getAgentDefinitions();
    const matchedDef = agentDefs.find((d) => d.name === agentName);
    if (!matchedDef) {
      throw new Error(`Unknown review agent: ${agentName}`);
    }
    const validatedAgentName = matchedDef.name as ReviewAgentName;

    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: sessionId, orgId },
      include: {
        pullRequestWatch: true,
        integration: true,
      },
    });
    if (!session) {
      const err: any = new Error('PR review session not found');
      err.statusCode = 404;
      throw err;
    }

    const iteration = iterationId
      ? await prisma.aiPrReviewIteration.findFirst({
          where: { id: iterationId, sessionId },
          include: {
            agentExecutions: true,
            criteria: true,
            testRuns: true,
          },
        })
      : await prisma.aiPrReviewIteration.findFirst({
          where: { sessionId },
          orderBy: { iterationNumber: 'desc' },
          include: {
            agentExecutions: true,
            criteria: true,
            testRuns: true,
          },
        });

    if (!iteration) {
      const err: any = new Error('Review iteration not found');
      err.statusCode = 404;
      throw err;
    }

    if (iteration.status === 'RUNNING' || iteration.status === 'QUEUED') {
      const err: any = new Error('Cannot run an individual agent while the full review iteration is still running.');
      err.statusCode = 409;
      throw err;
    }

    const existingExec = iteration.agentExecutions.find((e) => e.agentName === validatedAgentName);
    if (existingExec?.status === 'RUNNING') {
      const err: any = new Error(`${validatedAgentName} is already running.`);
      err.statusCode = 409;
      throw err;
    }

    const policy = await this.getEffectivePolicy(orgId, session.pullRequestWatch.repository);
    const effectiveDepth = policy.reviewDepth || 'STANDARD';

    // Ensure execution row exists and mark RUNNING
    await prisma.aiPrReviewAgentExecution.upsert({
      where: { iterationId_agentName: { iterationId: iteration.id, agentName: validatedAgentName } },
      create: {
        iterationId: iteration.id,
        agentName: validatedAgentName,
        stageOrder: matchedDef.stageOrder,
        status: 'RUNNING',
        startedAt: new Date(),
      },
      update: {
        status: 'RUNNING',
        startedAt: new Date(),
        errorMessage: null,
        completedAt: null,
      },
    });

    let result: AgentExecutionResult;
    let context: Awaited<ReturnType<typeof ContextIntelligenceService.buildContext>>['context'];
    try {
      const built = await ContextIntelligenceService.buildContext({
        orgId,
        integration: session.integration,
        prWatch: session.pullRequestWatch,
        explicitJiraKeys: session.linkedJiraKeys || [],
        maxDiffBytes: policy.maxDiffBytes,
        forceRefresh: false,
      });
      context = built.context;

      const priorCriteria: AgentCriterionOutput[] = iteration.criteria.map((c) => ({
        jiraIssueKey: c.jiraIssueKey || undefined,
        criterionKey: c.criterionKey,
        title: c.title,
        description: c.description,
        status: c.status as AgentCriterionOutput['status'],
        isMandatory: c.isMandatory,
        evidenceSummary: c.evidenceSummary || '',
        reasoning: c.reasoning || '',
        mappedFiles: Array.isArray(c.mappedFiles) ? (c.mappedFiles as string[]) : [],
      }));

      const priorFindingsSummary = iteration.agentExecutions
        .filter((e) => e.status === 'COMPLETED' && e.agentName !== validatedAgentName && e.summary)
        .map((e) => `${e.agentName}: ${e.summary}`)
        .join('\n');

      // Intentionally bypasses policy.tokenBudget because the user explicitly triggered this agent
      result = await AiReviewAgentsService.runAgent({
        orgId,
        agentName: validatedAgentName,
        context,
        reviewDepth: effectiveDepth,
        customInstructions: policy.customInstructions,
        agentModelOverrides: (policy.agentModelOverrides as Record<string, string>) || null,
        routing: (policy.routing as ReviewRoutingConfig | null) || null,
        priorCriteria: matchedDef.stageOrder >= 2 ? priorCriteria : undefined,
        priorFindingsSummary: matchedDef.stageOrder >= 3 ? priorFindingsSummary : undefined,
      });

      await prisma.aiPrReviewAgentExecution.update({
        where: { iterationId_agentName: { iterationId: iteration.id, agentName: validatedAgentName } },
        data: {
          status: 'COMPLETED',
          provider: result.provider || null,
          model: result.model || null,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          estimatedCostUsd: result.estimatedCostUsd,
          durationMs: result.durationMs,
          attempts: result.attempts ?? 1,
          usedFallback: result.usedFallback ?? false,
          summary: result.assessmentSummary,
          structuredOutput: result as any,
          errorMessage: null,
          completedAt: new Date(),
        },
      });
    } catch (err: any) {
      await prisma.aiPrReviewAgentExecution.update({
        where: { iterationId_agentName: { iterationId: iteration.id, agentName: validatedAgentName } },
        data: {
          status: 'FAILED',
          errorMessage: err?.message || 'Agent execution failed',
          completedAt: new Date(),
        },
      });
      throw err;
    }

    // Refresh criteria if RequirementsReviewAgent was re-run with extracted criteria
    let currentCriteria = iteration.criteria;
    if (validatedAgentName === 'RequirementsReviewAgent' && result.criteria && result.criteria.length > 0) {
      await prisma.aiPrReviewCriterion.deleteMany({ where: { iterationId: iteration.id } });
      const refreshed = [];
      for (const c of result.criteria) {
        refreshed.push(
          await prisma.aiPrReviewCriterion.create({
            data: {
              sessionId,
              iterationId: iteration.id,
              jiraIssueKey: c.jiraIssueKey || null,
              criterionKey: c.criterionKey,
              title: c.title,
              description: c.description,
              status: c.status,
              isMandatory: c.isMandatory,
              evidenceSummary: c.evidenceSummary || null,
              reasoning: c.reasoning || null,
              mappedFiles: c.mappedFiles || [],
            },
          })
        );
      }
      currentCriteria = refreshed;
    }

    // Reload all agent executions for this iteration to reconcile findings and recompute totals
    const allExecutions = await prisma.aiPrReviewAgentExecution.findMany({
      where: { iterationId: iteration.id },
      orderBy: [{ stageOrder: 'asc' }, { agentName: 'asc' }],
    });

    const completedAgentResults: AgentExecutionResult[] = allExecutions
      .filter((e) => e.status === 'COMPLETED' && e.structuredOutput)
      .map((e) => e.structuredOutput as unknown as AgentExecutionResult);

    const { findings: currentFindings, stats: findingStats } =
      await FindingsEngineService.reconcileAndPersistFindings({
        orgId,
        sessionId,
        iterationId: iteration.id,
        iterationNumber: iteration.iterationNumber,
        changedFilesInIteration: context.bitbucket.changedFiles,
        rawDiff: context.bitbucket.rawDiff,
        agentResults: completedAgentResults,
        followUp: (await prisma.aiPrReviewComment.count({ where: { sessionId, isPublished: true } })) > 0,
      });

    // Create proposed comments for newly detected findings not already commented on
    const existingCommentsForFinding = new Set(
      (
        await prisma.aiPrReviewComment.findMany({
          where: {
            sessionId,
            findingId: { not: null },
            OR: [{ isPublished: true }, { iterationId: iteration.id }],
          },
          select: { findingId: true },
        })
      )
        .map((c) => c.findingId)
        .filter(Boolean)
    );

    for (const f of currentFindings) {
      if (!['OPEN', 'REOPENED'].includes(f.status)) continue;
      if (existingCommentsForFinding.has(f.id)) continue;
      const body =
        f.suggestedComment ||
        `**[${f.severity}] ${f.title}**\n\n${f.description}${f.recommendedCorrection ? `\n\n**Suggested fix:** ${f.recommendedCorrection}` : ''}`;

      await prisma.aiPrReviewComment.create({
        data: {
          sessionId,
          iterationId: iteration.id,
          findingId: f.id,
          commentType: f.filePath ? 'INLINE' : 'GENERAL',
          filePath: f.filePath || null,
          lineNumber: f.lineStart || null,
          originalBody: body,
          editedBody: body,
          isSelected: ['CRITICAL', 'HIGH', 'MEDIUM'].includes(f.severity),
          isCustom: false,
          isPublished: false,
        },
      });
    }

    const allSessionFindings = await prisma.aiPrReviewFinding.findMany({
      where: { sessionId },
    });

    const completedNames = new Set(
      allExecutions.filter((e) => e.status === 'COMPLETED').map((e) => e.agentName)
    );
    const incompleteAgents = CORE_REVIEW_AGENTS.filter((name) => !completedNames.has(name));

    const decisionEval = evaluateReviewDecision({
      policy: {
        requireJiraIssue: policy.requireJiraIssue,
        blockApprovalOnCritical: policy.blockApprovalOnCritical,
        blockApprovalOnHigh: policy.blockApprovalOnHigh,
        blockApprovalOnUnsatisfiedCriteria: policy.blockApprovalOnUnsatisfiedCriteria,
        blockApprovalOnFailedTests: policy.blockApprovalOnFailedTests,
      },
      hasJiraContext: iteration.hasJiraContext,
      findings: allSessionFindings,
      criteria: currentCriteria,
      testRuns: iteration.testRuns,
      incompleteAgents,
    });

    const prevAssessments = (iteration.assessmentsJson as Record<string, any>) || {};
    const agentMap = new Map(completedAgentResults.map((a) => [a.agentName, a]));
    const updatedAssessments = {
      ...prevAssessments,
      requirements: agentMap.get('RequirementsReviewAgent')?.assessmentSummary ?? prevAssessments.requirements ?? null,
      functional: agentMap.get('FunctionalReviewAgent')?.assessmentSummary ?? prevAssessments.functional ?? null,
      businessLogic: agentMap.get('BusinessLogicReviewAgent')?.assessmentSummary ?? prevAssessments.businessLogic ?? null,
      codeQuality: agentMap.get('CodeQualityReviewAgent')?.assessmentSummary ?? prevAssessments.codeQuality ?? null,
      architecture: agentMap.get('ArchitectureReviewAgent')?.assessmentSummary ?? prevAssessments.architecture ?? null,
      security: agentMap.get('SecurityReviewAgent')?.assessmentSummary ?? prevAssessments.security ?? null,
      database: agentMap.get('DatabaseReviewAgent')?.assessmentSummary ?? prevAssessments.database ?? null,
      apiContract: agentMap.get('ApiContractReviewAgent')?.assessmentSummary ?? prevAssessments.apiContract ?? null,
      qaTesting: agentMap.get('QaTestingAgent')?.assessmentSummary ?? prevAssessments.qaTesting ?? null,
      regression: {
        summary: agentMap.get('RegressionAnalysisAgent')?.assessmentSummary ?? prevAssessments.regression?.summary ?? null,
        impactedAreas: agentMap.get('RegressionAnalysisAgent')?.impactedAreas ?? prevAssessments.regression?.impactedAreas ?? [],
      },
      decisionReasons: decisionEval.reasons,
      blockingReasons: decisionEval.blockingReasons,
      findingDelta: findingStats,
      followUp: (await prisma.aiPrReviewComment.count({ where: { sessionId, isPublished: true } })) > 0
        ? await PrReviewFollowUpService.verifyPublishedComments({
            orgId,
            sessionId,
            iterationNumber: iteration.iterationNumber,
            headCommitSha: context.bitbucket.headCommitSha,
            changedFiles: context.bitbucket.changedFiles,
            rawDiff: context.bitbucket.rawDiff,
            rediscoveredFindingIds: new Set(currentFindings.map((finding) => finding.id)),
          })
        : prevAssessments.followUp ?? null,
    };

    const totalTokens = allExecutions.reduce(
      (acc, e) => acc + (e.promptTokens || 0) + (e.completionTokens || 0),
      0
    );
    const totalCostUsd = Number(
      allExecutions.reduce((acc, e) => acc + (e.estimatedCostUsd || 0), 0).toFixed(6)
    );

    const updatedExecution = allExecutions.find((e) => e.agentName === validatedAgentName);

    await prisma.$transaction([
      prisma.aiPrReviewIteration.update({
        where: { id: iteration.id },
        data: {
          incompleteAgents,
          recommendedDecision: decisionEval.recommendation,
          assessmentsJson: updatedAssessments as any,
          actualTokens: Math.max(iteration.actualTokens || 0, totalTokens),
          estimatedTokens: Math.max(iteration.estimatedTokens || 0, totalTokens),
          actualCostUsd: Math.max(iteration.actualCostUsd || 0, totalCostUsd),
          estimatedCostUsd: Math.max(iteration.estimatedCostUsd || 0, totalCostUsd),
        },
      }),
      prisma.aiPrReviewSession.update({
        where: { id: sessionId },
        data: {
          recommendedDecision: decisionEval.recommendation,
        },
      }),
      prisma.aiPrReviewAuditLog.create({
        data: {
          orgId,
          sessionId,
          iterationId: iteration.id,
          actorId: userId,
          action: 'AGENT_MANUAL_RUN',
          details: {
            agentName: validatedAgentName,
            model: result.model || null,
            tokens: result.promptTokens + result.completionTokens,
            estimatedCostUsd: result.estimatedCostUsd,
            incompleteAgentsRemaining: incompleteAgents.length,
            recommendedDecision: decisionEval.recommendation,
          },
        },
      }),
    ]);

    return {
      execution: updatedExecution,
      incompleteAgents,
      recommendedDecision: decisionEval.recommendation,
      blockingReasons: decisionEval.blockingReasons,
    };
  }

  /**
   * Recovers any review iterations left RUNNING/QUEUED across restarts after >15m timeout.
   */
  // ai_generated_code: Execute a queued PR review from the durable BackgroundJob worker
  public static async executeQueuedReview(payload: any) {
    const prWatch = await prisma.pullRequestWatch.findFirst({
      where: { id: payload.pullRequestWatchId, orgId: payload.orgId },
      include: { integration: true },
    });
    if (!prWatch) throw new Error('Pull Request not found for queued review');
    const iteration = await prisma.aiPrReviewIteration.findUnique({
      where: { id: payload.iterationId },
      select: { status: true },
    });
    // Already finished or reported as interrupted, so a repeated job has nothing to do
    if (!iteration || !['QUEUED', 'RUNNING'].includes(iteration.status)) return;
    await this.executeIteration({
      orgId: payload.orgId,
      sessionId: payload.sessionId,
      iterationId: payload.iterationId,
      iterationNumber: payload.iterationNumber,
      integration: prWatch.integration,
      prWatch,
      explicitJiraKeys: payload.explicitJiraKeys || [],
      reviewDepthOverride: payload.reviewDepthOverride,
      actorId: payload.actorId,
    });
  }

  public static async recoverInterruptedReviews() {
    const staleCutoff = new Date(Date.now() - 15 * 60 * 1000);
    const staleIterations = await prisma.aiPrReviewIteration.findMany({
      where: {
        status: { in: ['QUEUED', 'RUNNING'] },
        updatedAt: { lt: staleCutoff },
      },
    });

    for (const iter of staleIterations) {
      // The job record shows whether any server is still working on it
      const job = await prisma.backgroundJob.findUnique({
        where: { idempotencyKey: `pr_review_run:${iter.id}` },
        select: { status: true },
      });
      if (job && ['PENDING', 'RUNNING'].includes(job.status)) continue;
      await prisma.$transaction([
        prisma.aiPrReviewIteration.update({
          where: { id: iter.id },
          data: {
            status: 'FAILED',
            currentStage: 'Interrupted (timeout or server restart)',
            errorMessage: 'Review execution was interrupted. Click Re-run Review to retry.',
            completedAt: new Date(),
          },
        }),
        prisma.aiPrReviewSession.update({
          where: { id: iter.sessionId },
          data: {
            status: 'FAILED',
            currentStage: 'Interrupted (timeout or server restart)',
            lastError: 'Review execution was interrupted. Click Re-run Review to retry.',
          },
        }),
      ]).catch(() => { });
    }
  }
}
