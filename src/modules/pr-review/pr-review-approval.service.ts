import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { AuditService } from '../compliance/audit.service';
import { PrReviewFollowUpService } from './pr-review-followup.service';
import { PrReviewOrchestratorService } from './pr-review-orchestrator.service';
import { VcsProviderService } from './vcs-provider.service';
import { PrFollowUpLifecycleService } from '../integrations/pr-followup-lifecycle.service';
import {
  FindingSeverityType,
  FindingStatusType,
  MergeStrategyType,
  ReviewRecommendationType,
} from './pr-review.types';
import { isStaleHeadPure } from './pr-review-utils';

export class PrReviewApprovalService {
  /**
   * Updates a finding's resolution status (e.g., DISMISSED, FALSE_POSITIVE, ACKNOWLEDGED)
   * or overrides its severity while preserving aiOriginalSeverity.
   */
  public static async updateFinding(params: {
    orgId: string;
    sessionId: string;
    findingId: string;
    userId: string;
    status?: FindingStatusType;
    severity?: FindingSeverityType;
    dismissReason?: string;
  }) {
    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
    });
    if (!session) throw new Error('Review session not found');

    const finding = await prisma.aiPrReviewFinding.findFirst({
      where: { id: params.findingId, sessionId: session.id },
    });
    if (!finding) throw new Error('Finding not found');

    if (
      (params.status === 'DISMISSED' || params.status === 'FALSE_POSITIVE') &&
      !params.dismissReason?.trim()
    ) {
      throw new Error('A dismissal reason is required when dismissing or marking a finding as false positive.');
    }

    const updated = await prisma.aiPrReviewFinding.update({
      where: { id: finding.id },
      data: {
        ...(params.status ? { status: params.status } : {}),
        ...(params.severity ? { severity: params.severity } : {}),
        ...(params.dismissReason !== undefined ? { dismissReason: params.dismissReason || null } : {}),
        ...(params.status === 'DISMISSED' || params.status === 'FALSE_POSITIVE'
          ? { dismissedById: params.userId }
          : {}),
      },
    });

    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: params.orgId,
        sessionId: session.id,
        iterationId: finding.latestIterationId,
        actorId: params.userId,
        action: 'FINDING_UPDATED',
        details: {
          findingId: finding.id,
          prevStatus: finding.status,
          nextStatus: updated.status,
          prevSeverity: finding.severity,
          nextSeverity: updated.severity,
          aiOriginalSeverity: finding.aiOriginalSeverity,
          dismissReason: params.dismissReason,
        },
      },
    });

    if (params.status === 'FALSE_POSITIVE' && params.dismissReason?.trim()) {
      const existing = await prisma.aiPrReviewLearnedRule.findFirst({
        where: {
          orgId: params.orgId,
          repository: session.repository || '*',
          pattern: finding.title,
        },
      });
      if (existing) {
        await prisma.aiPrReviewLearnedRule.update({
          where: { id: existing.id },
          data: { sourceCount: existing.sourceCount + 1, guidance: params.dismissReason.trim() },
        });
      } else {
        await prisma.aiPrReviewLearnedRule.create({
          data: {
            orgId: params.orgId,
            repository: session.repository || '*',
            category: finding.category || 'General',
            pattern: finding.title,
            guidance: params.dismissReason.trim(),
          },
        });
      }
    }

    return updated;
  }

  public static async addCustomComment(params: {
    orgId: string;
    sessionId: string;
    userId: string;
    commentType: 'GENERAL' | 'INLINE';
    filePath?: string | null;
    lineNumber?: number | null;
    editedBody: string;
    isSelected?: boolean;
  }) {
    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
      include: {
        iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 },
      },
    });
    if (!session) throw new Error('Review session not found');
    const latestIteration = session.iterations[0];
    if (!latestIteration) throw new Error('No review iteration exists yet. Run AI review first.');

    if (params.commentType === 'INLINE' && !params.filePath?.trim()) {
      throw new Error('File path is required for an inline comment.');
    }

    const comment = await prisma.aiPrReviewComment.create({
      data: {
        sessionId: session.id,
        iterationId: latestIteration.id,
        commentType: params.commentType,
        filePath: params.commentType === 'INLINE' ? params.filePath?.trim() || null : null,
        lineNumber: params.commentType === 'INLINE' ? params.lineNumber || null : null,
        originalBody: params.editedBody,
        editedBody: params.editedBody,
        isSelected: params.isSelected ?? true,
        isCustom: true,
        isPublished: false,
        authorId: params.userId,
      },
    });

    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: params.orgId,
        sessionId: session.id,
        iterationId: latestIteration.id,
        actorId: params.userId,
        action: 'CUSTOM_COMMENT_ADDED',
        details: { commentId: comment.id, commentType: params.commentType, filePath: comment.filePath },
      },
    });

    return comment;
  }

  public static async updateComment(params: {
    orgId: string;
    sessionId: string;
    commentId: string;
    userId: string;
    editedBody?: string;
    isSelected?: boolean;
    filePath?: string | null;
    lineNumber?: number | null;
  }) {
    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
    });
    if (!session) throw new Error('Review session not found');

    const comment = await prisma.aiPrReviewComment.findFirst({
      where: { id: params.commentId, sessionId: session.id },
    });
    if (!comment) throw new Error('Comment not found');
    if (comment.isPublished) throw new Error('Already-published comments cannot be edited.');

    const updated = await prisma.aiPrReviewComment.update({
      where: { id: comment.id },
      data: {
        ...(params.editedBody !== undefined ? { editedBody: params.editedBody } : {}),
        ...(params.isSelected !== undefined ? { isSelected: params.isSelected } : {}),
        ...(params.filePath !== undefined ? { filePath: params.filePath } : {}),
        ...(params.lineNumber !== undefined ? { lineNumber: params.lineNumber } : {}),
      },
    });

    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: params.orgId,
        sessionId: session.id,
        iterationId: comment.iterationId,
        actorId: params.userId,
        action: 'COMMENT_EDITED',
        details: { commentId: comment.id, isSelected: updated.isSelected },
      },
    });

    return updated;
  }

  public static async deleteComment(params: {
    orgId: string;
    sessionId: string;
    commentId: string;
    userId: string;
  }) {
    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
    });
    if (!session) throw new Error('Review session not found');

    const comment = await prisma.aiPrReviewComment.findFirst({
      where: { id: params.commentId, sessionId: session.id },
    });
    if (!comment) throw new Error('Comment not found');
    if (comment.isPublished) throw new Error('Already-published comments cannot be deleted.');

    await prisma.aiPrReviewComment.delete({ where: { id: comment.id } });
    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: params.orgId,
        sessionId: session.id,
        iterationId: comment.iterationId,
        actorId: params.userId,
        action: 'COMMENT_REMOVED',
        details: { commentId: comment.id },
      },
    });
  }

  /**
   * Saves a human review draft inside Nxt Work Suite without publishing anything to Bitbucket.
   */
  public static async saveDraft(params: {
    orgId: string;
    sessionId: string;
    userId: string;
    draftSummary?: string;
    recommendedDecision?: ReviewRecommendationType;
    notes?: string;
  }) {
    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
      include: { iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 } },
    });
    if (!session) throw new Error('Review session not found');
    const latestIteration = session.iterations[0];

    const updated = await prisma.aiPrReviewSession.update({
      where: { id: session.id },
      data: {
        status: 'DRAFT_SAVED',
        ...(params.draftSummary !== undefined ? { draftSummary: params.draftSummary } : {}),
        ...(params.recommendedDecision ? { recommendedDecision: params.recommendedDecision } : {}),
      },
    });

    if (latestIteration) {
      await prisma.aiPrReviewDecision.create({
        data: {
          sessionId: session.id,
          iterationId: latestIteration.id,
          action: 'SAVE_DRAFT',
          recommendedDecision: updated.recommendedDecision,
          headCommitShaAtDecision: session.headCommitSha,
          generalSummary: updated.draftSummary,
          decidedById: params.userId,
          confirmedByHuman: false,
          notes: params.notes || null,
        },
      });
    }

    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: params.orgId,
        sessionId: session.id,
        iterationId: latestIteration?.id || null,
        actorId: params.userId,
        action: 'DRAFT_SAVED',
        details: { notes: params.notes },
      },
    });

    return updated;
  }

  public static async cancelPendingReview(params: {
    orgId: string;
    sessionId: string;
    userId: string;
  }) {
    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
      include: { iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 } },
    });
    if (!session) throw new Error('Review session not found');

    const updated = await prisma.aiPrReviewSession.update({
      where: { id: session.id },
      data: { status: 'CANCELLED', currentStage: 'Cancelled by reviewer' },
    });

    if (session.iterations[0] && ['QUEUED', 'RUNNING', 'AWAITING_HUMAN_APPROVAL', 'DRAFT_SAVED'].includes(session.iterations[0].status)) {
      await prisma.aiPrReviewIteration.update({
        where: { id: session.iterations[0].id },
        data: { status: 'CANCELLED', currentStage: 'Cancelled by reviewer' },
      });
      await prisma.aiPrReviewDecision.create({
        data: {
          sessionId: session.id,
          iterationId: session.iterations[0].id,
          action: 'CANCEL',
          recommendedDecision: session.recommendedDecision,
          headCommitShaAtDecision: session.headCommitSha,
          decidedById: params.userId,
          confirmedByHuman: true,
        },
      });
    }

    await prisma.aiPrReviewAuditLog.create({
      data: {
        orgId: params.orgId,
        sessionId: session.id,
        iterationId: session.iterations[0]?.id || null,
        actorId: params.userId,
        action: 'REVIEW_CANCELLED',
      },
    });

    return updated;
  }

  /**
   * Publishes a HUMAN-CONFIRMED review decision (APPROVE, REQUEST_CHANGES, or COMMENT_ONLY)
   * and selected comments to Bitbucket. Enforces:
   * - Explicit human confirmation
   * - Idempotency key deduplication
   * - Live Bitbucket PR state & head commit SHA staleness check
   * - Merkle-chained compliance audit logging
   */
  public static async publishDecision(params: {
    orgId: string;
    sessionId: string;
    userId: string;
    action: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT_ONLY';
    confirmed: true;
    generalSummary?: string;
    selectedCommentIds?: string[];
    expectedHeadCommitSha?: string | null;
    allowStaleHead?: boolean;
    acceptIncompleteReview?: boolean;
    idempotencyKey?: string;
    notes?: string;
    mergeAfterApprove?: boolean;
    mergeStrategy?: MergeStrategyType;
    deleteSourceBranch?: boolean;
    ipAddress?: string;
    userAgent?: string;
  }) {
    if (params.confirmed !== true) {
      throw new Error('Explicit human confirmation is mandatory before publishing to Bitbucket.');
    }

    if (params.idempotencyKey) {
      const existingDecision = await prisma.aiPrReviewDecision.findUnique({
        where: { idempotencyKey: params.idempotencyKey },
      });
      if (existingDecision) {
        return {
          deduplicated: true,
          decision: existingDecision,
          publishedCommentsCount: existingDecision.publishedCommentCount,
        };
      }
    }

    const session = await prisma.aiPrReviewSession.findFirst({
      where: { id: params.sessionId, orgId: params.orgId },
      include: {
        integration: true,
        pullRequestWatch: true,
        iterations: { orderBy: { iterationNumber: 'desc' }, take: 1 },
      },
    });

    if (!session) throw new Error('Review session not found');
    const latestIteration = session.iterations[0];
    if (!latestIteration) throw new Error('No completed review iteration to publish.');
    if (['QUEUED', 'RUNNING'].includes(session.status)) {
      throw new Error('Cannot publish while AI review iteration is still running.');
    }

    // Core agents that failed after fallbacks: approval needs a re-run or an explicit acceptance
    if (
      params.action === 'APPROVE' &&
      latestIteration.incompleteAgents.length > 0 &&
      params.acceptIncompleteReview !== true
    ) {
      const err: any = new Error(
        `Approval blocked: core review agent(s) did not complete (${latestIteration.incompleteAgents.join(', ')}). Re-run the review or explicitly accept the incomplete review.`
      );
      err.statusCode = 409;
      throw err;
    }

    // Verify live VCS PR state and head commit SHA immediately before external mutation
    const liveHead = await VcsProviderService.getPullRequestHeadState(
      session.integration,
      session.repository,
      session.prNumber
    );

    if (liveHead.state !== 'OPEN') {
      // Keep Nxt Work Suite in sync with the provider so the PR no longer shows as pending approval
      await PrReviewOrchestratorService.refreshExternalPrState(params.orgId, session.pullRequestWatchId, {
        force: true,
      }).catch(() => undefined);
      throw new Error(`Bitbucket PR #${session.prNumber} is currently ${liveHead.state} and can no longer receive review decisions.`);
    }

    const expectedSha = params.expectedHeadCommitSha || session.headCommitSha;
    // ai_generated_code: compare abbreviated vs full SHAs so Bitbucket 12-char hashes are not treated as a new commit
    const headMoved = isStaleHeadPure(expectedSha, liveHead.headCommitSha);
    if (headMoved && params.action === 'APPROVE') {
      const err: any = new Error(
        `PR head changed since review (${expectedSha!.slice(0, 8)} -> ${liveHead.headCommitSha.slice(0, 8)}). Re-run the AI review before approving.`
      );
      err.statusCode = 409;
      throw err;
    }
    if (headMoved && !params.allowStaleHead) {
      const err: any = new Error(
        `Stale PR version detected: reviewed commit ${expectedSha!.slice(0, 8)} differs from current PR head ${liveHead.headCommitSha.slice(0, 8)}. Comments can still be published on the current commit after confirmation. Re-run the AI review before approving.`
      );
      err.statusCode = 409;
      throw err;
    }

    // ai_generated_code: merge preflight - runs before any external mutation so nothing is half-published
    const wantsMerge = params.mergeAfterApprove === true;
    if (wantsMerge) {
      if (params.action !== 'APPROVE') {
        throw new Error('Merge is only available together with the APPROVE decision.');
      }
      // Never merge a commit the lead did not review, even if stale publishing was allowed for comments
      if (isStaleHeadPure(expectedSha, liveHead.headCommitSha)) {
        const err: any = new Error(
          `Cannot merge: the PR head changed since review (${expectedSha!.slice(0, 8)} -> ${liveHead.headCommitSha.slice(0, 8)}). Re-run the review before merging.`
        );
        err.statusCode = 409;
        throw err;
      }
      // Open Critical/High findings block the merge (same "active" statuses the PR list uses)
      const blockingFindings = await prisma.aiPrReviewFinding.count({
        where: {
          sessionId: session.id,
          severity: { in: ['CRITICAL', 'HIGH'] },
          status: { in: ['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED'] },
        },
      });
      if (blockingFindings > 0) {
        throw new Error(
          `Cannot merge: ${blockingFindings} open Critical/High finding(s) remain. Resolve or dismiss them, or approve without merging.`
        );
      }

      // Branch must be up to date with its destination and free of conflicts, verified live
      const freshness = await VcsProviderService.getBranchFreshness(
        session.integration,
        session.repository,
        session.prNumber
      );
      if (freshness.behindBy === null) {
        throw new Error('Cannot merge: could not verify that the branch is up to date with the destination. Try again shortly.');
      }
      if (freshness.behindBy > 0) {
        throw new Error(
          `Cannot merge: the source branch is ${freshness.behindBy}${freshness.behindBy >= 100 ? '+' : ''} commit(s) behind the destination. Update the branch on ${session.integration.provider}, then re-run the AI review before approving.`
        );
      }
      if (freshness.hasConflicts === true) {
        throw new Error('Cannot merge: the branch has merge conflicts with the destination. Resolve them on the provider first.');
      }
    }

    // Determine exact comments to publish
    const commentWhere: any = {
      iterationId: latestIteration.id,
      isPublished: false,
    };
    if (params.selectedCommentIds) {
      commentWhere.id = { in: params.selectedCommentIds };
    } else {
      commentWhere.isSelected = true;
    }

    const commentsToPublish = await prisma.aiPrReviewComment.findMany({
      where: commentWhere,
      orderBy: { createdAt: 'asc' },
    });

    const publishedCommentResults: Array<{ id: string; bitbucketCommentId: string }> = [];

    // 1. Publish general summary comment if provided
    const summaryText = (params.generalSummary ?? session.draftSummary ?? '').trim();
    // ai_generated_code: on a merge re-run of an already published review, do not re-post the identical summary
    const summaryAlreadyPublished =
      wantsMerge && session.status === 'PUBLISHED' && summaryText === (session.draftSummary ?? '').trim();
    if (summaryText && !summaryAlreadyPublished) {
      const genRes = await VcsProviderService.postPullRequestComment(
        session.integration,
        session.repository,
        session.prNumber,
        { body: summaryText, headCommitSha: liveHead.headCommitSha }
      );
      publishedCommentResults.push({ id: 'GENERAL_SUMMARY', bitbucketCommentId: genRes.id });
    }

    // 2. Publish selected inline/general comments
    for (const c of commentsToPublish) {
      const bbRes = await VcsProviderService.postPullRequestComment(
        session.integration,
        session.repository,
        session.prNumber,
        {
          body: c.editedBody,
          filePath: c.commentType === 'INLINE' ? c.filePath : null,
          lineNumber: c.commentType === 'INLINE' ? c.lineNumber : null,
          headCommitSha: liveHead.headCommitSha,
        }
      );

      await prisma.aiPrReviewComment.update({
        where: { id: c.id },
        data: {
          isPublished: true,
          bitbucketCommentId: bbRes.id || null,
          publishedAt: new Date(),
        },
      });
      publishedCommentResults.push({ id: c.id, bitbucketCommentId: bbRes.id });
    }

    // 3. Submit PR decision to VCS provider (APPROVE or REQUEST_CHANGES)
    let bitbucketDecisionResponse: any = { commentOnly: true };
    if (params.action === 'APPROVE' || params.action === 'REQUEST_CHANGES') {
      bitbucketDecisionResponse = await VcsProviderService.submitPullRequestDecision(
        session.integration,
        session.repository,
        session.prNumber,
        params.action
      );
    }

    // 4. Sync local PullRequestWatch state
    const nextWatchReviewState =
      params.action === 'APPROVE'
        ? 'APPROVED'
        : params.action === 'REQUEST_CHANGES'
          ? 'CHANGES_REQUESTED'
          : session.pullRequestWatch.reviewState;

    const now = new Date();
    const firstReviewAt = session.pullRequestWatch.firstReviewAt || now;
    const reviewLatencyMinutes = Math.round(
      (firstReviewAt.getTime() - session.pullRequestWatch.openedAt.getTime()) / (1000 * 60)
    );

    const idemKey =
      params.idempotencyKey ||
      `pub_${session.id}_${latestIteration.id}_${crypto.randomBytes(6).toString('hex')}`;

    const [decision] = await prisma.$transaction([
      prisma.aiPrReviewDecision.create({
        data: {
          sessionId: session.id,
          iterationId: latestIteration.id,
          action: params.action,
          recommendedDecision: session.recommendedDecision,
          headCommitShaAtDecision: liveHead.headCommitSha || session.headCommitSha,
          generalSummary: summaryText || null,
          publishedCommentCount: publishedCommentResults.length,
          bitbucketResponse: bitbucketDecisionResponse,
          idempotencyKey: idemKey,
          confirmedByHuman: true,
          decidedById: params.userId,
          notes: params.notes || null,
        },
      }),
      prisma.aiPrReviewSession.update({
        where: { id: session.id },
        data: {
          status: 'PUBLISHED',
          humanDecision: params.action,
          draftSummary: summaryText || session.draftSummary,
          publishedAt: now,
          publishedById: params.userId,
          currentStage: `Published (${params.action})`,
        },
      }),
      prisma.aiPrReviewIteration.update({
        where: { id: latestIteration.id },
        data: {
          status: 'PUBLISHED',
          currentStage: `Published (${params.action})`,
        },
      }),
      prisma.pullRequestWatch.update({
        where: { id: session.pullRequestWatchId },
        data: {
          reviewState: nextWatchReviewState,
          firstReviewAt,
          reviewLatencyMinutes,
          isStalled: false,
          lastActivityAt: now,
        },
      }),
      prisma.aiPrReviewAuditLog.create({
        data: {
          orgId: params.orgId,
          sessionId: session.id,
          iterationId: latestIteration.id,
          actorId: params.userId,
          action: 'REVIEW_PUBLISHED',
          details: {
            action: params.action,
            publishedCommentsCount: publishedCommentResults.length,
            headCommitSha: liveHead.headCommitSha,
            recommendedDecision: session.recommendedDecision,
          },
        },
      }),
    ]);

    // Verified fixes close their provider threads. A provider failure must not undo the recorded decision.
    await PrReviewFollowUpService.resolveVerifiedThreads({
      orgId: params.orgId,
      sessionId: session.id,
      actorId: params.userId,
      iterationId: latestIteration.id,
    }).catch(() => ({ resolved: 0, failed: 0 }));

    // A published review answers the SLA breach: close its follow-up and mark the alert read
    await PrFollowUpLifecycleService.resolveForPr(session.pullRequestWatchId, 'REVIEWED').catch(() => 0);

    await AuditService.log({
      orgId: params.orgId,
      userId: params.userId,
      action: `PR_REVIEW_${params.action}`,
      entityType: 'AiPrReviewSession',
      entityId: session.id,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      payload: {
        repository: session.repository,
        prNumber: session.prNumber,
        action: params.action,
        publishedCommentsCount: publishedCommentResults.length,
        headCommitSha: liveHead.headCommitSha,
      },
    }).catch(() => {});

    // ai_generated_code: merge runs AFTER the approval is recorded; a refused merge never undoes the approval
    const merge = wantsMerge
      ? await this.attemptMerge({
          orgId: params.orgId,
          userId: params.userId,
          session,
          iterationId: latestIteration.id,
          headCommitSha: liveHead.headCommitSha,
          strategy: params.mergeStrategy || 'MERGE_COMMIT',
          deleteSourceBranch: params.deleteSourceBranch === true,
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        })
      : null;

    return {
      deduplicated: false,
      decision,
      publishedCommentsCount: publishedCommentResults.length,
      merge,
      bitbucketDecisionResponse,
    };
  }

  /**
   * ai_generated_code: attempts the provider merge after a recorded APPROVE. Never throws:
   * any refusal (changes requested, branch rules, failed checks, conflicts) is returned as a
   * non-merged outcome so the already-posted approval stays intact. Outcome is audit-logged.
   */
  private static async attemptMerge(params: {
    orgId: string;
    userId: string;
    session: any;
    iterationId: string;
    headCommitSha: string;
    strategy: MergeStrategyType;
    deleteSourceBranch: boolean;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const { session } = params;
    let outcome: {
      attempted: true;
      merged: boolean;
      pending?: boolean;
      message: string;
      mergeCommitSha?: string | null;
      branchDeleted?: boolean | null;
      branchDeleteError?: string | null;
    };

    try {
      // A reviewer's "changes requested" on the provider blocks the merge (our own approval supersedes ours only)
      const changes = await VcsProviderService.getChangesRequestedState(
        session.integration,
        session.repository,
        session.prNumber
      );
      if (changes.changesRequested) {
        outcome = {
          attempted: true,
          merged: false,
          message: `Merge skipped: changes are still requested by ${changes.by.join(', ') || 'a reviewer'}.`,
        };
      } else {
        const res = await VcsProviderService.mergePullRequest(
          session.integration,
          session.repository,
          session.prNumber,
          {
            strategy: params.strategy,
            deleteSourceBranch: params.deleteSourceBranch,
            headCommitSha: params.headCommitSha,
          }
        );
        outcome = {
          attempted: true,
          merged: res.merged,
          pending: res.pending,
          mergeCommitSha: res.mergeCommitSha,
          branchDeleted: res.branchDeleted,
          branchDeleteError: res.branchDeleteError,
          message: res.merged
            ? 'Pull request merged.'
            : 'Merge accepted by the provider and is still in progress.',
        };
      }
    } catch (err: any) {
      outcome = { attempted: true, merged: false, message: err?.message || 'Merge failed' };
    }

    const now = new Date();
    try {
      if (outcome.merged) {
        await prisma.pullRequestWatch.update({
          where: { id: session.pullRequestWatchId },
          data: { status: 'MERGED', mergedAt: now, lastActivityAt: now, isStalled: false },
        });
        await PrFollowUpLifecycleService.resolveForPr(session.pullRequestWatchId, 'MERGED').catch(() => 0);
      }
      await prisma.aiPrReviewAuditLog.create({
        data: {
          orgId: params.orgId,
          sessionId: session.id,
          iterationId: params.iterationId,
          actorId: params.userId,
          action: outcome.merged ? 'PR_MERGED' : 'PR_MERGE_NOT_COMPLETED',
          details: {
            strategy: params.strategy,
            deleteSourceBranch: params.deleteSourceBranch,
            headCommitSha: params.headCommitSha,
            pending: outcome.pending || false,
            mergeCommitSha: outcome.mergeCommitSha || null,
            branchDeleted: outcome.branchDeleted ?? null,
            message: outcome.message,
          },
        },
      });
      await AuditService.log({
        orgId: params.orgId,
        userId: params.userId,
        action: outcome.merged ? 'PR_REVIEW_MERGED' : 'PR_REVIEW_MERGE_NOT_COMPLETED',
        entityType: 'AiPrReviewSession',
        entityId: session.id,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        payload: {
          repository: session.repository,
          prNumber: session.prNumber,
          strategy: params.strategy,
          merged: outcome.merged,
          message: outcome.message,
        },
      });
    } catch {
      // Bookkeeping must not turn a completed provider merge into an API error
    }

    return outcome;
  }
}
