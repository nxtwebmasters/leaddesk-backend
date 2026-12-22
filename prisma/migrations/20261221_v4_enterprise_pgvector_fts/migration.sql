-- ai_generated_code: PostgreSQL-first Enterprise V4 migration (pgvector, BackgroundJob queue, SAML replay, AI metering, Calendar OAuth, Automation rules, Evidence journal, and tsvector GIN indexes)

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pgvector extension not available on this PostgreSQL server; falling back to float8[] vectors';
END $$;

-- Additive columns used by V4 hardening
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "domainVerifiedAt" TIMESTAMP(3);
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "domainVerificationToken" TEXT;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "monthlyAiBudgetUsd" DOUBLE PRECISION;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "monthlyAiTokenLimit" INTEGER;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "extensionTokenExpiresAt" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "extensionTokenScopes" TEXT[] DEFAULT ARRAY['capture:write','meetings:write','tasks:read']::TEXT[];
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "familyId" UUID;
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "replacedByTokenHash" TEXT;
ALTER TABLE "org_memberships" ADD COLUMN IF NOT EXISTS "externalId" TEXT;
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "morningBriefTime" TEXT NOT NULL DEFAULT '09:00';
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "eodSweepTime" TEXT NOT NULL DEFAULT '17:00';
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "workDays" INTEGER[] DEFAULT ARRAY[1,2,3,4,5];
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "weeklyDigestEnabled" BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "weeklyDigestDay" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "weeklyDigestTime" TEXT NOT NULL DEFAULT '16:00';
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "weeklyDigestAudience" TEXT NOT NULL DEFAULT 'CTO';
ALTER TABLE "reminders" ADD COLUMN IF NOT EXISTS "reminderType" TEXT NOT NULL DEFAULT 'CUSTOM';
ALTER TABLE "semantic_memories" ADD COLUMN IF NOT EXISTS "visibility" TEXT NOT NULL DEFAULT 'ORG';
ALTER TABLE "semantic_memories" ADD COLUMN IF NOT EXISTS "ownerUserId" UUID;
ALTER TABLE "semantic_memories" ADD COLUMN IF NOT EXISTS "embeddingModel" TEXT;
ALTER TABLE "intake_items" ADD COLUMN IF NOT EXISTS "aiTriageData" JSONB;
ALTER TABLE "intake_items" ADD COLUMN IF NOT EXISTS "aiTriagedAt" TIMESTAMP(3);
ALTER TABLE "intake_items" ADD COLUMN IF NOT EXISTS "duplicateCandidates" JSONB;
ALTER TABLE "deployments" ADD COLUMN IF NOT EXISTS "teamId" UUID;
ALTER TABLE "deployments" ADD COLUMN IF NOT EXISTS "pullRequestWatchId" UUID;
ALTER TABLE "meetings" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
ALTER TABLE "inbox_items" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "saml_auth_requests" (
  "id" UUID PRIMARY KEY,
  "requestId" TEXT NOT NULL UNIQUE,
  "orgId" UUID NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "saml_auth_requests_orgId_expiresAt_idx" ON "saml_auth_requests" ("orgId", "expiresAt");

CREATE TABLE IF NOT EXISTS "saml_assertion_replays" (
  "id" UUID PRIMARY KEY,
  "assertionId" TEXT NOT NULL UNIQUE,
  "orgId" UUID NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "saml_assertion_replays_expiresAt_idx" ON "saml_assertion_replays" ("expiresAt");

CREATE TABLE IF NOT EXISTS "sso_auth_codes" (
  "id" UUID PRIMARY KEY,
  "codeHash" TEXT NOT NULL UNIQUE,
  "userId" UUID NOT NULL,
  "orgId" UUID NOT NULL,
  "accessToken" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "sso_auth_codes_expiresAt_idx" ON "sso_auth_codes" ("expiresAt");

CREATE TABLE IF NOT EXISTS "rate_limit_buckets" (
  "id" UUID PRIMARY KEY,
  "bucketKey" TEXT NOT NULL UNIQUE,
  "count" INTEGER NOT NULL DEFAULT 1,
  "resetAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "rate_limit_buckets_resetAt_idx" ON "rate_limit_buckets" ("resetAt");

CREATE TABLE IF NOT EXISTS "background_jobs" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID,
  "type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 5,
  "lockedAt" TIMESTAMP(3),
  "lockedBy" TEXT,
  "lastError" TEXT,
  "idempotencyKey" TEXT UNIQUE,
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "background_jobs_status_runAt_idx" ON "background_jobs" ("status", "runAt");
CREATE INDEX IF NOT EXISTS "background_jobs_orgId_type_status_idx" ON "background_jobs" ("orgId", "type", "status");

CREATE TABLE IF NOT EXISTS "semantic_memory_chunks" (
  "id" UUID PRIMARY KEY,
  "memoryId" UUID NOT NULL,
  "chunkIndex" INTEGER NOT NULL,
  "content" TEXT NOT NULL,
  "embedding" DOUBLE PRECISION[] NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("memoryId", "chunkIndex")
);
CREATE INDEX IF NOT EXISTS "semantic_memory_chunks_memoryId_idx" ON "semantic_memory_chunks" ("memoryId");

CREATE TABLE IF NOT EXISTS "daily_coach_caches" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "dateKey" TEXT NOT NULL,
  "briefJson" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("orgId", "userId", "dateKey")
);

CREATE TABLE IF NOT EXISTS "ai_usage_logs" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "userId" UUID,
  "module" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "promptTokens" INTEGER NOT NULL DEFAULT 0,
  "completionTokens" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "ai_usage_logs_orgId_createdAt_idx" ON "ai_usage_logs" ("orgId", "createdAt");
CREATE INDEX IF NOT EXISTS "ai_usage_logs_orgId_module_idx" ON "ai_usage_logs" ("orgId", "module");

CREATE TABLE IF NOT EXISTS "ai_pr_review_learned_rules" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "repository" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "pattern" TEXT NOT NULL,
  "guidance" TEXT NOT NULL,
  "sourceCount" INTEGER NOT NULL DEFAULT 1,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "ai_pr_review_learned_rules_orgId_repository_isActive_idx" ON "ai_pr_review_learned_rules" ("orgId", "repository", "isActive");

CREATE TABLE IF NOT EXISTS "ai_pr_review_context_caches" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "pullRequestWatchId" UUID NOT NULL,
  "headCommitSha" TEXT NOT NULL,
  "cacheKey" TEXT NOT NULL UNIQUE,
  "contextJson" JSONB NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "ai_pr_review_context_caches_pullRequestWatchId_idx" ON "ai_pr_review_context_caches" ("pullRequestWatchId");
CREATE INDEX IF NOT EXISTS "ai_pr_review_context_caches_expiresAt_idx" ON "ai_pr_review_context_caches" ("expiresAt");

CREATE TABLE IF NOT EXISTS "calendar_connections" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "accountEmail" TEXT,
  "calendarId" TEXT NOT NULL DEFAULT 'primary',
  "accessTokenEncrypted" TEXT NOT NULL,
  "refreshTokenEncrypted" TEXT,
  "tokenExpiresAt" TIMESTAMP(3),
  "deltaSyncToken" TEXT,
  "autoShieldFocusTime" BOOLEAN NOT NULL DEFAULT FALSE,
  "focusBlockMinutes" INTEGER NOT NULL DEFAULT 90,
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("userId", "provider")
);
CREATE INDEX IF NOT EXISTS "calendar_connections_orgId_userId_idx" ON "calendar_connections" ("orgId", "userId");

CREATE TABLE IF NOT EXISTS "pre_meeting_dossiers" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "meetingId" UUID NOT NULL UNIQUE,
  "attendees" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "summary" TEXT NOT NULL,
  "dossierJson" JSONB NOT NULL,
  "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "pre_meeting_dossiers_orgId_userId_idx" ON "pre_meeting_dossiers" ("orgId", "userId");

CREATE TABLE IF NOT EXISTS "automation_rules" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "triggerType" TEXT NOT NULL,
  "conditionsJson" JSONB NOT NULL,
  "actionType" TEXT NOT NULL,
  "actionConfigJson" JSONB NOT NULL,
  "autopilot" BOOLEAN NOT NULL DEFAULT FALSE,
  "isEnabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "automation_rules_orgId_isEnabled_triggerType_idx" ON "automation_rules" ("orgId", "isEnabled", "triggerType");

CREATE TABLE IF NOT EXISTS "automation_execution_logs" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "ruleId" UUID NOT NULL,
  "targetEntityType" TEXT NOT NULL,
  "targetEntityId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "draftMessage" TEXT,
  "resultJson" JSONB,
  "executedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "automation_execution_logs_orgId_status_executedAt_idx" ON "automation_execution_logs" ("orgId", "status", "executedAt");
CREATE INDEX IF NOT EXISTS "automation_execution_logs_ruleId_targetEntityId_idx" ON "automation_execution_logs" ("ruleId", "targetEntityId");

CREATE TABLE IF NOT EXISTS "member_evidence_entries" (
  "id" UUID PRIMARY KEY,
  "orgId" UUID NOT NULL,
  "leadId" UUID NOT NULL,
  "memberId" UUID NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "impactLevel" TEXT NOT NULL DEFAULT 'MEDIUM',
  "sourceType" TEXT,
  "sourceId" TEXT,
  "sourceUrl" TEXT,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "member_evidence_entries_orgId_leadId_memberId_occurredAt_idx" ON "member_evidence_entries" ("orgId", "leadId", "memberId", "occurredAt");

-- Full-text GIN search indexes across core leadership tables
CREATE INDEX IF NOT EXISTS idx_tasks_fts ON "tasks" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("assigneeName", '')));
CREATE INDEX IF NOT EXISTS idx_notes_fts ON "notes" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("content", '')));
CREATE INDEX IF NOT EXISTS idx_meetings_fts ON "meetings" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("notesMarkdown", '')));
CREATE INDEX IF NOT EXISTS idx_followups_fts ON "follow_ups" USING GIN (to_tsvector('english', coalesce("subject", '') || ' ' || coalesce("contactName", '') || ' ' || coalesce("context", '')));
CREATE INDEX IF NOT EXISTS idx_contacts_fts ON "contacts" USING GIN (to_tsvector('english', coalesce("name", '') || ' ' || coalesce("role", '') || ' ' || coalesce("organization", '') || ' ' || coalesce("email", '')));
CREATE INDEX IF NOT EXISTS idx_decisions_fts ON "decisions" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '')));
CREATE INDEX IF NOT EXISTS idx_pull_requests_fts ON "pull_request_watches" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("repository", '') || ' ' || coalesce("authorUsername", '')));
CREATE INDEX IF NOT EXISTS idx_intake_items_fts ON "intake_items" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("externalKey", '')));
CREATE INDEX IF NOT EXISTS idx_incidents_fts ON "incidents" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("serviceName", '')));
CREATE INDEX IF NOT EXISTS idx_objectives_fts ON "objectives" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '')));
CREATE INDEX IF NOT EXISTS idx_semantic_memories_fts ON "semantic_memories" USING GIN (to_tsvector('english', coalesce("title", '') || ' ' || coalesce("content", '')));
CREATE INDEX IF NOT EXISTS idx_semantic_chunks_fts ON "semantic_memory_chunks" USING GIN (to_tsvector('english', coalesce("content", '')));

-- ai_generated_code: Optional pgvector column + HNSW index for hybrid RAG (skipped if vector extension unavailable)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    ALTER TABLE "semantic_memories" ADD COLUMN IF NOT EXISTS "embeddingVec" vector(1536);
    CREATE INDEX IF NOT EXISTS idx_semantic_memories_hnsw ON "semantic_memories" USING hnsw ("embeddingVec" vector_cosine_ops);
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pgvector HNSW index skipped: %', SQLERRM;
END $$;
