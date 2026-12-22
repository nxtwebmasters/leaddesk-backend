-- ai_generated_code: Per-tenant Google / Microsoft Calendar OAuth app credentials
CREATE TABLE IF NOT EXISTS "organization_calendar_oauth_configs" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL UNIQUE,
  "googleClientId" TEXT,
  "googleClientSecretEncrypted" TEXT,
  "microsoftClientId" TEXT,
  "microsoftClientSecretEncrypted" TEXT,
  "microsoftTenantId" TEXT NOT NULL DEFAULT 'common',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "organization_calendar_oauth_configs_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
