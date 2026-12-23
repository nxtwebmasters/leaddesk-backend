import { prisma } from '../../common/prisma';
import { AiReviewAgentsService } from './ai-review-agents.service';
import {
  buildPublishedFollowUpSummary,
  outcomeForFindingStatus,
  summarizeFollowUpRows,
  type FollowUpOutcome,
  type PublishedFollowUpComment,
} from './pr-review-followup';
import { splitBitbucketDiffByFilePure } from './pr-review-utils';
import { VcsProviderService } from './vcs-provider.service';

const ACTIVE_FINDING_STATUSES = new Set(['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED']);

export class PrReviewFollowUpService {
  public static async recordProviderClaim(params: {
    prWatchId: string;
    commentId?: string | number | null;
    resolved: boolean;
    resolvedBy?: string | null;
  }): Promise<boolean> {
    if (params.commentId === undefined || params.commentId === null) return false;

    const session = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: params.prWatchId },
      include: { pullRequestWatch: true },
    });
    if (!session || session.pullRequestWatch.status !== 'OPEN') return false;

    const comment = await prisma.aiPrReviewComment.findFirst({
      where: { sessionId: session.id, bitbucketCommentId: String(params.commentId), isPublished: true },
    });
    if (!comment) return false;

    await prisma.aiPrReviewComment.update({
      where: { id: comment.id },
      data: params.resolved
        ? {
            providerResolved: true,
            providerResolvedAt: new Date(),
            providerResolvedBy: params.resolvedBy || comment.providerResolvedBy || null,
          }
        : {
            providerResolved: false,
            providerResolvedAt: null,
            providerResolvedBy: null,
          },
    });
    return true;
  }

  public static async syncProviderResolution(sessionId: string): Promise<void> {
    const session = await prisma.aiPrReviewSession.findUnique({
      where: { id: sessionId },
      include: { integration: true },
    });
    if (!session) return;

    const published = await prisma.aiPrReviewComment.findMany({
      where: { sessionId, isPublished: true, bitbucketCommentId: { not: null } },
      select: { id: true, bitbucketCommentId: true, providerResolved: true },
    });
    if (!published.length) return;

    const remote = await VcsProviderService.listCommentResolutions(
      session.integration,
      session.repository,
      session.prNumber
    ).catch(() => []);
    if (!remote.length) return;

    const byId = new Map(remote.map((row) => [row.commentId, row]));
    for (const comment of published) {
      const remoteRow = byId.get(String(comment.bitbucketCommentId));
      if (!remoteRow) continue;
      if (remoteRow.resolved === comment.providerResolved) continue;
      await prisma.aiPrReviewComment.update({
        where: { id: comment.id },
        data: remoteRow.resolved
          ? {
              providerResolved: true,
              providerResolvedAt: new Date(),
              providerResolvedBy: remoteRow.resolvedBy,
            }
          : {
              providerResolved: false,
              providerResolvedAt: null,
              providerResolvedBy: null,
            },
      });
    }
  }

  public static async buildPublishedFollowUpSummary(params: {
    sessionId: string;
    previousHeadSha?: string | null;
    currentHeadSha?: string | null;
    integration: Parameters<typeof VcsProviderService.listCommitsBetween>[0];
    repository: string;
  }): Promise<string> {
    const comments = await prisma.aiPrReviewComment.findMany({
      where: { sessionId: params.sessionId, isPublished: true },
      include: { finding: true },
      orderBy: { publishedAt: 'asc' },
    });
    if (!comments.length) return '';

    let incrementalCommits: Array<{ hash: string; message: string; author?: string }> = [];
    if (params.previousHeadSha && params.currentHeadSha) {
      const commits = await VcsProviderService.listCommitsBetween(
        params.integration,
        params.repository,
        params.currentHeadSha,
        params.previousHeadSha,
        8
      ).catch(() => []);
      incrementalCommits = commits.map((commit) => ({
        hash: commit.sha,
        message: commit.message,
        author: commit.author,
      }));
    }

    const publishedComments: PublishedFollowUpComment[] = comments.map((comment) => ({
      id: comment.id,
      findingId: comment.findingId,
      filePath: comment.filePath,
      lineNumber: comment.lineNumber,
      body: comment.editedBody,
      providerResolved: comment.providerResolved,
      providerResolvedBy: comment.providerResolvedBy,
    }));

    return buildPublishedFollowUpSummary(
      publishedComments,
      comments
        .map((comment) => comment.finding)
        .filter((finding): finding is NonNullable<typeof finding> => Boolean(finding))
        .map((finding) => ({
          id: finding.id,
          fingerprint: finding.fingerprint,
          category: finding.category,
          title: finding.title,
          filePath: finding.filePath,
          status: finding.status,
          severity: finding.severity,
          evidence: finding.evidence,
        })),
      incrementalCommits
    );
  }

  public static async verifyPublishedComments(params: {
    orgId: string;
    sessionId: string;
    iterationNumber: number;
    headCommitSha?: string | null;
    changedFiles: string[];
    rawDiff: string;
    rediscoveredFindingIds: Set<string>;
  }) {
    await this.syncProviderResolution(params.sessionId);

    const comments = await prisma.aiPrReviewComment.findMany({
      where: { sessionId: params.sessionId, isPublished: true },
      include: { finding: true },
      orderBy: { publishedAt: 'asc' },
    });
    const changed = new Set(params.changedFiles.map((file) => file.toLowerCase()));
    const diffByPath = new Map(
      splitBitbucketDiffByFilePure(params.rawDiff).map((chunk) => [chunk.filePath.toLowerCase(), chunk.diffChunk])
    );

    const rows = [];
    for (const comment of comments) {
      const finding = comment.finding;
      let outcome: FollowUpOutcome = 'STILL_OPEN';
      let evidence = 'Published comment has not been verified against the current head.';

      if (finding && ['DISMISSED', 'FALSE_POSITIVE'].includes(finding.status)) {
        outcome = 'FIXED';
        evidence = `Finding was ${finding.status.toLowerCase().replace('_', ' ')} by a reviewer.`;
      } else if (finding) {
        const rediscovered = params.rediscoveredFindingIds.has(finding.id);
        if (finding.status === 'RESOLVED') {
          outcome = 'FIXED';
          evidence = finding.evidence;
        } else if (finding.status === 'REOPENED') {
          outcome = 'REOPENED';
          evidence = finding.evidence;
        } else if (ACTIVE_FINDING_STATUSES.has(finding.status)) {
          const filePath = (finding.filePath || comment.filePath || '').toLowerCase();
          const diffChunk = filePath ? diffByPath.get(filePath) : undefined;
          if (filePath && changed.has(filePath) && diffChunk) {
            const verification = await AiReviewAgentsService.verifyFindingResolution({
              orgId: params.orgId,
              findingTitle: finding.title,
              findingDescription: `${finding.description}\nPublished comment: ${comment.editedBody}`,
              filePath: finding.filePath || comment.filePath || filePath,
              fileDiffChunk: diffChunk,
            });
            evidence = verification.evidence;
            if (verification.resolved && !rediscovered) {
              outcome = 'FIXED';
              await prisma.aiPrReviewFinding.update({
                where: { id: finding.id },
                data: {
                  status: 'RESOLVED',
                  evidence: `${finding.evidence}\n[Iteration ${params.iterationNumber} Follow-up Verified] ${verification.evidence}`,
                },
              });
            } else {
              outcome = rediscovered ? 'STILL_OPEN' : 'STILL_OPEN';
            }
          } else {
            outcome = outcomeForFindingStatus(finding.status, rediscovered);
            evidence = comment.providerResolved
              ? 'Developer marked the thread resolved, but the follow-up review could not verify a code fix.'
              : 'No verifying code change was found for this published comment.';
          }
        }
      } else {
        const filePath = (comment.filePath || '').toLowerCase();
        const diffChunk = filePath ? diffByPath.get(filePath) : undefined;
        if (filePath && changed.has(filePath) && diffChunk) {
          const verification = await AiReviewAgentsService.verifyFindingResolution({
            orgId: params.orgId,
            findingTitle: 'Published review comment',
            findingDescription: comment.editedBody,
            filePath: comment.filePath || filePath,
            fileDiffChunk: diffChunk,
          });
          outcome = verification.resolved ? 'FIXED' : 'STILL_OPEN';
          evidence = verification.evidence;
        } else {
          evidence = comment.providerResolved
            ? 'Developer marked the thread resolved, but the follow-up review could not verify a code fix.'
            : 'Custom published comment is still awaiting a verified fix.';
        }
      }

      await prisma.aiPrReviewComment.update({
        where: { id: comment.id },
        data: {
          followUpOutcome: outcome,
          followUpEvidence: evidence,
          followUpHeadSha: params.headCommitSha || null,
        },
      });

      rows.push({
        commentId: comment.id,
        findingId: comment.findingId,
        severity: finding?.severity || null,
        title: finding?.title || comment.editedBody.slice(0, 120),
        filePath: comment.filePath,
        lineNumber: comment.lineNumber,
        providerResolved: comment.providerResolved,
        providerResolvedBy: comment.providerResolvedBy,
        outcome,
        evidence,
      });
    }

    const newFindings = await prisma.aiPrReviewFinding.count({
      where: { sessionId: params.sessionId, firstDetectedIteration: params.iterationNumber },
    });

    return summarizeFollowUpRows(rows, newFindings, params.headCommitSha);
  }

  public static async resolveVerifiedThreads(params: {
    orgId: string;
    sessionId: string;
    actorId?: string | null;
    iterationId?: string | null;
  }): Promise<{ resolved: number; failed: number }> {
    const session = await prisma.aiPrReviewSession.findUnique({
      where: { id: params.sessionId },
      include: { integration: true },
    });
    if (!session) return { resolved: 0, failed: 0 };

    const comments = await prisma.aiPrReviewComment.findMany({
      where: {
        sessionId: params.sessionId,
        isPublished: true,
        bitbucketCommentId: { not: null },
        followUpOutcome: 'FIXED',
      },
      include: { finding: true },
    });

    let resolved = 0;
    let failed = 0;
    for (const comment of comments) {
      if (comment.finding && comment.finding.status !== 'RESOLVED' && !['DISMISSED', 'FALSE_POSITIVE'].includes(comment.finding.status)) {
        continue;
      }
      if (comment.providerResolved) {
        resolved++;
        continue;
      }
      try {
        await VcsProviderService.resolveReviewComment(
          session.integration,
          session.repository,
          session.prNumber,
          String(comment.bitbucketCommentId)
        );
        await prisma.aiPrReviewComment.update({
          where: { id: comment.id },
          data: {
            providerResolved: true,
            providerResolvedAt: new Date(),
            providerResolvedBy: 'Nxt Work Suite',
          },
        });
        resolved++;
      } catch (err: any) {
        failed++;
        await prisma.aiPrReviewAuditLog.create({
          data: {
            orgId: params.orgId,
            sessionId: params.sessionId,
            iterationId: params.iterationId || null,
            actorId: params.actorId || null,
            action: 'FOLLOW_UP_THREAD_RESOLVE_FAILED',
            details: {
              commentId: comment.id,
              providerCommentId: comment.bitbucketCommentId,
              error: err?.message || 'resolve failed',
            },
          },
        }).catch(() => undefined);
      }
    }

    if (resolved || failed) {
      await prisma.aiPrReviewAuditLog.create({
        data: {
          orgId: params.orgId,
          sessionId: params.sessionId,
          iterationId: params.iterationId || null,
          actorId: params.actorId || null,
          action: 'FOLLOW_UP_THREADS_RESOLVED',
          details: { resolved, failed },
        },
      }).catch(() => undefined);
    }

    return { resolved, failed };
  }
}
