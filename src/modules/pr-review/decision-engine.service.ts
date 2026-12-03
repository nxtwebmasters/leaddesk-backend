import type {
  CriterionStatusType,
  FindingSeverityType,
  ReviewRecommendationType,
} from './pr-review.types';

export interface PolicyRules {
  requireJiraIssue: boolean;
  blockApprovalOnCritical: boolean;
  blockApprovalOnHigh: boolean;
  blockApprovalOnUnsatisfiedCriteria: boolean;
  blockApprovalOnFailedTests: boolean;
}

export interface DecisionEvaluationInput {
  policy: PolicyRules;
  hasJiraContext: boolean;
  findings: Array<{ severity: FindingSeverityType | string; status: string }>;
  criteria: Array<{ status: CriterionStatusType | string; isMandatory: boolean }>;
  testRuns: Array<{ status: string }>;
  incompleteAgents?: string[];
}

export interface DecisionEvaluationResult {
  recommendation: ReviewRecommendationType;
  reasons: string[];
  blockingReasons: string[];
}

const ACTIVE_FINDING_STATUSES = new Set(['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED']);

/**
 * Deterministic, policy-driven decision recommendation engine.
 * Never relies on a raw numeric score as the sole approval gate.
 */
export function evaluateReviewDecision(input: DecisionEvaluationInput): DecisionEvaluationResult {
  const { policy, hasJiraContext, findings, criteria, testRuns, incompleteAgents = [] } = input;
  const activeFindings = findings.filter((f) => ACTIVE_FINDING_STATUSES.has(f.status));

  const criticalCount = activeFindings.filter((f) => f.severity === 'CRITICAL').length;
  const highCount = activeFindings.filter((f) => f.severity === 'HIGH').length;
  const mediumCount = activeFindings.filter((f) => f.severity === 'MEDIUM').length;

  const failedTests = testRuns.filter((t) => t.status === 'FAILED' || t.status === 'ERROR' || t.status === 'TIMED_OUT');
  const unsatisfiedMandatory = criteria.filter(
    (c) => c.isMandatory && (c.status === 'NOT_SATISFIED' || c.status === 'PARTIALLY_SATISFIED')
  );
  const unverifiedMandatory = criteria.filter((c) => c.isMandatory && c.status === 'UNVERIFIED');

  const blockingReasons: string[] = [];
  const reasons: string[] = [];

  if (policy.blockApprovalOnCritical && criticalCount > 0) {
    blockingReasons.push(`${criticalCount} open CRITICAL finding(s) detected.`);
  }
  if (policy.blockApprovalOnHigh && highCount > 0) {
    blockingReasons.push(`${highCount} open HIGH-severity finding(s) detected.`);
  }
  if (policy.blockApprovalOnUnsatisfiedCriteria && unsatisfiedMandatory.length > 0) {
    blockingReasons.push(
      `${unsatisfiedMandatory.length} mandatory acceptance criterion/criteria not fully satisfied.`
    );
  }
  if (policy.blockApprovalOnFailedTests && failedTests.length > 0) {
    blockingReasons.push(`${failedTests.length} automated test execution(s) failed.`);
  }

  if (blockingReasons.length > 0) {
    return {
      recommendation: 'REQUEST_CHANGES',
      reasons: blockingReasons,
      blockingReasons,
    };
  }

  if (incompleteAgents.length > 0) {
    const incompleteReason = `Core review agent(s) did not complete: ${incompleteAgents.join(', ')}. Re-run the review or explicitly accept the incomplete review before approving.`;
    return {
      recommendation: 'NEEDS_MORE_INFORMATION',
      reasons: [incompleteReason],
      blockingReasons: [incompleteReason],
    };
  }

  if (policy.requireJiraIssue && !hasJiraContext) {
    reasons.push('No linked Jira issue was found to verify functional requirements.');
    return {
      recommendation: 'NEEDS_MORE_INFORMATION',
      reasons,
      blockingReasons: [],
    };
  }

  if (unverifiedMandatory.length > 0 && criteria.every((c) => c.status !== 'SATISFIED')) {
    reasons.push(`${unverifiedMandatory.length} mandatory criteria remain UNVERIFIED from code alone.`);
    return {
      recommendation: 'NEEDS_MORE_INFORMATION',
      reasons,
      blockingReasons: [],
    };
  }

  if (mediumCount > 0 || unverifiedMandatory.length > 0) {
    if (mediumCount > 0) reasons.push(`${mediumCount} medium-severity finding(s) warrant reviewer feedback.`);
    if (unverifiedMandatory.length > 0) reasons.push(`${unverifiedMandatory.length} criteria could not be fully verified statically.`);
    return {
      recommendation: 'COMMENT_ONLY',
      reasons,
      blockingReasons: [],
    };
  }

  reasons.push('No blocking defects, security risks, failed tests, or unsatisfied mandatory criteria detected.');
  return {
    recommendation: 'APPROVE',
    reasons,
    blockingReasons: [],
  };
}
