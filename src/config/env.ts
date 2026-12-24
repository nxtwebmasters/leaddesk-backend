import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

// ai_generated_code: Treat blank Compose/.env values as unset so schema defaults still apply
const rawEnv: NodeJS.ProcessEnv = { ...process.env };
for (const [key, value] of Object.entries(rawEnv)) {
  if (value === '') delete rawEnv[key];
}

// ai_generated_code: z.coerce.boolean() reads the text "false" as true, so boolean settings are parsed by value
const envBoolean = (defaultValue: boolean) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']))
    .transform((value) => ['true', '1', 'yes', 'on'].includes(value))
    .default(defaultValue ? 'true' : 'false');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET must be at least 16 characters'),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 characters'),
  JWT_ACCESS_EXPIRY: z.string().default('15m'),
  JWT_REFRESH_EXPIRY: z.string().default('30d'),
  INITIAL_OWNER_EMAIL: z.string().email().default('lead@example.com'),
  INITIAL_OWNER_PASSWORD: z.string().min(8).default('ChangeMeImmediately123!'),
  INITIAL_OWNER_NAME: z.string().default('Team Lead'),
  INITIAL_OWNER_TIMEZONE: z.string().default('Asia/Karachi'),
  INITIAL_SUPER_ADMIN_EMAIL: z.string().email().default('platform@example.com'),
  INITIAL_SUPER_ADMIN_PASSWORD: z.string().min(8).default('ChangeMeImmediately123!'),
  INITIAL_SUPER_ADMIN_NAME: z.string().default('Platform Super Admin'),
  STORAGE_DRIVER: z.enum(['local', 'minio', 's3']).default('local'),
  STORAGE_LOCAL_PATH: z.string().default('./uploads'),
  // ai_generated_code: Self-hosted MinIO/S3-compatible object storage configuration (no AWS required)
  STORAGE_MINIO_ENDPOINT: z.string().optional(),
  STORAGE_MINIO_BUCKET: z.string().default('leaddesk'),
  STORAGE_MINIO_REGION: z.string().default('us-east-1'),
  STORAGE_MINIO_ACCESS_KEY: z.string().optional(),
  STORAGE_MINIO_SECRET_KEY: z.string().optional(),
  CORS_ORIGIN: z.string().default('http://localhost:4200'),
  // ai_generated_code: Comma-separated browser extension IDs permitted for CORS in production
  ALLOWED_EXTENSION_IDS: z.string().optional(),
  ALLOW_PRIVATE_URLS: envBoolean(false),
  // Number of reverse proxies in front of the API. The bundled Nginx is 1; add 1 for a load balancer or CDN before it.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),
  APP_URL: z.string().default('http://localhost:4200'),
  // ai_generated_code: Dedicated master encryption key decoupled from JWT_ACCESS_SECRET
  ENCRYPTION_MASTER_KEY: z.string().optional(),
  VAPID_PUBLIC_KEY: z.string().default('BJOGCNTZjCBaU70HIeXw47o5Y0aXDEYgm-vizoICOrUvIYf6g0uJEo_mEBHzbrNQeDE92fu1Ka5b8Gc7vq6cw84'),
  VAPID_PRIVATE_KEY: z.string().default('93QNPZcybAmqHolE4Q-L3S-MqkihvtlHdscP4CjBF0g'),
  VAPID_SUBJECT: z.string().default('mailto:lead@example.com'),
  // New accounts must confirm their email address. Turn off only when no SMTP server is available.
  REQUIRE_EMAIL_VERIFICATION: envBoolean(true),
  PR_REVIEW_MAX_DIFF_BYTES: z.coerce.number().default(180000),
});

const parsed = envSchema.safeParse(rawEnv);

if (!parsed.success) {
  console.error('❌ Invalid environment configuration:', parsed.error.format());
  process.exit(1);
}

// ai_generated_code: Reject insecure default secrets in production deployments
if (parsed.data.NODE_ENV === 'production') {
  const insecureIssues: string[] = [];
  if (parsed.data.INITIAL_OWNER_PASSWORD === 'ChangeMeImmediately123!') {
    insecureIssues.push('INITIAL_OWNER_PASSWORD must not use the hardcoded default in production.');
  }
  if (parsed.data.INITIAL_SUPER_ADMIN_PASSWORD === 'ChangeMeImmediately123!') {
    insecureIssues.push('INITIAL_SUPER_ADMIN_PASSWORD must not use the hardcoded default in production.');
  }
  if (parsed.data.VAPID_PRIVATE_KEY === '93QNPZcybAmqHolE4Q-L3S-MqkihvtlHdscP4CjBF0g') {
    insecureIssues.push('VAPID_PRIVATE_KEY must be explicitly configured in production.');
  }
  if (!parsed.data.ENCRYPTION_MASTER_KEY || parsed.data.ENCRYPTION_MASTER_KEY.length < 32) {
    insecureIssues.push('ENCRYPTION_MASTER_KEY must be set to a dedicated 32+ character key in production.');
  }
  if (insecureIssues.length > 0) {
    console.error('❌ Production security configuration violation:', insecureIssues.join(' '));
    process.exit(1);
  }
}

export const env = parsed.data;
