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
