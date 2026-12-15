import { z } from 'zod';

export const INTEGRATION_PROVIDERS = [
  'GITHUB',
  'GITLAB',
  'BITBUCKET',
  'JIRA',
  'LINEAR',
  'SLACK',
  'TEAMS',
  'CLICKUP',
  'GENERIC_REST',
  'OPSTOOL',
] as const;

export const INTAKE_ROLES = ['SOURCE', 'TARGET'] as const;

export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export const PR_STATUSES = ['OPEN', 'MERGED', 'CLOSED', 'DRAFT'] as const;
export type PrStatus = (typeof PR_STATUSES)[number];

export const IntegrationConfigSchema = z.object({
  prSlaHours: z.coerce.number().int().min(1).max(168).default(24),
  repositories: z.array(z.string().trim()).optional(),
  channelId: z.string().trim().optional(),
  channelName: z.string().trim().optional(),
  baseApiUrl: z.string().trim().url('Invalid API base URL').optional().or(z.literal('')),
  webhookUrl: z.string().trim().url('Invalid webhook URL').optional().or(z.literal('')),
  apiEmail: z.string().trim().optional(),
  jqlFilter: z.string().trim().optional(),
  // Jira deployment: AUTO detects Cloud vs Data Center from the site
  jiraDeployment: z.enum(['AUTO', 'CLOUD', 'DATA_CENTER']).optional(),
  linearTeamKey: z.string().trim().optional(),
  autoFollowUpOnStall: z.boolean().default(true),
  autoSync: z.boolean().default(true),
  bidirectionalSync: z.boolean().default(true),
  // Universal intake: opt-in roles for this integration and provider-specific connector settings
  roles: z.array(z.enum(INTAKE_ROLES)).optional(),
  connector: z.record(z.any()).optional(),
});

export const createIntegrationSchema = z.object({
  provider: z.enum(INTEGRATION_PROVIDERS),
  name: z.string().trim().min(2, 'Integration name must be at least 2 characters'),
  webhookSecret: z.string().trim().optional().nullable(),
  apiKey: z.string().trim().optional().nullable(),
  externalOrg: z.string().trim().optional().nullable(),
  orgId: z.string().uuid().optional().nullable(),
  workspaceId: z.string().uuid().optional().nullable(),
  config: IntegrationConfigSchema.partial().optional(),
});

export type CreateIntegrationInput = z.infer<typeof createIntegrationSchema>;

export const updateIntegrationSchema = z.object({
  name: z.string().trim().min(2).optional(),
  isEnabled: z.boolean().optional(),
  webhookSecret: z.string().trim().optional().nullable(),
  apiKey: z.string().trim().optional().nullable(),
  externalOrg: z.string().trim().optional().nullable(),
  orgId: z.string().uuid().optional().nullable(),
  workspaceId: z.string().uuid().optional().nullable(),
  config: IntegrationConfigSchema.partial().optional(),
});

export type UpdateIntegrationInput = z.infer<typeof updateIntegrationSchema>;

// Archive / restore a batch of tracked pull requests
export const pullRequestIdsSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, 'Select at least one pull request').max(200, 'Select at most 200 pull requests at a time'),
});

export interface PrWatchdogStats {
  totalTracked: number;
  openCount: number;
  stalledCount: number;
  mergedCount: number;
  avgReviewLatencyMinutes: number;
  slaBreachRatePercent: number;
  archivedCount: number;
  repositories: Array<{
    repository: string;
    openPrs: number;
    stalledPrs: number;
    avgLatencyMinutes: number;
  }>;
}

/**
 * Resolves the Bitbucket REST API base URL and whether it targets Bitbucket Cloud.
 * Normalizes mistakenly entered web/endpoint URLs (e.g. bitbucket.org or .../2.0/user)
 * to https://api.bitbucket.org/2.0.
 */
export function resolveBitbucketBaseUrl(rawBaseApiUrl?: string | null): {
  baseUrl: string;
  isCloud: boolean;
} {
  const trimmed = (rawBaseApiUrl || 'https://api.bitbucket.org/2.0').trim().replace(/\/$/, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname === 'bitbucket.org' || parsed.hostname === 'api.bitbucket.org') {
      return { baseUrl: 'https://api.bitbucket.org/2.0', isCloud: true };
    }
    return { baseUrl: trimmed, isCloud: false };
  } catch {
    return {
      baseUrl: trimmed,
      isCloud: trimmed.includes('bitbucket.org'),
    };
  }
}
