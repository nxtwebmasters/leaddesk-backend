-- CreateEnum
CREATE TYPE "OrgRole" AS ENUM ('OWNER', 'ORG_ADMIN', 'DIRECTOR', 'MANAGER', 'MEMBER', 'GUEST_STAKEHOLDER', 'COMPLIANCE_AUDITOR');

-- CreateEnum
CREATE TYPE "PlatformRole" AS ENUM ('NONE', 'SUPER_ADMIN');

-- CreateEnum
CREATE TYPE "OrganizationStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('INBOX', 'PLANNED', 'IN_PROGRESS', 'WAITING', 'COMPLETED', 'CANCELLED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "Priority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "TaskType" AS ENUM ('TASK', 'DELEGATED', 'FOLLOW_UP', 'PERSONAL');

-- CreateEnum
CREATE TYPE "InboxItemType" AS ENUM ('TASK', 'NOTE', 'REMINDER', 'MEETING', 'DISCUSSION', 'IDEA', 'DECISION', 'FOLLOW_UP');

-- CreateEnum
CREATE TYPE "InboxItemStatus" AS ENUM ('NEW', 'PROCESSED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "FollowUpStatus" AS ENUM ('OPEN', 'WAITING', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MeetingStatus" AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReminderStatus" AS ENUM ('PENDING', 'SENT', 'DISMISSED');

-- CreateEnum
CREATE TYPE "CalendarEventType" AS ENUM ('MEETING', 'PERSONAL', 'TASK', 'REMINDER', 'OTHER');

-- CreateEnum
CREATE TYPE "IntegrationProvider" AS ENUM ('GITHUB', 'GITLAB', 'BITBUCKET', 'JIRA', 'LINEAR', 'SLACK', 'TEAMS', 'CLICKUP', 'GENERIC_REST', 'OPSTOOL');

-- CreateEnum
CREATE TYPE "IntakeTriageStatus" AS ENUM ('NEW', 'TRIAGED', 'CONVERTED', 'IGNORED');

-- CreateEnum
CREATE TYPE "PrStatus" AS ENUM ('OPEN', 'MERGED', 'CLOSED', 'DRAFT');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED');

-- CreateEnum
CREATE TYPE "DeploymentStatus" AS ENUM ('SUCCESS', 'FAILED', 'ROLLED_BACK');

-- CreateEnum
CREATE TYPE "DeploymentEnvironment" AS ENUM ('PRODUCTION', 'STAGING', 'CANARY');

-- CreateEnum
CREATE TYPE "IncidentSeverity" AS ENUM ('SEV1_CRITICAL', 'SEV2_HIGH', 'SEV3_MEDIUM', 'SEV4_LOW');

-- CreateEnum
CREATE TYPE "IncidentStatus" AS ENUM ('INVESTIGATING', 'IDENTIFIED', 'MITIGATED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "OkrLevel" AS ENUM ('ORGANIZATION', 'WORKSPACE', 'TEAM');

-- CreateEnum
CREATE TYPE "OkrStatus" AS ENUM ('ON_TRACK', 'AT_RISK', 'BEHIND', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AiReviewSessionStatus" AS ENUM ('IDLE', 'QUEUED', 'RUNNING', 'AWAITING_HUMAN_APPROVAL', 'DRAFT_SAVED', 'PUBLISHED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AiReviewAgentStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "CriterionStatus" AS ENUM ('SATISFIED', 'PARTIALLY_SATISFIED', 'NOT_SATISFIED', 'UNVERIFIED', 'NOT_APPLICABLE');

-- CreateEnum
CREATE TYPE "ReviewFindingSeverity" AS ENUM ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFORMATIONAL');

-- CreateEnum
CREATE TYPE "ReviewFindingStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'REOPENED', 'DISMISSED', 'FALSE_POSITIVE');

-- CreateEnum
CREATE TYPE "ReviewRecommendation" AS ENUM ('APPROVE', 'REQUEST_CHANGES', 'COMMENT_ONLY', 'NEEDS_MORE_INFORMATION');

-- CreateEnum
CREATE TYPE "ReviewDecisionAction" AS ENUM ('SAVE_DRAFT', 'APPROVE', 'REQUEST_CHANGES', 'COMMENT_ONLY', 'CANCEL');

-- CreateEnum
CREATE TYPE "TestRunStatus" AS ENUM ('GENERATED', 'RUNNING', 'PASSED', 'FAILED', 'NOT_EXECUTED', 'ERROR', 'TIMED_OUT');

-- CreateEnum
CREATE TYPE "TestRunKind" AS ENUM ('UNIT', 'INTEGRATION', 'API', 'BROWSER_FUNCTIONAL', 'REGRESSION', 'GENERATED_SPEC');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Karachi',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "platformRole" "PlatformRole" NOT NULL DEFAULT 'NONE',
    "calendarFeedToken" TEXT,
    "externalIcsUrl" TEXT,
    "extensionTokenHash" TEXT,
    "extensionTokenPrefix" TEXT,
    "extensionTokenExpiresAt" TIMESTAMP(3),
    "extensionTokenScopes" TEXT[] DEFAULT ARRAY['capture:write', 'meetings:write', 'tasks:read']::TEXT[],
    "externalId" TEXT,
    "mfaEnabled" BOOLEAN NOT NULL DEFAULT false,
    "mfaSecretEncrypted" TEXT,
    "mfaPendingSecretEncrypted" TEXT,
    "mfaBackupCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mfaVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "familyId" UUID,
    "replacedByTokenHash" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mfa_trusted_devices" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "deviceLabel" TEXT,
    "ipAddress" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,

    CONSTRAINT "mfa_trusted_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "password_reset_tokens" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbox_items" (
    "id" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "type" "InboxItemType" NOT NULL DEFAULT 'NOTE',
    "status" "InboxItemStatus" NOT NULL DEFAULT 'NEW',
    "source" TEXT DEFAULT 'WEB',
    "idempotencyKey" TEXT,
    "convertedEntityType" TEXT,
    "convertedEntityId" UUID,
    "archivedAt" TIMESTAMP(3),
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "userId" UUID NOT NULL,
    "orgId" UUID,

    CONSTRAINT "inbox_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tasks" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" "TaskStatus" NOT NULL DEFAULT 'INBOX',
    "priority" "Priority" NOT NULL DEFAULT 'MEDIUM',
    "type" "TaskType" NOT NULL DEFAULT 'TASK',
    "dueAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "assigneeName" TEXT,
    "assigneeEmail" TEXT,
    "sourceUrl" TEXT,
    "sourceSystem" TEXT,
    "externalKey" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "contactId" UUID,
    "workspaceId" UUID,
    "userId" UUID NOT NULL,
    "orgId" UUID,

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subtasks" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "isCompleted" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "taskId" UUID NOT NULL,

    CONSTRAINT "subtasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "follow_ups" (
    "id" UUID NOT NULL,
    "contactName" TEXT NOT NULL,
    "organization" TEXT,
    "subject" TEXT NOT NULL,
    "context" TEXT,
    "expectedOutcome" TEXT,
    "status" "FollowUpStatus" NOT NULL DEFAULT 'OPEN',
    "lastContactedAt" TIMESTAMP(3),
    "nextFollowUpAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "contactId" UUID,
    "userId" UUID NOT NULL,
    "taskId" UUID,
    "meetingId" UUID,
    "pullRequestWatchId" UUID,
    "orgId" UUID,

    CONSTRAINT "follow_ups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meetings" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" "MeetingStatus" NOT NULL DEFAULT 'SCHEDULED',
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "location" TEXT,
    "meetingUrl" TEXT,
    "participants" JSONB,
    "notesMarkdown" TEXT,
    "sourceSystem" TEXT,
    "externalMeetingId" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "workspaceId" UUID,
    "userId" UUID NOT NULL,
    "orgId" UUID,

    CONSTRAINT "meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_actions" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "ownerName" TEXT,
    "dueAt" TIMESTAMP(3),
    "isCompleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "meetingId" UUID NOT NULL,
    "taskId" UUID,

    CONSTRAINT "meeting_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "decisions" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID,
    "meetingId" UUID,

    CONSTRAINT "decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notes" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "isPinned" BOOLEAN NOT NULL DEFAULT false,
    "sourceUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "workspaceId" UUID,
    "userId" UUID NOT NULL,
    "orgId" UUID,

    CONSTRAINT "notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tags" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_tags" (
    "taskId" UUID NOT NULL,
    "tagId" UUID NOT NULL,

    CONSTRAINT "task_tags_pkey" PRIMARY KEY ("taskId","tagId")
);

-- CreateTable
CREATE TABLE "note_tags" (
    "noteId" UUID NOT NULL,
    "tagId" UUID NOT NULL,

    CONSTRAINT "note_tags_pkey" PRIMARY KEY ("noteId","tagId")
);

-- CreateTable
CREATE TABLE "calendar_events" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "eventType" "CalendarEventType" NOT NULL DEFAULT 'OTHER',
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3),
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "sourceUrl" TEXT,
    "sourceSystem" TEXT,
    "externalUid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "userId" UUID NOT NULL,
    "orgId" UUID,

    CONSTRAINT "calendar_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reminders" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "reminderType" TEXT NOT NULL DEFAULT 'CUSTOM',
    "remindAt" TIMESTAMP(3) NOT NULL,
    "status" "ReminderStatus" NOT NULL DEFAULT 'PENDING',
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,
    "taskId" UUID,
    "meetingId" UUID,
    "orgId" UUID,

    CONSTRAINT "reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attachments" (
    "id" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,
    "orgId" UUID,
    "taskId" UUID,
    "noteId" UUID,
    "meetingId" UUID,

    CONSTRAINT "attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contacts" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT,
    "organization" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "handle" TEXT,
    "notes" TEXT,
    "avatarUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "userId" UUID NOT NULL,
    "orgId" UUID,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "userAgent" TEXT,
    "deviceName" TEXT,
    "browser" TEXT,
    "os" TEXT,
    "lastSuccessAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "userId" UUID NOT NULL,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_notifications" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'GENERAL',
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "actionUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pullRequestWatchId" UUID,
    "userId" UUID NOT NULL,

    CONSTRAINT "app_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "id" UUID NOT NULL,
    "inAppEnabled" BOOLEAN NOT NULL DEFAULT true,
    "webPushEnabled" BOOLEAN NOT NULL DEFAULT true,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT false,
    "ntfyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "slackEnabled" BOOLEAN NOT NULL DEFAULT false,
    "discordEnabled" BOOLEAN NOT NULL DEFAULT false,
    "teamsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "telegramEnabled" BOOLEAN NOT NULL DEFAULT false,
    "webhookEnabled" BOOLEAN NOT NULL DEFAULT false,
    "emailAddress" TEXT,
    "smtpHost" TEXT,
    "smtpPort" INTEGER NOT NULL DEFAULT 587,
    "smtpSecure" BOOLEAN NOT NULL DEFAULT false,
    "smtpUser" TEXT,
    "smtpPassEncrypted" TEXT,
    "smtpFrom" TEXT,
    "ntfyTopicUrl" TEXT,
    "ntfyTokenEncrypted" TEXT,
    "slackWebhookUrl" TEXT,
    "discordWebhookUrl" TEXT,
    "teamsWebhookUrl" TEXT,
    "telegramBotTokenEncrypted" TEXT,
    "telegramChatId" TEXT,
    "webhookUrl" TEXT,
    "webhookSecretEncrypted" TEXT,
    "enabledTypes" TEXT[] DEFAULT ARRAY['DAILY_KICKOFF', 'MEETING_ALERT', 'FOLLOWUP_SWEEP', 'REMINDER', 'TASK_ASSIGNED', 'GENERAL']::TEXT[],
    "quietHoursEnabled" BOOLEAN NOT NULL DEFAULT false,
    "quietHoursStart" TEXT NOT NULL DEFAULT '22:00',
    "quietHoursEnd" TEXT NOT NULL DEFAULT '08:00',
    "bypassQuietForUrgent" BOOLEAN NOT NULL DEFAULT true,
    "morningBriefTime" TEXT NOT NULL DEFAULT '09:00',
    "eodSweepTime" TEXT NOT NULL DEFAULT '17:00',
    "workDays" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5]::INTEGER[],
    "weeklyDigestEnabled" BOOLEAN NOT NULL DEFAULT false,
    "weeklyDigestDay" INTEGER NOT NULL DEFAULT 5,
    "weeklyDigestTime" TEXT NOT NULL DEFAULT '16:00',
    "weeklyDigestAudience" TEXT NOT NULL DEFAULT 'CTO',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "userId" UUID NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_delivery_logs" (
    "id" UUID NOT NULL,
    "notificationId" UUID,
    "channel" TEXT NOT NULL,
    "target" TEXT,
    "status" TEXT NOT NULL,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,

    CONSTRAINT "notification_delivery_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "domain" TEXT,
    "domainVerifiedAt" TIMESTAMP(3),
    "domainVerificationToken" TEXT,
    "logoUrl" TEXT,
    "status" "OrganizationStatus" NOT NULL DEFAULT 'ACTIVE',
    "monthlyAiBudgetUsd" DOUBLE PRECISION,
    "monthlyAiTokenLimit" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "ssoEnabled" BOOLEAN NOT NULL DEFAULT false,
    "ssoProvider" TEXT,
    "ssoEntityId" TEXT,
    "ssoLoginUrl" TEXT,
    "ssoAcsUrl" TEXT,
    "ssoCert" TEXT,
    "ssoMetadataUrl" TEXT,
    "enforceSso" BOOLEAN NOT NULL DEFAULT false,
    "requireMfa" BOOLEAN NOT NULL DEFAULT false,
    "mfaRememberDays" INTEGER NOT NULL DEFAULT 30,
    "allowedDomains" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "scimEnabled" BOOLEAN NOT NULL DEFAULT false,
    "scimApiKey" TEXT,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_ai_configs" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "apiKeyEncrypted" TEXT,
    "model" TEXT NOT NULL,
    "baseUrl" TEXT,
    "lastTestedAt" TIMESTAMP(3),
    "lastTestStatus" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_ai_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_calendar_oauth_configs" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "googleClientId" TEXT,
    "googleClientSecretEncrypted" TEXT,
    "microsoftClientId" TEXT,
    "microsoftClientSecretEncrypted" TEXT,
    "microsoftTenantId" TEXT NOT NULL DEFAULT 'common',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_calendar_oauth_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "slug" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "parentId" UUID,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teams" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "workspaceId" UUID NOT NULL,
    "leadUserId" UUID,

    CONSTRAINT "teams_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_memberships" (
    "id" UUID NOT NULL,
    "role" "OrgRole" NOT NULL DEFAULT 'MEMBER',
    "title" TEXT,
    "department" TEXT,
    "externalId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "grantedPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "revokedPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reportsToId" UUID,

    CONSTRAINT "org_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_role_policies" (
    "id" UUID NOT NULL,
    "role" "OrgRole" NOT NULL,
    "displayName" TEXT NOT NULL,
    "description" TEXT,
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,

    CONSTRAINT "org_role_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_memberships" (
    "id" UUID NOT NULL,
    "isTechLead" BOOLEAN NOT NULL DEFAULT false,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "teamId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,

    CONSTRAINT "team_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_invitations" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "role" "OrgRole" NOT NULL DEFAULT 'MEMBER',
    "title" TEXT,
    "department" TEXT,
    "token" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "invitedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" UUID NOT NULL,

    CONSTRAINT "org_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_configurations" (
    "id" UUID NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "isSystemDefault" BOOLEAN NOT NULL DEFAULT false,
    "providerPreset" TEXT NOT NULL DEFAULT 'CUSTOM',
    "smtpHost" TEXT,
    "smtpPort" INTEGER NOT NULL DEFAULT 587,
    "smtpSecure" BOOLEAN NOT NULL DEFAULT false,
    "smtpUser" TEXT,
    "smtpPassEncrypted" TEXT,
    "smtpFromName" TEXT NOT NULL DEFAULT 'Nxt Work Suite',
    "smtpFromEmail" TEXT,
    "replyTo" TEXT,
    "lastTestedAt" TIMESTAMP(3),
    "lastTestStatus" TEXT,
    "lastTestError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID,

    CONSTRAINT "email_configurations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_delivery_logs" (
    "id" UUID NOT NULL,
    "templateType" TEXT NOT NULL,
    "toEmail" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "messageId" TEXT,
    "smtpSource" TEXT,
    "smtpHost" TEXT,
    "smtpPort" INTEGER,
    "fromEmail" TEXT,
    "durationMs" INTEGER,
    "errorMessage" TEXT,
    "userId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" UUID,

    CONSTRAINT "email_delivery_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integrations" (
    "id" UUID NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "name" TEXT NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "webhookSecret" TEXT,
    "apiKey" TEXT,
    "externalOrg" TEXT,
    "config" JSONB,
    "lastSyncAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "workspaceId" UUID,

    CONSTRAINT "integrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pull_request_watches" (
    "id" UUID NOT NULL,
    "provider" "IntegrationProvider" NOT NULL DEFAULT 'GITHUB',
    "repository" TEXT NOT NULL,
    "prNumber" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "prUrl" TEXT NOT NULL,
    "authorUsername" TEXT NOT NULL,
    "authorEmail" TEXT,
    "status" "PrStatus" NOT NULL DEFAULT 'OPEN',
    "reviewState" TEXT,
    "requestedReviewers" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "openedAt" TIMESTAMP(3) NOT NULL,
    "firstReviewAt" TIMESTAMP(3),
    "reviewLatencyMinutes" INTEGER,
    "mergedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "isStalled" BOOLEAN NOT NULL DEFAULT false,
    "slaBreachedAt" TIMESTAMP(3),
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMP(3),
    "archivedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "integrationId" UUID NOT NULL,
    "orgId" UUID NOT NULL,

    CONSTRAINT "pull_request_watches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_events" (
    "id" UUID NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "eventType" TEXT NOT NULL,
    "deliveryId" TEXT,
    "payload" JSONB NOT NULL,
    "status" "EventStatus" NOT NULL DEFAULT 'RECEIVED',
    "errorMessage" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "integrationId" UUID,
    "orgId" UUID NOT NULL,

    CONSTRAINT "integration_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "intake_items" (
    "id" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "externalKey" TEXT,
    "externalUrl" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "itemType" TEXT NOT NULL DEFAULT 'TASK',
    "priority" "Priority" NOT NULL DEFAULT 'MEDIUM',
    "rawStatus" TEXT,
    "reporterName" TEXT,
    "reporterEmail" TEXT,
    "labels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attachments" JSONB,
    "raw" JSONB,
    "triageStatus" "IntakeTriageStatus" NOT NULL DEFAULT 'NEW',
    "aiTriageData" JSONB,
    "aiTriagedAt" TIMESTAMP(3),
    "duplicateCandidates" JSONB,
    "sourceCreatedAt" TIMESTAMP(3),
    "sourceUpdatedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "integrationId" UUID NOT NULL,

    CONSTRAINT "intake_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "intake_links" (
    "id" UUID NOT NULL,
    "targetKey" TEXT NOT NULL,
    "targetUrl" TEXT,
    "targetStatus" TEXT,
    "targetProjectKey" TEXT,
    "sprintId" TEXT,
    "sprintName" TEXT,
    "statusSyncEnabled" BOOLEAN NOT NULL DEFAULT true,
    "notifySourceEnabled" BOOLEAN NOT NULL DEFAULT true,
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "intakeItemId" UUID NOT NULL,
    "targetIntegrationId" UUID NOT NULL,
    "createdById" UUID,

    CONSTRAINT "intake_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversion_profiles" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "settings" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "targetIntegrationId" UUID NOT NULL,

    CONSTRAINT "conversion_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deployments" (
    "id" UUID NOT NULL,
    "environment" "DeploymentEnvironment" NOT NULL DEFAULT 'PRODUCTION',
    "status" "DeploymentStatus" NOT NULL DEFAULT 'SUCCESS',
    "serviceName" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "commitSha" TEXT,
    "commitMessage" TEXT,
    "deployedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leadTimeMinutes" INTEGER,
    "deployedBy" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" UUID NOT NULL,
    "workspaceId" UUID,
    "teamId" UUID,
    "pullRequestWatchId" UUID,

    CONSTRAINT "deployments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incidents" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "severity" "IncidentSeverity" NOT NULL DEFAULT 'SEV2_HIGH',
    "status" "IncidentStatus" NOT NULL DEFAULT 'RESOLVED',
    "serviceName" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "mitigatedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "recoveryTimeMinutes" INTEGER,
    "rootCause" TEXT,
    "isChangeFailure" BOOLEAN NOT NULL DEFAULT true,
    "workspaceId" UUID,
    "teamId" UUID,
    "externalId" TEXT,
    "sourceSystem" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deploymentId" UUID,
    "orgId" UUID NOT NULL,

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "devex_pulses" (
    "id" UUID NOT NULL,
    "score" INTEGER NOT NULL,
    "frictionArea" TEXT,
    "focusTimeHours" DOUBLE PRECISION,
    "onCallBurden" INTEGER,
    "notes" TEXT,
    "isAnonymous" BOOLEAN NOT NULL DEFAULT true,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID,
    "orgId" UUID NOT NULL,
    "teamId" UUID,

    CONSTRAINT "devex_pulses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "objectives" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "level" "OkrLevel" NOT NULL DEFAULT 'WORKSPACE',
    "status" "OkrStatus" NOT NULL DEFAULT 'ON_TRACK',
    "progressPercent" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "quarter" TEXT NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "workspaceId" UUID,

    CONSTRAINT "objectives_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "key_results" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "targetValue" DOUBLE PRECISION NOT NULL,
    "currentValue" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "initialValue" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "unit" TEXT NOT NULL DEFAULT 'hours',
    "status" "OkrStatus" NOT NULL DEFAULT 'ON_TRACK',
    "progressPercent" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "ownerName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "objectiveId" UUID NOT NULL,

    CONSTRAINT "key_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "payload" JSONB,
    "prevHash" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" UUID NOT NULL,
    "userId" UUID,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "retention_policies" (
    "id" UUID NOT NULL,
    "entityType" TEXT NOT NULL,
    "retentionDays" INTEGER NOT NULL DEFAULT 365,
    "action" TEXT NOT NULL DEFAULT 'DELETE',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "legalHold" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,

    CONSTRAINT "retention_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_exports" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "downloadUrl" TEXT,
    "storageKey" TEXT,
    "filter" JSONB,
    "fileSizeBytes" INTEGER,
    "recordCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" UUID NOT NULL,
    "requestedById" UUID,

    CONSTRAINT "compliance_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "semantic_memories" (
    "id" UUID NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" DOUBLE PRECISION[],
    "visibility" TEXT NOT NULL DEFAULT 'ORG',
    "ownerUserId" UUID,
    "embeddingModel" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,

    CONSTRAINT "semantic_memories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "one_on_one_agendas" (
    "id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "scheduledFor" TIMESTAMP(3),
    "talkingPoints" JSONB NOT NULL,
    "actionItems" JSONB,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "memberId" UUID NOT NULL,

    CONSTRAINT "one_on_one_agendas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quarterly_reviews" (
    "id" UUID NOT NULL,
    "quarter" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "executiveSummary" TEXT NOT NULL,
    "doraSummary" JSONB NOT NULL,
    "okrSummary" JSONB NOT NULL,
    "reliabilitySummary" JSONB NOT NULL,
    "devexSummary" JSONB NOT NULL,
    "strategicPriorities" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "generatedById" UUID,

    CONSTRAINT "quarterly_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_policies" (
    "id" UUID NOT NULL,
    "repository" TEXT NOT NULL DEFAULT '*',
    "reviewDepth" TEXT NOT NULL DEFAULT 'STANDARD',
    "autoReviewOnWebhook" BOOLEAN NOT NULL DEFAULT true,
    "requireJiraIssue" BOOLEAN NOT NULL DEFAULT true,
    "blockApprovalOnCritical" BOOLEAN NOT NULL DEFAULT true,
    "blockApprovalOnHigh" BOOLEAN NOT NULL DEFAULT true,
    "blockApprovalOnUnsatisfiedCriteria" BOOLEAN NOT NULL DEFAULT true,
    "blockApprovalOnFailedTests" BOOLEAN NOT NULL DEFAULT true,
    "enableSandboxTests" BOOLEAN NOT NULL DEFAULT false,
    "customInstructions" TEXT,
    "knowledgeBasePaths" TEXT[] DEFAULT ARRAY['README.md', 'ARCHITECTURE.md', 'docs', 'solution-plan']::TEXT[],
    "lastKbSyncedAt" TIMESTAMP(3),
    "agentModelOverrides" JSONB,
    "routing" JSONB,
    "maxDiffBytes" INTEGER NOT NULL DEFAULT 180000,
    "tokenBudget" INTEGER NOT NULL DEFAULT 60000,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,

    CONSTRAINT "ai_pr_review_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_sessions" (
    "id" UUID NOT NULL,
    "repository" TEXT NOT NULL,
    "prNumber" INTEGER NOT NULL,
    "status" "AiReviewSessionStatus" NOT NULL DEFAULT 'IDLE',
    "currentIterationNumber" INTEGER NOT NULL DEFAULT 0,
    "linkedJiraKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "headCommitSha" TEXT,
    "sourceBranch" TEXT,
    "destinationBranch" TEXT,
    "recommendedDecision" "ReviewRecommendation",
    "humanDecision" "ReviewDecisionAction",
    "draftSummary" TEXT,
    "progressPercent" INTEGER NOT NULL DEFAULT 0,
    "currentStage" TEXT,
    "riskScore" INTEGER,
    "riskFactors" JSONB,
    "recommendedReviewers" JSONB,
    "lastError" TEXT,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" UUID NOT NULL,
    "integrationId" UUID NOT NULL,
    "pullRequestWatchId" UUID NOT NULL,
    "createdById" UUID,
    "publishedById" UUID,

    CONSTRAINT "ai_pr_review_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_iterations" (
    "id" UUID NOT NULL,
    "iterationNumber" INTEGER NOT NULL,
    "triggerType" TEXT NOT NULL DEFAULT 'MANUAL',
    "headCommitSha" TEXT,
    "baseCommitSha" TEXT,
    "status" "AiReviewSessionStatus" NOT NULL DEFAULT 'QUEUED',
    "progressPercent" INTEGER NOT NULL DEFAULT 0,
    "currentStage" TEXT,
    "executiveSummary" TEXT,
    "assessmentsJson" JSONB,
    "recommendedDecision" "ReviewRecommendation",
    "contextSnapshotJson" JSONB,
    "hasJiraContext" BOOLEAN NOT NULL DEFAULT false,
    "estimatedTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "actualTokens" INTEGER NOT NULL DEFAULT 0,
    "actualCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "errorMessage" TEXT,
    "incompleteAgents" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sessionId" UUID NOT NULL,

    CONSTRAINT "ai_pr_review_iterations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_agent_executions" (
    "id" UUID NOT NULL,
    "agentName" TEXT NOT NULL,
    "stageOrder" INTEGER NOT NULL DEFAULT 1,
    "status" "AiReviewAgentStatus" NOT NULL DEFAULT 'PENDING',
    "provider" TEXT,
    "model" TEXT,
    "promptTokens" INTEGER NOT NULL DEFAULT 0,
    "completionTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "summary" TEXT,
    "structuredOutput" JSONB,
    "errorMessage" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "usedFallback" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "iterationId" UUID NOT NULL,

    CONSTRAINT "ai_pr_review_agent_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_criteria" (
    "id" UUID NOT NULL,
    "jiraIssueKey" TEXT,
    "criterionKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" "CriterionStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "isMandatory" BOOLEAN NOT NULL DEFAULT true,
    "evidenceSummary" TEXT,
    "reasoning" TEXT,
    "mappedFiles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sessionId" UUID NOT NULL,
    "iterationId" UUID NOT NULL,

    CONSTRAINT "ai_pr_review_criteria_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_findings" (
    "id" UUID NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "agentName" TEXT NOT NULL,
    "mergedAgents" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "category" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "severity" "ReviewFindingSeverity" NOT NULL,
    "aiOriginalSeverity" "ReviewFindingSeverity" NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0.8,
    "filePath" TEXT,
    "lineStart" INTEGER,
    "lineEnd" INTEGER,
    "evidence" TEXT NOT NULL,
    "relatedCriterion" TEXT,
    "businessImpact" TEXT,
    "recommendedCorrection" TEXT,
    "suggestedComment" TEXT,
    "status" "ReviewFindingStatus" NOT NULL DEFAULT 'OPEN',
    "dismissReason" TEXT,
    "firstDetectedIteration" INTEGER NOT NULL DEFAULT 1,
    "lastDetectedIteration" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sessionId" UUID NOT NULL,
    "latestIterationId" UUID,
    "dismissedById" UUID,

    CONSTRAINT "ai_pr_review_findings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_evidences" (
    "id" UUID NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "excerpt" TEXT NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "iterationId" UUID NOT NULL,
    "findingId" UUID,
    "criterionId" UUID,

    CONSTRAINT "ai_pr_review_evidences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_test_runs" (
    "id" UUID NOT NULL,
    "kind" "TestRunKind" NOT NULL,
    "name" TEXT NOT NULL,
    "status" "TestRunStatus" NOT NULL DEFAULT 'NOT_EXECUTED',
    "command" TEXT,
    "exitCode" INTEGER,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "stdout" TEXT,
    "stderr" TEXT,
    "generatedSpec" TEXT,
    "isolationMode" TEXT NOT NULL DEFAULT 'NONE',
    "artifacts" JSONB,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "iterationId" UUID NOT NULL,

    CONSTRAINT "ai_pr_review_test_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_comments" (
    "id" UUID NOT NULL,
    "commentType" TEXT NOT NULL DEFAULT 'INLINE',
    "filePath" TEXT,
    "lineNumber" INTEGER,
    "originalBody" TEXT NOT NULL,
    "editedBody" TEXT NOT NULL,
    "isSelected" BOOLEAN NOT NULL DEFAULT true,
    "isCustom" BOOLEAN NOT NULL DEFAULT false,
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "bitbucketCommentId" TEXT,
    "publishedAt" TIMESTAMP(3),
    "providerResolved" BOOLEAN NOT NULL DEFAULT false,
    "providerResolvedAt" TIMESTAMP(3),
    "providerResolvedBy" TEXT,
    "followUpOutcome" TEXT,
    "followUpEvidence" TEXT,
    "followUpHeadSha" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sessionId" UUID NOT NULL,
    "iterationId" UUID NOT NULL,
    "findingId" UUID,
    "authorId" UUID,

    CONSTRAINT "ai_pr_review_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_decisions" (
    "id" UUID NOT NULL,
    "action" "ReviewDecisionAction" NOT NULL,
    "recommendedDecision" "ReviewRecommendation",
    "headCommitShaAtDecision" TEXT,
    "generalSummary" TEXT,
    "publishedCommentCount" INTEGER NOT NULL DEFAULT 0,
    "bitbucketResponse" JSONB,
    "idempotencyKey" TEXT,
    "confirmedByHuman" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sessionId" UUID NOT NULL,
    "iterationId" UUID NOT NULL,
    "decidedById" UUID,

    CONSTRAINT "ai_pr_review_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_audit_logs" (
    "id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "iterationId" UUID,
    "actorId" UUID,

    CONSTRAINT "ai_pr_review_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "saml_auth_requests" (
    "id" UUID NOT NULL,
    "requestId" TEXT NOT NULL,
    "orgId" UUID NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "saml_auth_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "saml_assertion_replays" (
    "id" UUID NOT NULL,
    "assertionId" TEXT NOT NULL,
    "orgId" UUID NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "saml_assertion_replays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sso_auth_codes" (
    "id" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "accessToken" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sso_auth_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_limit_buckets" (
    "id" UUID NOT NULL,
    "bucketKey" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,
    "resetAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rate_limit_buckets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "background_jobs" (
    "id" UUID NOT NULL,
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
    "idempotencyKey" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "background_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "semantic_memory_chunks" (
    "id" UUID NOT NULL,
    "memoryId" UUID NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" DOUBLE PRECISION[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "semantic_memory_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_coach_caches" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "dateKey" TEXT NOT NULL,
    "briefJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_coach_caches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_usage_logs" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "userId" UUID,
    "module" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "promptTokens" INTEGER NOT NULL DEFAULT 0,
    "completionTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_usage_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_learned_rules" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "repository" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "pattern" TEXT NOT NULL,
    "guidance" TEXT NOT NULL,
    "sourceCount" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ai_pr_review_learned_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_pr_review_context_caches" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "pullRequestWatchId" UUID NOT NULL,
    "headCommitSha" TEXT NOT NULL,
    "cacheKey" TEXT NOT NULL,
    "contextJson" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_pr_review_context_caches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "calendar_connections" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "accountEmail" TEXT,
    "calendarId" TEXT NOT NULL DEFAULT 'primary',
    "accessTokenEncrypted" TEXT NOT NULL,
    "refreshTokenEncrypted" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "deltaSyncToken" TEXT,
    "autoShieldFocusTime" BOOLEAN NOT NULL DEFAULT false,
    "focusBlockMinutes" INTEGER NOT NULL DEFAULT 90,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calendar_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pre_meeting_dossiers" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "attendees" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "summary" TEXT NOT NULL,
    "dossierJson" JSONB NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pre_meeting_dossiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "automation_rules" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "triggerType" TEXT NOT NULL,
    "conditionsJson" JSONB NOT NULL,
    "actionType" TEXT NOT NULL,
    "actionConfigJson" JSONB NOT NULL,
    "autopilot" BOOLEAN NOT NULL DEFAULT false,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "automation_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "automation_execution_logs" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "ruleId" UUID NOT NULL,
    "targetEntityType" TEXT NOT NULL,
    "targetEntityId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "draftMessage" TEXT,
    "resultJson" JSONB,
    "executedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "automation_execution_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_evidence_entries" (
    "id" UUID NOT NULL,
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
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "member_evidence_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_audit_logs" (
    "id" UUID NOT NULL,
    "actorId" UUID,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "payload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "id" UUID NOT NULL,
    "singletonKey" TEXT NOT NULL DEFAULT 'platform',
    "domain" TEXT,
    "domainVerifiedAt" TIMESTAMP(3),
    "domainVerificationToken" TEXT,
    "ssoEnabled" BOOLEAN NOT NULL DEFAULT false,
    "ssoProvider" TEXT,
    "ssoEntityId" TEXT,
    "ssoLoginUrl" TEXT,
    "ssoCert" TEXT,
    "ssoMetadataUrl" TEXT,
    "enforceSso" BOOLEAN NOT NULL DEFAULT false,
    "requireMfa" BOOLEAN NOT NULL DEFAULT false,
    "mfaRememberDays" INTEGER NOT NULL DEFAULT 30,
    "allowedDomains" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_calendarFeedToken_key" ON "users"("calendarFeedToken");

-- CreateIndex
CREATE UNIQUE INDEX "users_extensionTokenHash_key" ON "users"("extensionTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_tokenHash_key" ON "refresh_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "refresh_tokens_userId_idx" ON "refresh_tokens"("userId");

-- CreateIndex
CREATE INDEX "refresh_tokens_familyId_idx" ON "refresh_tokens"("familyId");

-- CreateIndex
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "mfa_trusted_devices_tokenHash_key" ON "mfa_trusted_devices"("tokenHash");

-- CreateIndex
CREATE INDEX "mfa_trusted_devices_userId_idx" ON "mfa_trusted_devices"("userId");

-- CreateIndex
CREATE INDEX "mfa_trusted_devices_expiresAt_idx" ON "mfa_trusted_devices"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "password_reset_tokens_tokenHash_key" ON "password_reset_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "password_reset_tokens_userId_idx" ON "password_reset_tokens"("userId");

-- CreateIndex
CREATE INDEX "password_reset_tokens_expiresAt_idx" ON "password_reset_tokens"("expiresAt");

-- CreateIndex
CREATE INDEX "inbox_items_userId_status_capturedAt_idx" ON "inbox_items"("userId", "status", "capturedAt");

-- CreateIndex
CREATE INDEX "inbox_items_userId_orgId_idx" ON "inbox_items"("userId", "orgId");

-- CreateIndex
CREATE UNIQUE INDEX "inbox_items_userId_orgId_idempotencyKey_key" ON "inbox_items"("userId", "orgId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "tasks_userId_status_dueAt_idx" ON "tasks"("userId", "status", "dueAt");

-- CreateIndex
CREATE INDEX "tasks_userId_priority_idx" ON "tasks"("userId", "priority");

-- CreateIndex
CREATE INDEX "tasks_userId_updatedAt_idx" ON "tasks"("userId", "updatedAt");

-- CreateIndex
CREATE INDEX "tasks_userId_orgId_idx" ON "tasks"("userId", "orgId");

-- CreateIndex
CREATE INDEX "subtasks_taskId_sortOrder_idx" ON "subtasks"("taskId", "sortOrder");

-- CreateIndex
CREATE INDEX "follow_ups_userId_status_nextFollowUpAt_idx" ON "follow_ups"("userId", "status", "nextFollowUpAt");

-- CreateIndex
CREATE INDEX "follow_ups_userId_orgId_idx" ON "follow_ups"("userId", "orgId");

-- CreateIndex
CREATE INDEX "follow_ups_pullRequestWatchId_idx" ON "follow_ups"("pullRequestWatchId");

-- CreateIndex
CREATE INDEX "meetings_userId_startedAt_idx" ON "meetings"("userId", "startedAt");

-- CreateIndex
CREATE INDEX "meetings_userId_orgId_idx" ON "meetings"("userId", "orgId");

-- CreateIndex
CREATE INDEX "meeting_actions_meetingId_idx" ON "meeting_actions"("meetingId");

-- CreateIndex
CREATE INDEX "decisions_meetingId_decidedAt_idx" ON "decisions"("meetingId", "decidedAt");

-- CreateIndex
CREATE INDEX "decisions_userId_decidedAt_idx" ON "decisions"("userId", "decidedAt");

-- CreateIndex
CREATE INDEX "notes_userId_updatedAt_idx" ON "notes"("userId", "updatedAt");

-- CreateIndex
CREATE INDEX "notes_userId_orgId_idx" ON "notes"("userId", "orgId");

-- CreateIndex
CREATE UNIQUE INDEX "tags_name_key" ON "tags"("name");

-- CreateIndex
CREATE INDEX "calendar_events_userId_startAt_idx" ON "calendar_events"("userId", "startAt");

-- CreateIndex
CREATE INDEX "calendar_events_userId_orgId_idx" ON "calendar_events"("userId", "orgId");

-- CreateIndex
CREATE UNIQUE INDEX "calendar_events_userId_externalUid_key" ON "calendar_events"("userId", "externalUid");

-- CreateIndex
CREATE INDEX "reminders_userId_status_remindAt_idx" ON "reminders"("userId", "status", "remindAt");

-- CreateIndex
CREATE INDEX "reminders_userId_orgId_idx" ON "reminders"("userId", "orgId");

-- CreateIndex
CREATE UNIQUE INDEX "attachments_storageKey_key" ON "attachments"("storageKey");

-- CreateIndex
CREATE INDEX "attachments_userId_idx" ON "attachments"("userId");

-- CreateIndex
CREATE INDEX "attachments_orgId_userId_idx" ON "attachments"("orgId", "userId");

-- CreateIndex
CREATE INDEX "contacts_userId_name_idx" ON "contacts"("userId", "name");

-- CreateIndex
CREATE INDEX "contacts_userId_orgId_idx" ON "contacts"("userId", "orgId");

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "push_subscriptions_userId_idx" ON "push_subscriptions"("userId");

-- CreateIndex
CREATE INDEX "app_notifications_userId_isRead_createdAt_idx" ON "app_notifications"("userId", "isRead", "createdAt");

-- CreateIndex
CREATE INDEX "app_notifications_pullRequestWatchId_idx" ON "app_notifications"("pullRequestWatchId");

-- CreateIndex
CREATE UNIQUE INDEX "notification_preferences_userId_key" ON "notification_preferences"("userId");

-- CreateIndex
CREATE INDEX "notification_delivery_logs_userId_createdAt_idx" ON "notification_delivery_logs"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_scimApiKey_key" ON "organizations"("scimApiKey");

-- CreateIndex
CREATE INDEX "organization_ai_configs_orgId_idx" ON "organization_ai_configs"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "organization_ai_configs_orgId_provider_key" ON "organization_ai_configs"("orgId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "organization_calendar_oauth_configs_orgId_key" ON "organization_calendar_oauth_configs"("orgId");

-- CreateIndex
CREATE INDEX "workspaces_orgId_idx" ON "workspaces"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_orgId_slug_key" ON "workspaces"("orgId", "slug");

-- CreateIndex
CREATE INDEX "teams_workspaceId_idx" ON "teams"("workspaceId");

-- CreateIndex
CREATE INDEX "org_memberships_orgId_role_idx" ON "org_memberships"("orgId", "role");

-- CreateIndex
CREATE INDEX "org_memberships_reportsToId_idx" ON "org_memberships"("reportsToId");

-- CreateIndex
CREATE UNIQUE INDEX "org_memberships_orgId_userId_key" ON "org_memberships"("orgId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "org_role_policies_orgId_role_key" ON "org_role_policies"("orgId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "team_memberships_teamId_membershipId_key" ON "team_memberships"("teamId", "membershipId");

-- CreateIndex
CREATE UNIQUE INDEX "org_invitations_token_key" ON "org_invitations"("token");

-- CreateIndex
CREATE INDEX "org_invitations_orgId_email_idx" ON "org_invitations"("orgId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "email_configurations_orgId_key" ON "email_configurations"("orgId");

-- CreateIndex
CREATE INDEX "email_delivery_logs_orgId_createdAt_idx" ON "email_delivery_logs"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "email_delivery_logs_toEmail_createdAt_idx" ON "email_delivery_logs"("toEmail", "createdAt");

-- CreateIndex
CREATE INDEX "integrations_orgId_provider_idx" ON "integrations"("orgId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "integrations_orgId_provider_name_key" ON "integrations"("orgId", "provider", "name");

-- CreateIndex
CREATE INDEX "pull_request_watches_orgId_status_isStalled_idx" ON "pull_request_watches"("orgId", "status", "isStalled");

-- CreateIndex
CREATE INDEX "pull_request_watches_orgId_openedAt_idx" ON "pull_request_watches"("orgId", "openedAt");

-- CreateIndex
CREATE INDEX "pull_request_watches_orgId_archivedAt_idx" ON "pull_request_watches"("orgId", "archivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "pull_request_watches_integrationId_repository_prNumber_key" ON "pull_request_watches"("integrationId", "repository", "prNumber");

-- CreateIndex
CREATE INDEX "integration_events_orgId_provider_createdAt_idx" ON "integration_events"("orgId", "provider", "createdAt");

-- CreateIndex
CREATE INDEX "integration_events_deliveryId_idx" ON "integration_events"("deliveryId");

-- CreateIndex
CREATE INDEX "intake_items_orgId_triageStatus_updatedAt_idx" ON "intake_items"("orgId", "triageStatus", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "intake_items_integrationId_externalId_key" ON "intake_items"("integrationId", "externalId");

-- CreateIndex
CREATE INDEX "intake_links_targetIntegrationId_targetKey_idx" ON "intake_links"("targetIntegrationId", "targetKey");

-- CreateIndex
CREATE UNIQUE INDEX "intake_links_intakeItemId_targetIntegrationId_key" ON "intake_links"("intakeItemId", "targetIntegrationId");

-- CreateIndex
CREATE UNIQUE INDEX "conversion_profiles_orgId_targetIntegrationId_name_key" ON "conversion_profiles"("orgId", "targetIntegrationId", "name");

-- CreateIndex
CREATE INDEX "deployments_orgId_environment_deployedAt_idx" ON "deployments"("orgId", "environment", "deployedAt");

-- CreateIndex
CREATE INDEX "deployments_orgId_serviceName_idx" ON "deployments"("orgId", "serviceName");

-- CreateIndex
CREATE INDEX "incidents_orgId_startedAt_idx" ON "incidents"("orgId", "startedAt");

-- CreateIndex
CREATE INDEX "incidents_orgId_severity_idx" ON "incidents"("orgId", "severity");

-- CreateIndex
CREATE INDEX "devex_pulses_orgId_submittedAt_idx" ON "devex_pulses"("orgId", "submittedAt");

-- CreateIndex
CREATE INDEX "objectives_orgId_quarter_status_idx" ON "objectives"("orgId", "quarter", "status");

-- CreateIndex
CREATE INDEX "key_results_objectiveId_idx" ON "key_results"("objectiveId");

-- CreateIndex
CREATE INDEX "audit_logs_orgId_createdAt_idx" ON "audit_logs"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "audit_logs_orgId_action_idx" ON "audit_logs"("orgId", "action");

-- CreateIndex
CREATE INDEX "audit_logs_orgId_entityType_idx" ON "audit_logs"("orgId", "entityType");

-- CreateIndex
CREATE UNIQUE INDEX "retention_policies_orgId_entityType_key" ON "retention_policies"("orgId", "entityType");

-- CreateIndex
CREATE INDEX "compliance_exports_orgId_createdAt_idx" ON "compliance_exports"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "semantic_memories_orgId_entityType_idx" ON "semantic_memories"("orgId", "entityType");

-- CreateIndex
CREATE INDEX "semantic_memories_orgId_visibility_ownerUserId_idx" ON "semantic_memories"("orgId", "visibility", "ownerUserId");

-- CreateIndex
CREATE INDEX "semantic_memories_orgId_createdAt_idx" ON "semantic_memories"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "one_on_one_agendas_orgId_leadId_memberId_idx" ON "one_on_one_agendas"("orgId", "leadId", "memberId");

-- CreateIndex
CREATE UNIQUE INDEX "quarterly_reviews_orgId_quarter_key" ON "quarterly_reviews"("orgId", "quarter");

-- CreateIndex
CREATE INDEX "ai_pr_review_policies_orgId_idx" ON "ai_pr_review_policies"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_policies_orgId_repository_key" ON "ai_pr_review_policies"("orgId", "repository");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_sessions_pullRequestWatchId_key" ON "ai_pr_review_sessions"("pullRequestWatchId");

-- CreateIndex
CREATE INDEX "ai_pr_review_sessions_orgId_status_idx" ON "ai_pr_review_sessions"("orgId", "status");

-- CreateIndex
CREATE INDEX "ai_pr_review_sessions_orgId_repository_prNumber_idx" ON "ai_pr_review_sessions"("orgId", "repository", "prNumber");

-- CreateIndex
CREATE INDEX "ai_pr_review_iterations_sessionId_status_idx" ON "ai_pr_review_iterations"("sessionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_iterations_sessionId_iterationNumber_key" ON "ai_pr_review_iterations"("sessionId", "iterationNumber");

-- CreateIndex
CREATE INDEX "ai_pr_review_agent_executions_iterationId_stageOrder_idx" ON "ai_pr_review_agent_executions"("iterationId", "stageOrder");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_agent_executions_iterationId_agentName_key" ON "ai_pr_review_agent_executions"("iterationId", "agentName");

-- CreateIndex
CREATE INDEX "ai_pr_review_criteria_iterationId_idx" ON "ai_pr_review_criteria"("iterationId");

-- CreateIndex
CREATE INDEX "ai_pr_review_criteria_sessionId_jiraIssueKey_idx" ON "ai_pr_review_criteria"("sessionId", "jiraIssueKey");

-- CreateIndex
CREATE INDEX "ai_pr_review_findings_sessionId_status_severity_idx" ON "ai_pr_review_findings"("sessionId", "status", "severity");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_findings_sessionId_fingerprint_key" ON "ai_pr_review_findings"("sessionId", "fingerprint");

-- CreateIndex
CREATE INDEX "ai_pr_review_evidences_iterationId_idx" ON "ai_pr_review_evidences"("iterationId");

-- CreateIndex
CREATE INDEX "ai_pr_review_evidences_findingId_idx" ON "ai_pr_review_evidences"("findingId");

-- CreateIndex
CREATE INDEX "ai_pr_review_evidences_criterionId_idx" ON "ai_pr_review_evidences"("criterionId");

-- CreateIndex
CREATE INDEX "ai_pr_review_test_runs_iterationId_kind_idx" ON "ai_pr_review_test_runs"("iterationId", "kind");

-- CreateIndex
CREATE INDEX "ai_pr_review_comments_iterationId_isSelected_idx" ON "ai_pr_review_comments"("iterationId", "isSelected");

-- CreateIndex
CREATE INDEX "ai_pr_review_comments_sessionId_isPublished_idx" ON "ai_pr_review_comments"("sessionId", "isPublished");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_decisions_idempotencyKey_key" ON "ai_pr_review_decisions"("idempotencyKey");

-- CreateIndex
CREATE INDEX "ai_pr_review_decisions_sessionId_createdAt_idx" ON "ai_pr_review_decisions"("sessionId", "createdAt");

-- CreateIndex
CREATE INDEX "ai_pr_review_audit_logs_orgId_createdAt_idx" ON "ai_pr_review_audit_logs"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "ai_pr_review_audit_logs_sessionId_createdAt_idx" ON "ai_pr_review_audit_logs"("sessionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "saml_auth_requests_requestId_key" ON "saml_auth_requests"("requestId");

-- CreateIndex
CREATE INDEX "saml_auth_requests_orgId_expiresAt_idx" ON "saml_auth_requests"("orgId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "saml_assertion_replays_assertionId_key" ON "saml_assertion_replays"("assertionId");

-- CreateIndex
CREATE INDEX "saml_assertion_replays_expiresAt_idx" ON "saml_assertion_replays"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "sso_auth_codes_codeHash_key" ON "sso_auth_codes"("codeHash");

-- CreateIndex
CREATE INDEX "sso_auth_codes_expiresAt_idx" ON "sso_auth_codes"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "rate_limit_buckets_bucketKey_key" ON "rate_limit_buckets"("bucketKey");

-- CreateIndex
CREATE INDEX "rate_limit_buckets_resetAt_idx" ON "rate_limit_buckets"("resetAt");

-- CreateIndex
CREATE UNIQUE INDEX "background_jobs_idempotencyKey_key" ON "background_jobs"("idempotencyKey");

-- CreateIndex
CREATE INDEX "background_jobs_status_runAt_idx" ON "background_jobs"("status", "runAt");

-- CreateIndex
CREATE INDEX "background_jobs_orgId_type_status_idx" ON "background_jobs"("orgId", "type", "status");

-- CreateIndex
CREATE INDEX "semantic_memory_chunks_memoryId_idx" ON "semantic_memory_chunks"("memoryId");

-- CreateIndex
CREATE UNIQUE INDEX "semantic_memory_chunks_memoryId_chunkIndex_key" ON "semantic_memory_chunks"("memoryId", "chunkIndex");

-- CreateIndex
CREATE UNIQUE INDEX "daily_coach_caches_orgId_userId_dateKey_key" ON "daily_coach_caches"("orgId", "userId", "dateKey");

-- CreateIndex
CREATE INDEX "ai_usage_logs_orgId_createdAt_idx" ON "ai_usage_logs"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "ai_usage_logs_orgId_module_idx" ON "ai_usage_logs"("orgId", "module");

-- CreateIndex
CREATE INDEX "ai_pr_review_learned_rules_orgId_repository_isActive_idx" ON "ai_pr_review_learned_rules"("orgId", "repository", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "ai_pr_review_context_caches_cacheKey_key" ON "ai_pr_review_context_caches"("cacheKey");

-- CreateIndex
CREATE INDEX "ai_pr_review_context_caches_pullRequestWatchId_idx" ON "ai_pr_review_context_caches"("pullRequestWatchId");

-- CreateIndex
CREATE INDEX "ai_pr_review_context_caches_expiresAt_idx" ON "ai_pr_review_context_caches"("expiresAt");

-- CreateIndex
CREATE INDEX "calendar_connections_orgId_userId_idx" ON "calendar_connections"("orgId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "calendar_connections_userId_orgId_provider_key" ON "calendar_connections"("userId", "orgId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "pre_meeting_dossiers_meetingId_key" ON "pre_meeting_dossiers"("meetingId");

-- CreateIndex
CREATE INDEX "pre_meeting_dossiers_orgId_userId_idx" ON "pre_meeting_dossiers"("orgId", "userId");

-- CreateIndex
CREATE INDEX "automation_rules_orgId_isEnabled_triggerType_idx" ON "automation_rules"("orgId", "isEnabled", "triggerType");

-- CreateIndex
CREATE INDEX "automation_execution_logs_orgId_status_executedAt_idx" ON "automation_execution_logs"("orgId", "status", "executedAt");

-- CreateIndex
CREATE INDEX "automation_execution_logs_ruleId_targetEntityId_idx" ON "automation_execution_logs"("ruleId", "targetEntityId");

-- CreateIndex
CREATE INDEX "member_evidence_entries_orgId_leadId_memberId_occurredAt_idx" ON "member_evidence_entries"("orgId", "leadId", "memberId", "occurredAt");

-- CreateIndex
CREATE INDEX "platform_audit_logs_createdAt_idx" ON "platform_audit_logs"("createdAt");

-- CreateIndex
CREATE INDEX "platform_audit_logs_actorId_idx" ON "platform_audit_logs"("actorId");

-- CreateIndex
CREATE UNIQUE INDEX "platform_settings_singletonKey_key" ON "platform_settings"("singletonKey");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mfa_trusted_devices" ADD CONSTRAINT "mfa_trusted_devices_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subtasks" ADD CONSTRAINT "subtasks_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "follow_ups" ADD CONSTRAINT "follow_ups_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "follow_ups" ADD CONSTRAINT "follow_ups_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "follow_ups" ADD CONSTRAINT "follow_ups_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "follow_ups" ADD CONSTRAINT "follow_ups_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_actions" ADD CONSTRAINT "meeting_actions_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_actions" ADD CONSTRAINT "meeting_actions_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notes" ADD CONSTRAINT "notes_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notes" ADD CONSTRAINT "notes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_tags" ADD CONSTRAINT "task_tags_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_tags" ADD CONSTRAINT "task_tags_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "note_tags" ADD CONSTRAINT "note_tags_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "note_tags" ADD CONSTRAINT "note_tags_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_notifications" ADD CONSTRAINT "app_notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_delivery_logs" ADD CONSTRAINT "notification_delivery_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_ai_configs" ADD CONSTRAINT "organization_ai_configs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_calendar_oauth_configs" ADD CONSTRAINT "organization_calendar_oauth_configs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teams" ADD CONSTRAINT "teams_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teams" ADD CONSTRAINT "teams_leadUserId_fkey" FOREIGN KEY ("leadUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_memberships" ADD CONSTRAINT "org_memberships_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_memberships" ADD CONSTRAINT "org_memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_memberships" ADD CONSTRAINT "org_memberships_reportsToId_fkey" FOREIGN KEY ("reportsToId") REFERENCES "org_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_role_policies" ADD CONSTRAINT "org_role_policies_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memberships" ADD CONSTRAINT "team_memberships_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memberships" ADD CONSTRAINT "team_memberships_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "org_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_invitations" ADD CONSTRAINT "org_invitations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_configurations" ADD CONSTRAINT "email_configurations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pull_request_watches" ADD CONSTRAINT "pull_request_watches_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pull_request_watches" ADD CONSTRAINT "pull_request_watches_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "integrations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intake_items" ADD CONSTRAINT "intake_items_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intake_items" ADD CONSTRAINT "intake_items_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intake_links" ADD CONSTRAINT "intake_links_intakeItemId_fkey" FOREIGN KEY ("intakeItemId") REFERENCES "intake_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intake_links" ADD CONSTRAINT "intake_links_targetIntegrationId_fkey" FOREIGN KEY ("targetIntegrationId") REFERENCES "integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intake_links" ADD CONSTRAINT "intake_links_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversion_profiles" ADD CONSTRAINT "conversion_profiles_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversion_profiles" ADD CONSTRAINT "conversion_profiles_targetIntegrationId_fkey" FOREIGN KEY ("targetIntegrationId") REFERENCES "integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "deployments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devex_pulses" ADD CONSTRAINT "devex_pulses_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devex_pulses" ADD CONSTRAINT "devex_pulses_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devex_pulses" ADD CONSTRAINT "devex_pulses_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "objectives" ADD CONSTRAINT "objectives_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "objectives" ADD CONSTRAINT "objectives_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "key_results" ADD CONSTRAINT "key_results_objectiveId_fkey" FOREIGN KEY ("objectiveId") REFERENCES "objectives"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retention_policies" ADD CONSTRAINT "retention_policies_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_exports" ADD CONSTRAINT "compliance_exports_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_exports" ADD CONSTRAINT "compliance_exports_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "semantic_memories" ADD CONSTRAINT "semantic_memories_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "one_on_one_agendas" ADD CONSTRAINT "one_on_one_agendas_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "one_on_one_agendas" ADD CONSTRAINT "one_on_one_agendas_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "one_on_one_agendas" ADD CONSTRAINT "one_on_one_agendas_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quarterly_reviews" ADD CONSTRAINT "quarterly_reviews_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quarterly_reviews" ADD CONSTRAINT "quarterly_reviews_generatedById_fkey" FOREIGN KEY ("generatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_policies" ADD CONSTRAINT "ai_pr_review_policies_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_sessions" ADD CONSTRAINT "ai_pr_review_sessions_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_sessions" ADD CONSTRAINT "ai_pr_review_sessions_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_sessions" ADD CONSTRAINT "ai_pr_review_sessions_pullRequestWatchId_fkey" FOREIGN KEY ("pullRequestWatchId") REFERENCES "pull_request_watches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_sessions" ADD CONSTRAINT "ai_pr_review_sessions_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_sessions" ADD CONSTRAINT "ai_pr_review_sessions_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_iterations" ADD CONSTRAINT "ai_pr_review_iterations_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ai_pr_review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_agent_executions" ADD CONSTRAINT "ai_pr_review_agent_executions_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_criteria" ADD CONSTRAINT "ai_pr_review_criteria_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ai_pr_review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_criteria" ADD CONSTRAINT "ai_pr_review_criteria_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_findings" ADD CONSTRAINT "ai_pr_review_findings_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ai_pr_review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_findings" ADD CONSTRAINT "ai_pr_review_findings_latestIterationId_fkey" FOREIGN KEY ("latestIterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_findings" ADD CONSTRAINT "ai_pr_review_findings_dismissedById_fkey" FOREIGN KEY ("dismissedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_evidences" ADD CONSTRAINT "ai_pr_review_evidences_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_evidences" ADD CONSTRAINT "ai_pr_review_evidences_findingId_fkey" FOREIGN KEY ("findingId") REFERENCES "ai_pr_review_findings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_evidences" ADD CONSTRAINT "ai_pr_review_evidences_criterionId_fkey" FOREIGN KEY ("criterionId") REFERENCES "ai_pr_review_criteria"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_test_runs" ADD CONSTRAINT "ai_pr_review_test_runs_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_comments" ADD CONSTRAINT "ai_pr_review_comments_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ai_pr_review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_comments" ADD CONSTRAINT "ai_pr_review_comments_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_comments" ADD CONSTRAINT "ai_pr_review_comments_findingId_fkey" FOREIGN KEY ("findingId") REFERENCES "ai_pr_review_findings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_comments" ADD CONSTRAINT "ai_pr_review_comments_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_decisions" ADD CONSTRAINT "ai_pr_review_decisions_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ai_pr_review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_decisions" ADD CONSTRAINT "ai_pr_review_decisions_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_decisions" ADD CONSTRAINT "ai_pr_review_decisions_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_audit_logs" ADD CONSTRAINT "ai_pr_review_audit_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_audit_logs" ADD CONSTRAINT "ai_pr_review_audit_logs_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ai_pr_review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_audit_logs" ADD CONSTRAINT "ai_pr_review_audit_logs_iterationId_fkey" FOREIGN KEY ("iterationId") REFERENCES "ai_pr_review_iterations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_audit_logs" ADD CONSTRAINT "ai_pr_review_audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "semantic_memory_chunks" ADD CONSTRAINT "semantic_memory_chunks_memoryId_fkey" FOREIGN KEY ("memoryId") REFERENCES "semantic_memories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage_logs" ADD CONSTRAINT "ai_usage_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage_logs" ADD CONSTRAINT "ai_usage_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_pr_review_learned_rules" ADD CONSTRAINT "ai_pr_review_learned_rules_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_meeting_dossiers" ADD CONSTRAINT "pre_meeting_dossiers_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_meeting_dossiers" ADD CONSTRAINT "pre_meeting_dossiers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_execution_logs" ADD CONSTRAINT "automation_execution_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_execution_logs" ADD CONSTRAINT "automation_execution_logs_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "automation_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_evidence_entries" ADD CONSTRAINT "member_evidence_entries_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_evidence_entries" ADD CONSTRAINT "member_evidence_entries_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_evidence_entries" ADD CONSTRAINT "member_evidence_entries_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_audit_logs" ADD CONSTRAINT "platform_audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
