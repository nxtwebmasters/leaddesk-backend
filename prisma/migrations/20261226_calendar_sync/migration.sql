-- Calendar sync: remember pushed events, and keep each organization's imported events separate

ALTER TABLE "calendar_connections" ADD COLUMN "lastAttemptAt" TIMESTAMP(3);
ALTER TABLE "calendar_connections" ADD COLUMN "lastSyncError" TEXT;
ALTER TABLE "calendar_connections" ADD COLUMN "needsReconnect" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "calendar_sync_links" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "accountEmail" TEXT NOT NULL DEFAULT '',
    "localKey" TEXT NOT NULL,
    "externalEventId" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calendar_sync_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "calendar_sync_links_userId_orgId_provider_accountEmail_loca_key"
  ON "calendar_sync_links"("userId", "orgId", "provider", "accountEmail", "localKey");

ALTER TABLE "calendar_sync_links" ADD CONSTRAINT "calendar_sync_links_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP INDEX "calendar_events_userId_externalUid_key";
CREATE UNIQUE INDEX "calendar_events_userId_orgId_externalUid_key" ON "calendar_events"("userId", "orgId", "externalUid");
