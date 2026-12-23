import { z } from 'zod';
import {
  redactSecretsPure,
  sanitizeUntrustedContentPure,
} from './pr-review-utils';
import { estimateModelCostUsd, modelMatchesProvider } from '../../common/ai/ai-model-catalog';

export const CRITERION_STATUSES = [
  'SATISFIED',
  'PARTIALLY_SATISFIED',
  'NOT_SATISFIED',
  'UNVERIFIED',
  'NOT_APPLICABLE',
] as const;
export type CriterionStatusType = (typeof CRITERION_STATUSES)[number];

export const FINDING_SEVERITIES = [
  'CRITICAL',
  'HIGH',
  'MEDIUM',
  'LOW',
  'INFORMATIONAL',
] as const;
export type FindingSeverityType = (typeof FINDING_SEVERITIES)[number];

export const FINDING_STATUSES = [
  'OPEN',
  'ACKNOWLEDGED',
  'IN_PROGRESS',
  'RESOLVED',
  'REOPENED',
  'DISMISSED',
  'FALSE_POSITIVE',
] as const;
export type FindingStatusType = (typeof FINDING_STATUSES)[number];

export const REVIEW_RECOMMENDATIONS = [
  'APPROVE',
  'REQUEST_CHANGES',
  'COMMENT_ONLY',
  'NEEDS_MORE_INFORMATION',
] as const;
export type ReviewRecommendationType = (typeof REVIEW_RECOMMENDATIONS)[number];

export const REVIEW_DECISION_ACTIONS = [
  'SAVE_DRAFT',
  'APPROVE',
  'REQUEST_CHANGES',
  'COMMENT_ONLY',
  'CANCEL',
] as const;
export type ReviewDecisionActionType = (typeof REVIEW_DECISION_ACTIONS)[number];

export const REVIEW_AGENT_NAMES = [
  'RequirementsReviewAgent',
  'FunctionalReviewAgent',
  'BusinessLogicReviewAgent',
  'CodeQualityReviewAgent',
  'ArchitectureReviewAgent',
  'SecurityReviewAgent',
  'DatabaseReviewAgent',
  'ApiContractReviewAgent',
  'QaTestingAgent',
  'RegressionAnalysisAgent',
] as const;
export type ReviewAgentName = (typeof REVIEW_AGENT_NAMES)[number];

export const SEVERITY_WEIGHT: Record<FindingSeverityType, number> = {
  CRITICAL: 5,
  HIGH: 4,
  MEDIUM: 3,
  LOW: 2,
  INFORMATIONAL: 1,
};

