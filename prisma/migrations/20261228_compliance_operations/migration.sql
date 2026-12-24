-- Audit retention keeps the hash of the last removed entry, so the remaining chain can still be verified

CREATE TABLE "audit_checkpoints" (
  "orgId" UUID NOT NULL,
  "lastHash" TEXT NOT NULL,
  "lastCreatedAt" TIMESTAMP(3) NOT NULL,
  "purgedCount" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "audit_checkpoints_pkey" PRIMARY KEY ("orgId")
);
ALTER TABLE "audit_checkpoints" ADD CONSTRAINT "audit_checkpoints_orgId_fkey"
  FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Earlier purges left no checkpoint. One is added only when the audit log itself records such a purge.
INSERT INTO "audit_checkpoints" ("orgId", "lastHash", "lastCreatedAt", "purgedCount", "updatedAt")
SELECT first_row."orgId", first_row."prevHash", first_row."createdAt" - INTERVAL '1 millisecond', purges."total", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON ("orgId") "orgId", "prevHash", "createdAt" FROM "audit_logs" ORDER BY "orgId", "createdAt", "id"
) first_row
JOIN (
  SELECT "orgId", COALESCE(SUM(("payload"->>'purgedCount')::INTEGER), 0)::INTEGER AS "total"
  FROM "audit_logs"
  WHERE "action" = 'DATA_RETENTION_PURGE' AND "entityType" = 'AUDIT_LOGS' AND "payload"->>'action' = 'DELETE'
  GROUP BY "orgId"
) purges ON purges."orgId" = first_row."orgId"
WHERE first_row."prevHash" NOT LIKE 'GENESIS_BLOCK_%';

-- Key results with a target below the starting value were always stored with the wrong progress
WITH fixed AS (
  UPDATE "key_results"
  SET "progressPercent" = ROUND(
        LEAST(100, GREATEST(0, ("currentValue" - "initialValue") / ("targetValue" - "initialValue") * 100))::NUMERIC, 1
      )::DOUBLE PRECISION,
      "status" = CASE
        WHEN "status" = 'CANCELLED' THEN "status"
        WHEN "currentValue" <= "targetValue" THEN 'COMPLETED'::"OkrStatus"
        WHEN ("currentValue" - "initialValue") / ("targetValue" - "initialValue") * 100 < 30 THEN 'AT_RISK'::"OkrStatus"
        ELSE 'ON_TRACK'::"OkrStatus"
      END
  WHERE "targetValue" < "initialValue"
  RETURNING "id", "objectiveId", "progressPercent"
), averages AS (
  SELECT k."objectiveId", ROUND(AVG(COALESCE(f."progressPercent", k."progressPercent"))::NUMERIC, 1)::DOUBLE PRECISION AS "progress"
  FROM "key_results" k
  LEFT JOIN fixed f ON f."id" = k."id"
  WHERE k."objectiveId" IN (SELECT "objectiveId" FROM fixed)
  GROUP BY k."objectiveId"
)
UPDATE "objectives" o
SET "progressPercent" = a."progress",
    "status" = CASE
      WHEN o."status" = 'CANCELLED' THEN o."status"
      WHEN a."progress" >= 100 THEN 'COMPLETED'::"OkrStatus"
      WHEN a."progress" < 40 THEN 'AT_RISK'::"OkrStatus"
      ELSE 'ON_TRACK'::"OkrStatus"
    END
FROM averages a
WHERE a."objectiveId" = o."id";
