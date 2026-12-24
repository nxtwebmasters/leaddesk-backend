-- Delegated task access, organization scope for decisions, recoverable task deletion, tags per organization

ALTER TABLE "tasks" ADD COLUMN "assigneeUserId" UUID;
ALTER TABLE "tasks" ADD COLUMN "deletedAt" TIMESTAMP(3);
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assigneeUserId_fkey"
  FOREIGN KEY ("assigneeUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "tasks_assigneeUserId_orgId_idx" ON "tasks"("assigneeUserId", "orgId");
CREATE INDEX "tasks_deletedAt_idx" ON "tasks"("deletedAt");

-- Existing delegated tasks: the assignee gets access only as an active member of the same organization
UPDATE "tasks" t
SET "assigneeUserId" = u."id"
FROM "users" u
JOIN "org_memberships" m ON m."userId" = u."id" AND m."isActive"
WHERE m."orgId" = t."orgId"
  AND lower(u."email") = lower(btrim(t."assigneeEmail"))
  AND u."id" <> t."userId";

ALTER TABLE "decisions" ADD COLUMN "orgId" UUID;
CREATE INDEX "decisions_orgId_decidedAt_idx" ON "decisions"("orgId", "decidedAt");

UPDATE "decisions" d
SET "orgId" = m."orgId", "userId" = COALESCE(d."userId", m."userId")
FROM "meetings" m
WHERE m."id" = d."meetingId";

UPDATE "follow_ups" f SET "orgId" = m."orgId" FROM "meetings" m WHERE f."orgId" IS NULL AND m."id" = f."meetingId";
UPDATE "follow_ups" f SET "orgId" = t."orgId" FROM "tasks" t WHERE f."orgId" IS NULL AND t."id" = f."taskId";

-- Without a link, the organization is certain only when the user has always belonged to a single one.
-- Everything else stays unassigned; list it with: node dist/scripts/report-unassigned-records.js
WITH sole AS (
  SELECT "userId", (array_agg("orgId"))[1] AS "orgId" FROM "org_memberships" GROUP BY "userId" HAVING count(*) = 1
)
UPDATE "decisions" d SET "orgId" = sole."orgId" FROM sole WHERE d."orgId" IS NULL AND d."meetingId" IS NULL AND sole."userId" = d."userId";
WITH sole AS (
  SELECT "userId", (array_agg("orgId"))[1] AS "orgId" FROM "org_memberships" GROUP BY "userId" HAVING count(*) = 1
)
UPDATE "follow_ups" f SET "orgId" = sole."orgId" FROM sole WHERE f."orgId" IS NULL AND sole."userId" = f."userId";

-- Tags were shared by every organization; each one gets its own copy
ALTER TABLE "tags" ADD COLUMN "orgId" UUID;
DROP INDEX "tags_name_key";
INSERT INTO "tags" ("id", "name", "orgId", "createdAt")
SELECT gen_random_uuid(), t."name", used."orgId", t."createdAt"
FROM (
  SELECT nt."tagId", n."orgId" FROM "note_tags" nt JOIN "notes" n ON n."id" = nt."noteId" WHERE n."orgId" IS NOT NULL
  UNION
  SELECT tt."tagId", k."orgId" FROM "task_tags" tt JOIN "tasks" k ON k."id" = tt."taskId" WHERE k."orgId" IS NOT NULL
) used
JOIN "tags" t ON t."id" = used."tagId";
UPDATE "note_tags" nt SET "tagId" = own."id"
FROM "notes" n, "tags" shared, "tags" own
WHERE n."id" = nt."noteId" AND shared."id" = nt."tagId" AND shared."orgId" IS NULL
  AND own."name" = shared."name" AND own."orgId" = n."orgId";
UPDATE "task_tags" tt SET "tagId" = own."id"
FROM "tasks" k, "tags" shared, "tags" own
WHERE k."id" = tt."taskId" AND shared."id" = tt."tagId" AND shared."orgId" IS NULL
  AND own."name" = shared."name" AND own."orgId" = k."orgId";
DELETE FROM "tags" t
WHERE t."orgId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "note_tags" nt WHERE nt."tagId" = t."id")
  AND NOT EXISTS (SELECT 1 FROM "task_tags" tt WHERE tt."tagId" = t."id");
CREATE UNIQUE INDEX "tags_orgId_name_key" ON "tags"("orgId", "name");