export interface BitbucketCommitInfo {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export interface BitbucketDiffStatEntry {
  status: string;
  linesAdded: number;
  linesRemoved: number;
  oldPath?: string;
  newPath?: string;
  filePath: string;
}

export interface BitbucketExistingComment {
  id: number | string;
  author: string;
  body: string;
  filePath?: string | null;
  lineNumber?: number | null;
  createdOn: string;
  resolved?: boolean;
  resolvedBy?: string | null;
}

export interface BitbucketPrContext {
  workspace: string;
  repository: string;
  prNumber: number;
  title: string;
  description: string;
  sourceBranch: string;
  destinationBranch: string;
  headCommitSha: string;
  baseCommitSha?: string;
  state: string;
  author: string;
  reviewers: string[];
  approvals: string[];
  commits: BitbucketCommitInfo[];
  diffStats: BitbucketDiffStatEntry[];
  changedFiles: string[];
  rawDiff: string;
  diffTruncated: boolean;
  totalDiffBytes: number;
  existingComments: BitbucketExistingComment[];
  prUrl: string;
}

export interface JiraIssueContext {
  key: string;
  issueType: string;
  summary: string;
  description: string;
  acceptanceCriteria: string[];
  status: string;
  priority: string;
  labels: string[];
  parentKey?: string;
  parentSummary?: string;
  subtasks: Array<{ key: string; summary: string; status: string }>;
  linkedIssues: Array<{ key: string; relation: string; summary: string; status: string }>;
  comments: Array<{ author: string; body: string; created: string }>;
  attachments: Array<{ filename: string; mimeType: string; size: number }>;
  browseUrl?: string;
}

export interface RepositoryContextFile {
  path: string;
  reason: string;
  content: string;
  truncated: boolean;
}

export interface SolutionKnowledgeMatch {
  id: string;
  entityType: string;
  title: string;
  content: string;
  excerpt: string;
  similarity: number;
  repository: string;
  sourceRef?: string | null;
  pinned?: boolean;
}

export interface FullReviewContext {
  pullRequestWatchId: string;
  orgId: string;
  integrationId: string;
  bitbucket: BitbucketPrContext;
  jiraIssues: JiraIssueContext[];
  hasJiraContext: boolean;
  linkedJiraKeys: string[];
  repositoryFiles: RepositoryContextFile[];
  solutionDocs: SolutionKnowledgeMatch[];
  standardsSummary: string;
  dependencySignals: string[];
  historicalSummary: string;
  publishedFollowUpSummary?: string;
  overflowDiffSummary?: string;
  cachedAt: string;
}

export interface AgentCriterionOutput {
  jiraIssueKey?: string | null;
  criterionKey: string;
  title: string;
  description: string;
  status: CriterionStatusType;
  isMandatory: boolean;
  evidenceSummary: string;
  reasoning: string;
  mappedFiles: string[];
}

export interface AgentFindingOutput {
  category: string;
  title: string;
  description: string;
  severity: FindingSeverityType;
  confidence: number;
  filePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
  evidence: string;
  relatedCriterion?: string | null;
  businessImpact?: string | null;
  recommendedCorrection?: string | null;
  suggestedComment?: string | null;
}

export interface AgentTestScenarioOutput {
  kind: 'UNIT' | 'INTEGRATION' | 'API' | 'BROWSER_FUNCTIONAL' | 'REGRESSION';
  name: string;
  description: string;
  generatedSpec?: string;
}

export interface AgentExecutionResult {
  agentName: ReviewAgentName;
  assessmentSummary: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  findings: AgentFindingOutput[];
  criteria?: AgentCriterionOutput[];
  testScenarios?: AgentTestScenarioOutput[];
  highlights?: string[];
  impactedAreas?: string[];
  provider?: string;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  attempts?: number; // total API calls for this agent, retries included
  usedFallback?: boolean; // true when the agent ran on a fallback route
}

export const startReviewSchema = z.object({
  triggerType: z.enum(['MANUAL', 'RE_RUN', 'JIRA_LINKED']).default('MANUAL'),
  jiraKeys: z.array(z.string().trim().min(2)).optional(),
  proceedWithoutJira: z.boolean().optional(),
  reviewDepth: z.enum(['LIGHT', 'STANDARD', 'DEEP']).optional(),
});

export const linkJiraSchema = z.object({
  jiraKeys: z.array(z.string().trim().regex(/^[A-Z][A-Z0-9]+-\d+$/i, 'Invalid Jira key format (e.g. ENG-123)')),
  reRunReview: z.boolean().default(false),
});

export const updateFindingSchema = z.object({
  status: z.enum(FINDING_STATUSES).optional(),
  severity: z.enum(FINDING_SEVERITIES).optional(),
  dismissReason: z.string().trim().max(2000).optional(),
});

export const upsertCommentSchema = z.object({
  commentType: z.enum(['GENERAL', 'INLINE']).default('INLINE'),
  filePath: z.string().trim().optional().nullable(),
  lineNumber: z.coerce.number().int().positive().optional().nullable(),
  editedBody: z.string().trim().min(1, 'Comment body cannot be empty').max(15000),
  isSelected: z.boolean().optional(),
});

export const editCommentSchema = z.object({
  editedBody: z.string().trim().min(1).max(15000).optional(),
  isSelected: z.boolean().optional(),
  filePath: z.string().trim().optional().nullable(),
  lineNumber: z.coerce.number().int().positive().optional().nullable(),
});

export const saveDraftSchema = z.object({
  draftSummary: z.string().max(30000).optional(),
  recommendedDecision: z.enum(REVIEW_RECOMMENDATIONS).optional(),
  notes: z.string().max(5000).optional(),
});

export const publishDecisionSchema = z.object({
  action: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT_ONLY']),
  confirmed: z.literal(true, {
    errorMap: () => ({ message: 'Explicit human confirmation is required before publishing to Bitbucket.' }),
  }),
  generalSummary: z.string().max(30000).optional(),
  selectedCommentIds: z.array(z.string().uuid()).optional(),
  expectedHeadCommitSha: z.string().trim().optional().nullable(),
  allowStaleHead: z.boolean().optional(),
  // Lets the lead approve even when core review agents did not complete (recorded in the decision notes)
  acceptIncompleteReview: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
  notes: z.string().max(5000).optional(),
  // ai_generated_code: optional merge after APPROVE (strategy chosen by lead; branch deletion is opt-in)
  mergeAfterApprove: z.boolean().optional(),
  mergeStrategy: z.enum(['MERGE_COMMIT', 'SQUASH']).optional(),
  deleteSourceBranch: z.boolean().optional(),
});

// ai_generated_code: merge strategies supported across Bitbucket, GitHub and GitLab
export type MergeStrategyType = 'MERGE_COMMIT' | 'SQUASH';

// ai_generated_code: result of a provider merge call
export interface PullRequestMergeResult {
  merged: boolean;
  pending?: boolean;
  mergeCommitSha?: string | null;
  branchDeleted?: boolean | null;
  branchDeleteError?: string | null;
}

// Multi-model routing: LIGHT and PRIMARY review agents each get a provider+model and an ordered fallback list
export const REVIEW_TIERS = ['LIGHT', 'PRIMARY'] as const;
export type ReviewTier = (typeof REVIEW_TIERS)[number];

export const AI_ROUTE_PROVIDERS = ['GEMINI', 'OPENAI', 'ANTHROPIC', 'GROQ', 'OPENAI_COMPATIBLE'] as const;

const providerModelSchema = z.object({
  provider: z.enum(AI_ROUTE_PROVIDERS),
  model: z.string().trim().min(2).max(100),
});

const reviewTierRouteBaseSchema = providerModelSchema.extend({
  fallbacks: z.array(providerModelSchema).max(3).default([]),
});

export const reviewRoutingSchema = z
  .object({
    LIGHT: reviewTierRouteBaseSchema.optional(),
    PRIMARY: reviewTierRouteBaseSchema.optional(),
  })
  .superRefine((routing, ctx) => {
    for (const tier of REVIEW_TIERS) {
      const route = routing[tier];
      if (!route) continue;
      const all = [{ provider: route.provider, model: route.model }, ...route.fallbacks];
      all.forEach((entry, idx) => {
        if (!modelMatchesProvider(entry.provider, entry.model)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${tier}: model "${entry.model}" does not belong to provider ${entry.provider}`,
            path: [tier, idx === 0 ? 'model' : `fallbacks.${idx - 1}.model`],
          });
        }
      });
    }
  })
  .nullable()
  .optional();

export type ReviewRoutingConfig = z.infer<typeof reviewRoutingSchema>;

export const updatePolicySchema = z.object({
  repository: z.string().trim().min(1).default('*'),
  reviewDepth: z.enum(['LIGHT', 'STANDARD', 'DEEP']).optional(),
  autoReviewOnWebhook: z.boolean().optional(),
  requireJiraIssue: z.boolean().optional(),
  blockApprovalOnCritical: z.boolean().optional(),
  blockApprovalOnHigh: z.boolean().optional(),
  blockApprovalOnUnsatisfiedCriteria: z.boolean().optional(),
  blockApprovalOnFailedTests: z.boolean().optional(),
  enableSandboxTests: z.boolean().optional(),
  customInstructions: z.string().max(15000).optional().nullable(),
  knowledgeBasePaths: z.array(z.string().trim().min(1)).optional(),
  agentModelOverrides: z.record(z.string()).optional().nullable(),
  routing: reviewRoutingSchema,
  maxDiffBytes: z.coerce.number().int().min(10000).max(1000000).optional(),
  tokenBudget: z.coerce.number().int().min(4000).max(500000).optional(),
});

export const KB_DOC_TYPES = [
  'BUSINESS_PLAN',
  'SOLUTION_PLAN',
  'REPO_DOC',
  'RFC',
  'DECISION',
  'NOTE',
] as const;

export const upsertKnowledgeDocSchema = z.object({
  id: z.string().uuid().optional(),
  entityType: z.enum(KB_DOC_TYPES).default('SOLUTION_PLAN'),
  title: z.string().trim().min(2, 'Title must be at least 2 characters').max(250),
  content: z.string().trim().min(10, 'Content must be at least 10 characters').max(100000),
  repository: z.string().trim().min(1).default('*'),
  pinned: z.boolean().default(true),
  tags: z.array(z.string().trim()).optional(),
});

export const syncRepoKnowledgeSchema = z.object({
  integrationId: z.string().uuid(),
  repository: z.string().trim().min(2),
  branch: z.string().trim().optional(),
  paths: z.array(z.string().trim().min(1)).optional(),
});

export const redactSecrets = redactSecretsPure;
export const sanitizeUntrustedContent = sanitizeUntrustedContentPure;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateCostUsd(model: string, promptTokens: number, completionTokens: number): number {
  return estimateModelCostUsd(model, promptTokens, completionTokens);
}
