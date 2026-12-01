import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { AuditService } from '../compliance/audit.service';
import { VcsProviderService } from './vcs-provider.service';
import {
  FindingSeverityType,
  FindingStatusType,
  ReviewRecommendationType,
} from './pr-review.types';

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
   * Saves a human review draft inside LeadDesk without publishing anything to Bitbucket.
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
    idempotencyKey?: string;
    notes?: string;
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

    // Verify live VCS PR state and head commit SHA immediately before external mutation
    const liveHead = await VcsProviderService.getPullRequestHeadState(
      session.integration,
      session.repository,
      session.prNumber
    );

    if (liveHead.state !== 'OPEN') {
      throw new Error(`Bitbucket PR #${session.prNumber} is currently ${liveHead.state} and can no longer receive review decisions.`);
    }

    const expectedSha = params.expectedHeadCommitSha || session.headCommitSha;
    if (
      expectedSha &&
      liveHead.headCommitSha &&
      expectedSha !== liveHead.headCommitSha &&
      !params.allowStaleHead
    ) {
      const err: any = new Error(
        `Stale PR version detected: reviewed commit ${expectedSha.slice(0, 8)} differs from current Bitbucket head ${liveHead.headCommitSha.slice(0, 8)}. Re-run review or explicitly allow publishing on stale head.`
      );
      err.statusCode = 409;
      throw err;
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
    if (summaryText) {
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

    return {
      deduplicated: false,
      decision,
      publishedCommentsCount: publishedCommentResults.length,
      bitbucketDecisionResponse,
    };
  }
}
