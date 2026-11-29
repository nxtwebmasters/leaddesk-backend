import { z } from 'zod';

export const INTEGRATION_PROVIDERS = [
  'GITHUB',
  'GITLAB',
  'BITBUCKET',
  'JIRA',
  'LINEAR',
  'SLACK',
  'TEAMS',
] as const;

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
  linearTeamKey: z.string().trim().optional(),
  autoFollowUpOnStall: z.boolean().default(true),
  autoSync: z.boolean().default(true),
  bidirectionalSync: z.boolean().default(true),
});

export const createIntegrationSchema = z.object({
  provider: z.enum(INTEGRATION_PROVIDERS),
  name: z.string().trim().min(2, 'Integration name must be at least 2 characters'),
  webhookSecret: z.string().trim().optional().nullable(),
  apiKey: z.string().trim().optional().nullable(),
  externalOrg: z.string().trim().optional().nullable(),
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
  workspaceId: z.string().uuid().optional().nullable(),
  config: IntegrationConfigSchema.partial().optional(),
});

export type UpdateIntegrationInput = z.infer<typeof updateIntegrationSchema>;

export interface PrWatchdogStats {
  totalTracked: number;
  openCount: number;
  stalledCount: number;
  mergedCount: number;
  avgReviewLatencyMinutes: number;
  slaBreachRatePercent: number;
  repositories: Array<{
    repository: string;
    openPrs: number;
    stalledPrs: number;
    avgLatencyMinutes: number;
  }>;
}
