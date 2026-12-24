import { z } from 'zod';

export const NOTIFICATION_EVENT_TYPES = [
  'DAILY_KICKOFF',
  'MEETING_ALERT',
  'FOLLOWUP_SWEEP',
  'REMINDER',
  'TASK_ASSIGNED',
  'GENERAL',
] as const;

export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export const NOTIFICATION_CHANNELS = [
  'ALL',
  'WEB_PUSH',
  'EMAIL',
  'NTFY',
  'SLACK',
  'DISCORD',
  'TEAMS',
  'TELEGRAM',
  'WEBHOOK',
] as const;

export type NotificationTestChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const SubscribePushBodySchema = z.object({
  endpoint: z.string().url('Invalid push endpoint URL'),
  keys: z.object({
    p256dh: z.string().min(1, 'p256dh key is required'),
    auth: z.string().min(1, 'auth secret is required'),
  }),
  userAgent: z.string().optional(),
  deviceName: z.string().trim().max(80).optional(),
});

export type SubscribePushBody = z.infer<typeof SubscribePushBodySchema>;

export const UnsubscribePushBodySchema = z.object({
  endpoint: z.string().url('Invalid push endpoint URL'),
});

export type UnsubscribePushBody = z.infer<typeof UnsubscribePushBodySchema>;

export const RenameDeviceBodySchema = z.object({
  deviceName: z.string().trim().min(1, 'Device name is required').max(80),
});

export const UpdateNotificationPreferencesSchema = z.object({
  inAppEnabled: z.boolean().optional(),
  webPushEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  ntfyEnabled: z.boolean().optional(),
  slackEnabled: z.boolean().optional(),
  discordEnabled: z.boolean().optional(),
  teamsEnabled: z.boolean().optional(),
  telegramEnabled: z.boolean().optional(),
  webhookEnabled: z.boolean().optional(),

  emailAddress: z.string().trim().email('Invalid notification email').optional().nullable().or(z.literal('')),
  smtpHost: z.string().trim().optional().nullable().or(z.literal('')),
  smtpPort: z.coerce.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().trim().optional().nullable().or(z.literal('')),
  smtpPass: z.string().optional().nullable(),
  smtpFrom: z.string().trim().optional().nullable().or(z.literal('')),

  ntfyTopicUrl: z.string().trim().url('Invalid ntfy topic URL').optional().nullable().or(z.literal('')),
  ntfyToken: z.string().optional().nullable(),
  slackWebhookUrl: z.string().trim().url('Invalid Slack webhook URL').optional().nullable().or(z.literal('')),
  discordWebhookUrl: z.string().trim().url('Invalid Discord webhook URL').optional().nullable().or(z.literal('')),
  teamsWebhookUrl: z.string().trim().url('Invalid Microsoft Teams webhook URL').optional().nullable().or(z.literal('')),
  telegramBotToken: z.string().optional().nullable(),
  telegramChatId: z.string().trim().optional().nullable().or(z.literal('')),
  webhookUrl: z.string().trim().url('Invalid Webhook URL').optional().nullable().or(z.literal('')),
  webhookSecret: z.string().optional().nullable(),

  enabledTypes: z.array(z.enum(NOTIFICATION_EVENT_TYPES)).optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/, 'Format HH:MM required').optional(),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/, 'Format HH:MM required').optional(),
  bypassQuietForUrgent: z.boolean().optional(),
  morningBriefTime: z.string().regex(/^\d{2}:\d{2}$/, 'Format HH:MM required').optional(),
  eodSweepTime: z.string().regex(/^\d{2}:\d{2}$/, 'Format HH:MM required').optional(),
  workDays: z.array(z.number().int().min(0).max(6)).optional(),
  weeklyDigestEnabled: z.boolean().optional(),
  weeklyDigestDay: z.number().int().min(0).max(6).optional(),
  weeklyDigestTime: z.string().regex(/^\d{2}:\d{2}$/, 'Format HH:MM required').optional(),
  weeklyDigestAudience: z.enum(['CTO', 'PRODUCT', 'TEAM']).optional(),
});

export type UpdateNotificationPreferencesInput = z.infer<typeof UpdateNotificationPreferencesSchema>;

export const TestNotificationBodySchema = z.object({
  channel: z.enum(NOTIFICATION_CHANNELS).default('ALL'),
  title: z.string().trim().max(120).optional(),
  body: z.string().trim().max(500).optional(),
});

export interface AppNotificationDto {
  id: string;
  title: string;
  body: string;
  type: string;
  isRead: boolean;
  actionUrl?: string | null;
  createdAt: Date;
}

export interface SendNotificationPayload {
  title: string;
  body: string;
  type?: NotificationEventType;
  actionUrl?: string;
  urgent?: boolean;
  forceChannels?: NotificationTestChannel[];
  data?: Record<string, any>;
  /** Longer text for the email; other channels use body */
  emailBody?: string;
  /** Slack buttons handled by the interactive actions endpoint; value is the ID of the record */
  slackActions?: Array<{ actionId: string; label: string; value: string }>;
  /** Links an in-app alert to a PR so it can be marked read when the PR is acted on */
  pullRequestWatchId?: string;
}
