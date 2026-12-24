import { z } from 'zod';

export const EMAIL_PROVIDER_PRESETS = [
  'CUSTOM',
  'GMAIL',
  'OUTLOOK_365',
  'SENDGRID',
  'RESEND',
  'AWS_SES',
  'MAILGUN',
  'POSTMARK',
] as const;

export type EmailProviderPreset = (typeof EMAIL_PROVIDER_PRESETS)[number];

export interface EmailPresetDefaults {
  preset: EmailProviderPreset;
  label: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  hint: string;
}

export const EMAIL_PRESET_CATALOG: EmailPresetDefaults[] = [
  {
    preset: 'CUSTOM',
    label: 'Custom SMTP Relay',
    smtpHost: '',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Connect any internal or cloud SMTP server (STARTTLS on 587 or SSL on 465).',
  },
  {
    preset: 'GMAIL',
    label: 'Gmail / Google Workspace',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Use your Google account email and a 16-character App Password (2-Step Verification required).',
  },
  {
    preset: 'OUTLOOK_365',
    label: 'Microsoft 365 / Exchange Online',
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Enable Authenticated SMTP on the mailbox in Microsoft 365 Admin Center.',
  },
  {
    preset: 'RESEND',
    label: 'Resend SMTP',
    smtpHost: 'smtp.resend.com',
    smtpPort: 465,
    smtpSecure: true,
    hint: 'Username is "resend" and Password is your Resend API key (re_...).',
  },
  {
    preset: 'SENDGRID',
    label: 'Twilio SendGrid',
    smtpHost: 'smtp.sendgrid.net',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Username is "apikey" and Password is your SendGrid API key (SG...).',
  },
  {
    preset: 'AWS_SES',
    label: 'Amazon SES',
    smtpHost: 'email-smtp.us-east-1.amazonaws.com',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Adjust AWS region in host and use IAM SMTP credentials (not AWS access keys).',
  },
  {
    preset: 'MAILGUN',
    label: 'Mailgun SMTP',
    smtpHost: 'smtp.mailgun.org',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Use your Mailgun domain SMTP login and password.',
  },
  {
    preset: 'POSTMARK',
    label: 'Postmark',
    smtpHost: 'smtp.postmarkapp.com',
    smtpPort: 587,
    smtpSecure: false,
    hint: 'Use your Postmark Server API Token for both Username and Password.',
  },
];

export const UpdateOrgEmailConfigSchema = z.object({
  isEnabled: z.boolean().optional(),
  isSystemDefault: z.boolean().optional(),
  providerPreset: z.enum(EMAIL_PROVIDER_PRESETS).optional(),
  smtpHost: z.string().trim().max(255).optional().nullable().or(z.literal('')),
  smtpPort: z.coerce.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().trim().max(255).optional().nullable().or(z.literal('')),
  smtpPass: z.string().max(1024).optional().nullable(),
  smtpFromName: z.string().trim().max(120).optional(),
  smtpFromEmail: z
    .string()
    .trim()
    .email('Invalid From email address')
    .optional()
    .nullable()
    .or(z.literal('')),
  replyTo: z
    .string()
    .trim()
    .email('Invalid Reply-To email address')
    .optional()
    .nullable()
    .or(z.literal('')),
});

export type UpdateOrgEmailConfigInput = z.infer<typeof UpdateOrgEmailConfigSchema>;

export const TestOrgEmailSchema = z.object({
  toEmail: z.string().trim().email('Please provide a valid recipient email address'),
});

export type EmailTemplateType =
  | 'INVITATION'
  | 'WELCOME'
  | 'PASSWORD_RESET'
  | 'EMAIL_VERIFICATION'
  | 'SECURITY_ALERT'
  | 'NOTIFICATION'
  | 'TASK_ASSIGNED'
  | 'WEEKLY_DIGEST'
  | 'TEST';

export interface PersonalSmtpOverride {
  smtpHost?: string | null;
  smtpPort?: number | null;
  smtpSecure?: boolean | null;
  smtpUser?: string | null;
  smtpPass?: string | null;
  smtpFrom?: string | null;
}

export interface SendCentralEmailOptions {
  to: string | string[];
  subject: string;
  htmlBody: string;
  textBody: string;
  orgId?: string | null;
  userId?: string | null;
  templateType: EmailTemplateType;
  personalOverride?: PersonalSmtpOverride | null;
  skipLog?: boolean;
}
