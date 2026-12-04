import { z } from 'zod';

const idString = z.union([z.string(), z.number()]).transform((v) => String(v));

export const conversionSettingsSchema = z.object({
  projectKey: z.string().trim().min(1).optional(),
  issueType: z.string().trim().min(1).optional(),
  issueTypeMap: z.record(z.string()).optional(),
  sprintMode: z.enum(['NONE', 'ACTIVE', 'NEXT', 'PICK']).optional(),
  boardId: idString.optional(),
  sprintId: idString.optional(),
  labels: z.array(z.string().trim().min(1)).max(30).optional(),
  components: z.array(z.string().trim().min(1)).max(30).optional(),
  assigneeAccountId: z.string().trim().min(1).optional(),
  priorityMap: z.record(z.string()).optional(),
  // Create-screen field values keyed by target field id (Jira custom and standard fields)
  fields: z.record(z.unknown()).optional(),
});

export type ConversionSettingsInput = z.infer<typeof conversionSettingsSchema>;

export const listItemsQuerySchema = z.object({
  status: z.enum(['NEW', 'TRIAGED', 'CONVERTED', 'IGNORED']).optional(),
  sourceId: z.string().uuid().optional(),
  type: z.string().trim().optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  search: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const convertItemSchema = z.object({
  targetIntegrationId: z.string().uuid(),
  profileId: z.string().uuid().optional(),
  settings: conversionSettingsSchema.optional(),
  saveAsProfile: z
    .object({
      name: z.string().trim().min(2).max(80),
      isDefault: z.boolean().default(false),
    })
    .optional(),
  // Guided conversion choices. Every one is optional; leaving them out keeps the original one-click behavior.
  attachments: z
    .array(z.object({ url: z.string().min(1), mode: z.enum(['UPLOAD', 'LINK', 'SKIP']) }))
    .max(50)
    .optional(),
  comment: z.string().trim().min(1).max(10000).optional(),
  relateTo: z
    .object({ issueKey: z.string().trim().min(1).max(50), linkType: z.string().trim().min(1).max(100) })
    .optional(),
  statusSyncEnabled: z.boolean().optional(),
  notifySourceEnabled: z.boolean().optional(),
});

export const targetFieldsQuerySchema = z.object({
  projectKey: z.string().trim().min(1),
  issueType: z.string().trim().optional(),
});

export const targetUsersQuerySchema = z.object({
  projectKey: z.string().trim().optional(),
  q: z.string().trim().max(100).default(''),
});

export const duplicateCheckSchema = z.object({
  targetIntegrationId: z.string().uuid(),
  projectKey: z.string().trim().min(1),
});

export const linkExistingSchema = z.object({
  targetIntegrationId: z.string().uuid(),
  issueKey: z.string().trim().min(1).max(50),
  addRemoteLink: z.boolean().default(false),
  comment: z.string().trim().min(1).max(10000).optional(),
  statusSyncEnabled: z.boolean().optional(),
  notifySourceEnabled: z.boolean().optional(),
});

export const linkCommentSchema = z.object({ text: z.string().trim().min(1).max(10000) });

export const linkTransitionSchema = z.object({
  transitionId: z.string().trim().min(1),
  fields: z.record(z.unknown()).optional(),
  comment: z.string().trim().max(10000).optional(),
});

export const linkAttachmentsSchema = z.object({
  urls: z.array(z.string().min(1)).min(1).max(50),
});

export const linkSyncSchema = z
  .object({ statusSyncEnabled: z.boolean().optional(), notifySourceEnabled: z.boolean().optional() })
  .refine((v) => v.statusSyncEnabled !== undefined || v.notifySourceEnabled !== undefined, {
    message: 'Provide statusSyncEnabled and/or notifySourceEnabled',
  });

export const syncSourceSchema = z.object({
  full: z.boolean().default(false),
});

export const targetOptionsQuerySchema = z.object({
  kind: z.enum(['projects', 'issueTypes', 'boards', 'sprints']),
  projectKey: z.string().trim().optional(),
  boardId: z.string().trim().optional(),
});

export const createProfileSchema = z.object({
  targetIntegrationId: z.string().uuid(),
  name: z.string().trim().min(2).max(80),
  isDefault: z.boolean().default(false),
  settings: conversionSettingsSchema,
});

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  isDefault: z.boolean().optional(),
  settings: conversionSettingsSchema.optional(),
});
