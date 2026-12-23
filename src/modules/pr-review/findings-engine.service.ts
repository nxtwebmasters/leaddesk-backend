import { prisma } from '../../common/prisma';
import { AiReviewAgentsService } from './ai-review-agents.service';
import { matchPublishedFindingByLocation } from './pr-review-followup';
import {
  computeFindingFingerprintPure,
  consolidateAgentFindingsPure,
  splitBitbucketDiffByFilePure,
} from './pr-review-utils';
import {
  AgentExecutionResult,
  AgentFindingOutput,
  FindingSeverityType,
} from './pr-review.types';

export interface ConsolidatedFindingCandidate extends AgentFindingOutput {
  fingerprint: string;
  agentName: string;
  mergedAgents: string[];
}

export const computeFindingFingerprint = computeFindingFingerprintPure;

export function consolidateAgentFindings(
  agentResults: AgentExecutionResult[]
): ConsolidatedFindingCandidate[] {
  return consolidateAgentFindingsPure(agentResults) as ConsolidatedFindingCandidate[];
}

export class FindingsEngineService {
  /**
   * Persists consolidated findings for an iteration, reconciling against previous iterations:
   * - Rediscovered resolved findings are marked REOPENED.
   * - Human-dismissed / false-positive findings preserve their status.
   * - Previous open findings NOT rediscovered are marked RESOLVED ONLY if the file was updated in this iteration's diff
   *   (evidence of change); otherwise they remain OPEN so issues are never silently lost.
   */
  public static async reconcileAndPersistFindings(params: {
    orgId: string;
    sessionId: string;
    iterationId: string;
    iterationNumber: number;
    changedFilesInIteration: string[];
    rawDiff: string;
    agentResults: AgentExecutionResult[];
    followUp?: boolean;
  }) {
    const { orgId, sessionId, iterationId, iterationNumber, changedFilesInIteration, rawDiff, agentResults, followUp } = params;
    const consolidated = consolidateAgentFindings(agentResults);
    const existingFindings = await prisma.aiPrReviewFinding.findMany({
      where: { sessionId },
    });

    const existingByFp = new Map(existingFindings.map((f) => [f.fingerprint, f]));
    const publishedFindingIds = new Set(
      (
        await prisma.aiPrReviewComment.findMany({
          where: { sessionId, isPublished: true, findingId: { not: null } },
          select: { findingId: true },
        })
      )
        .map((comment) => comment.findingId)
        .filter((id): id is string => Boolean(id))
    );
    const publishedFindings = existingFindings.filter((finding) => publishedFindingIds.has(finding.id));
    const matchedPublishedIds = new Set<string>();
    const detectedFpSet = new Set<string>();
    const changedSet = new Set(changedFilesInIteration.map((p) => p.toLowerCase()));
    const diffChunksByPath = new Map(
      splitBitbucketDiffByFilePure(rawDiff).map((c) => [c.filePath.toLowerCase(), c.diffChunk])
    );

    const persistedFindings = [];
    let reopenedCount = 0;
    let resolvedCount = 0;
    let newCount = 0;

    for (const candidate of consolidated) {
      detectedFpSet.add(candidate.fingerprint);
      let prev = existingByFp.get(candidate.fingerprint);
      if (!prev && followUp) {
        const relocated = matchPublishedFindingByLocation(candidate, publishedFindings, matchedPublishedIds);
        if (relocated) {
          prev = relocated;
          detectedFpSet.add(relocated.fingerprint);
        }
      }
      if (prev && publishedFindingIds.has(prev.id)) matchedPublishedIds.add(prev.id);

      if (!prev) {
        newCount++;
        const created = await prisma.aiPrReviewFinding.create({
          data: {
            sessionId,
            latestIterationId: iterationId,
            fingerprint: candidate.fingerprint,
            agentName: candidate.agentName,
            mergedAgents: candidate.mergedAgents,
            category: candidate.category,
            title: candidate.title,
            description: candidate.description,
            severity: candidate.severity,
            aiOriginalSeverity: candidate.severity,
            confidence: candidate.confidence,
            filePath: candidate.filePath || null,
            lineStart: candidate.lineStart || null,
            lineEnd: candidate.lineEnd || null,
            evidence: candidate.evidence,
            relatedCriterion: candidate.relatedCriterion || null,
            businessImpact: candidate.businessImpact || null,
            recommendedCorrection: candidate.recommendedCorrection || null,
            suggestedComment: candidate.suggestedComment || null,
            status: 'OPEN',
            firstDetectedIteration: iterationNumber,
            lastDetectedIteration: iterationNumber,
          },
        });
        persistedFindings.push(created);
      } else {
        // Preserve DISMISSED / FALSE_POSITIVE decisions made by human reviewers
        let nextStatus = prev.status;
        if (prev.status === 'RESOLVED') {
          nextStatus = 'REOPENED';
          reopenedCount++;
        }

        const updated = await prisma.aiPrReviewFinding.update({
          where: { id: prev.id },
          data: {
            latestIterationId: iterationId,
            mergedAgents: Array.from(new Set([...prev.mergedAgents, ...candidate.mergedAgents])),
            description: candidate.description,
            aiOriginalSeverity: candidate.severity,
            confidence: candidate.confidence,
            lineStart: candidate.lineStart ?? prev.lineStart,
            lineEnd: candidate.lineEnd ?? prev.lineEnd,
            evidence: candidate.evidence,
            recommendedCorrection: candidate.recommendedCorrection || prev.recommendedCorrection,
            suggestedComment: candidate.suggestedComment || prev.suggestedComment,
            status: nextStatus,
            lastDetectedIteration: iterationNumber,
          },
        });
        persistedFindings.push(updated);
      }
    }

    // Reconcile prior active findings not present in this iteration using two-phase diff verification
    let verifiedCount = 0;
    for (const prev of existingFindings) {
      if (detectedFpSet.has(prev.fingerprint)) continue;
      if (!['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED'].includes(prev.status)) continue;

      const lowerFile = prev.filePath ? prev.filePath.toLowerCase() : '';
      const fileWasTouched = Boolean(lowerFile && changedSet.has(lowerFile));
      const fileDiffChunk = lowerFile ? diffChunksByPath.get(lowerFile) : undefined;

      const verifyLimit = followUp ? Number.POSITIVE_INFINITY : 10;
      const shouldVerifyPublished = Boolean(followUp && publishedFindingIds.has(prev.id));
      if (fileWasTouched && fileDiffChunk && (verifiedCount < verifyLimit || shouldVerifyPublished)) {
        verifiedCount++;
        const verification = await AiReviewAgentsService.verifyFindingResolution({
          orgId,
          findingTitle: prev.title,
          findingDescription: prev.description,
          filePath: prev.filePath!,
          fileDiffChunk,
        });

        if (verification.resolved) {
          resolvedCount++;
          await prisma.aiPrReviewFinding.update({
            where: { id: prev.id },
            data: {
              status: 'RESOLVED',
              evidence: `${prev.evidence}\n[Iteration ${iterationNumber} Verified Resolved] ${verification.evidence}`,
            },
          });
        } else {
          await prisma.aiPrReviewFinding.update({
            where: { id: prev.id },
            data: {
              evidence: `${prev.evidence}\n[Iteration ${iterationNumber} Verification] ${verification.evidence}`,
            },
          });
        }
      }
      // If the file was not touched or verification could not confirm fix, keep OPEN
    }

    return {
      findings: persistedFindings,
      stats: {
        totalCurrent: consolidated.length,
        newCount,
        reopenedCount,
        resolvedCount,
      },
    };
  }

  public static summarizeCounts(findings: Array<{ severity: FindingSeverityType | string; status: string }>) {
    const active = findings.filter((f) =>
      ['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED'].includes(f.status)
    );
    return {
      critical: active.filter((f) => f.severity === 'CRITICAL').length,
      high: active.filter((f) => f.severity === 'HIGH').length,
      medium: active.filter((f) => f.severity === 'MEDIUM').length,
      low: active.filter((f) => f.severity === 'LOW').length,
      informational: active.filter((f) => f.severity === 'INFORMATIONAL').length,
      totalActive: active.length,
    };
  }
}
