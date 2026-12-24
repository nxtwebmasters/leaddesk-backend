-- ai_generated_code: link synced tasks to the integration that created them, and make meeting and note memory private

-- 1. Jira/Linear tasks belong to one integration
ALTER TABLE "tasks" ADD COLUMN "integrationId" UUID;

WITH candidates AS (
  SELECT t."id" AS task_id,
         t."externalKey" AS external_key,
         t."updatedAt" AS updated_at,
         i."id" AS integration_id,
         i."orgId" AS org_id,
         count(*) OVER (PARTITION BY t."id") AS options
  FROM "tasks" t
  JOIN "integrations" i ON i."provider"::text = t."sourceSystem"
  WHERE t."externalKey" IS NOT NULL
    AND t."sourceSystem" IN ('JIRA', 'LINEAR')
    AND (
      t."orgId" = i."orgId"
      OR (
        t."orgId" IS NULL
        AND EXISTS (
          SELECT 1 FROM "org_memberships" m
          WHERE m."orgId" = i."orgId" AND m."userId" = t."userId"
        )
      )
    )
    -- A Jira task must come from the site this integration is connected to
    AND (
      t."sourceSystem" <> 'JIRA'
      OR t."sourceUrl" IS NULL
      OR coalesce(i."config"->>'baseApiUrl', '') = ''
      OR starts_with(lower(t."sourceUrl"), lower(rtrim(i."config"->>'baseApiUrl', '/')) || '/')
    )
), certain AS (
  SELECT task_id, integration_id, org_id,
         row_number() OVER (PARTITION BY integration_id, external_key ORDER BY updated_at DESC, task_id) AS position
  FROM candidates
  WHERE options = 1
)
UPDATE "tasks" t
SET "integrationId" = c.integration_id,
    "orgId" = c.org_id
FROM certain c
WHERE t."id" = c.task_id AND c.position = 1;

DO $$
DECLARE unmatched INTEGER;
BEGIN
  SELECT count(*) INTO unmatched
  FROM "tasks"
  WHERE "externalKey" IS NOT NULL AND "sourceSystem" IN ('JIRA', 'LINEAR') AND "integrationId" IS NULL;
  RAISE NOTICE 'Jira/Linear tasks without a certain integration: %. They keep their data but no longer sync.', unmatched;
END $$;

CREATE UNIQUE INDEX "tasks_integrationId_externalKey_key" ON "tasks"("integrationId", "externalKey");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_integrationId_fkey"
  FOREIGN KEY ("integrationId") REFERENCES "integrations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2. Meeting and personal note memory is visible to its owner only
UPDATE "semantic_memories" s
SET "visibility" = 'PERSONAL', "ownerUserId" = m."userId"
FROM "meetings" m
WHERE s."entityType" = 'MEETING' AND s."entityId" = m."id"::text;

UPDATE "semantic_memories" s
SET "visibility" = 'PERSONAL', "ownerUserId" = n."userId"
FROM "notes" n
WHERE s."entityType" = 'NOTE' AND s."entityId" = n."id"::text;

-- 3. Remove memory whose source was deleted or moved to another organization
DELETE FROM "semantic_memories" s
WHERE s."entityType" = 'MEETING' AND s."entityId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "meetings" m WHERE m."id"::text = s."entityId" AND m."orgId" = s."orgId");

-- Notes without an owner are intake items or knowledge base entries and are kept
DELETE FROM "semantic_memories" s
WHERE s."entityType" = 'NOTE' AND s."entityId" IS NOT NULL AND s."ownerUserId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "notes" n WHERE n."id"::text = s."entityId" AND n."orgId" = s."orgId");

DELETE FROM "semantic_memories" s
WHERE s."entityType" = 'DECISION' AND s."entityId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "decisions" d WHERE d."id"::text = s."entityId");
