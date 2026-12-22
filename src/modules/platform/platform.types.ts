import { z } from 'zod';

export const CreatePlatformTenantSchema = z.object({
  name: z.string().trim().min(2, 'Organization name must be at least 2 characters'),
  domain: z.string().trim().optional(),
  ownerEmail: z.string().trim().email('Valid owner email is required'),
  ownerName: z.string().trim().optional(),
});

export const PlatformTenantQuerySchema = z.object({
  q: z.string().trim().optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});

export const PlatformSmtpDefaultSchema = z.object({
  isSystemDefault: z.boolean(),
});

export const PlatformSsoConfigSchema = z.object({
  ssoEnabled: z.boolean().default(false),
  ssoProvider: z.enum(['OKTA', 'AZURE_AD', 'GOOGLE', 'GENERIC_SAML']).optional().nullable(),
  ssoEntityId: z.string().trim().optional().nullable(),
  ssoLoginUrl: z.string().trim().url('Single Sign-On URL must be a valid URL').optional().nullable().or(z.literal('')),
  ssoCert: z.string().trim().optional().nullable().or(z.literal('')),
  ssoMetadataUrl: z.string().trim().url().optional().nullable().or(z.literal('')),
  enforceSso: z.boolean().default(false),
  requireMfa: z.boolean().optional(),
  mfaRememberDays: z.number().int().min(0).max(90).optional(),
  allowedDomains: z.array(z.string().trim().toLowerCase()).default([]),
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'Provide a valid operator domain such as example.com')
    .optional()
    .nullable()
    .or(z.literal('')),
});

export const PlatformLogQuerySchema = z.object({
  q: z.string().trim().optional(),
  action: z.string().trim().optional(),
  entityType: z.string().trim().optional(),
  status: z.enum(['SENT', 'FAILED']).optional(),
  templateType: z.string().trim().optional(),
  failedOnly: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((value) => value === true || value === 'true' || value === '1'),
  limit: z.coerce.number().int().min(1).max(200).default(10),
  offset: z.coerce.number().int().min(0).default(0),
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
});

export type CreatePlatformTenantInput = z.infer<typeof CreatePlatformTenantSchema>;
export type PlatformTenantQuery = z.infer<typeof PlatformTenantQuerySchema>;
export type PlatformLogQuery = z.infer<typeof PlatformLogQuerySchema>;
