-- ai_generated_code: per-domain verification, plus hashed SCIM keys and invitation tokens

CREATE TABLE "organization_domains" (
  "id" UUID NOT NULL,
  "domain" TEXT NOT NULL,
  "verificationToken" TEXT NOT NULL,
  "verifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "orgId" UUID NOT NULL,
  CONSTRAINT "organization_domains_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "organization_domains_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "organization_domains_orgId_domain_key" ON "organization_domains" ("orgId", "domain");
CREATE INDEX "organization_domains_domain_idx" ON "organization_domains" ("domain");
-- Not expressible in schema.prisma: only one organization can hold a verified domain
CREATE UNIQUE INDEX "organization_domains_verified_domain_key" ON "organization_domains" ("domain") WHERE "verifiedAt" IS NOT NULL;

-- Every previously claimed domain is kept, but starts unverified
INSERT INTO "organization_domains" ("id", "orgId", "domain", "verificationToken")
SELECT gen_random_uuid(), claimed."orgId", claimed."domain",
       'nxtwork-verify=' || replace(gen_random_uuid()::text, '-', '')
FROM (
  SELECT "id" AS "orgId", lower(trim("domain")) AS "domain" FROM "organizations" WHERE trim(coalesce("domain", '')) <> ''
  UNION
  SELECT "id", lower(trim(entry)) FROM "organizations", unnest("allowedDomains") AS entry WHERE trim(entry) <> ''
) AS claimed;

-- Keep the issued DNS token for the primary domain so a published TXT record stays valid
UPDATE "organization_domains" d
SET "verificationToken" = o."domainVerificationToken"
FROM "organizations" o
WHERE o."id" = d."orgId" AND lower(trim(o."domain")) = d."domain" AND o."domainVerificationToken" IS NOT NULL;

-- The old timestamp survived domain changes, so it is trusted only when the audit log shows that this exact
-- domain passed the DNS check. If several organizations qualify, the earliest verification wins.
WITH proven AS (
  SELECT DISTINCT ON (d."domain") d."id", o."domainVerifiedAt"
  FROM "organization_domains" d
  JOIN "organizations" o ON o."id" = d."orgId" AND lower(trim(o."domain")) = d."domain"
  WHERE o."domainVerifiedAt" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "audit_logs" a
      WHERE a."orgId" = o."id" AND a."action" = 'DOMAIN_VERIFIED' AND lower(a."payload"->>'domain') = d."domain"
    )
  ORDER BY d."domain", o."domainVerifiedAt"
)
UPDATE "organization_domains" d SET "verifiedAt" = proven."domainVerifiedAt" FROM proven WHERE proven."id" = d."id";

ALTER TABLE "organizations"
  DROP COLUMN "domainVerifiedAt",
  DROP COLUMN "domainVerificationToken",
  DROP COLUMN "allowedDomains";

-- Existing SCIM keys and invitation links keep working; only their hashes are stored
UPDATE "organizations" SET "scimApiKey" = encode(sha256(convert_to("scimApiKey", 'UTF8')), 'hex') WHERE "scimApiKey" IS NOT NULL;
ALTER TABLE "organizations" RENAME COLUMN "scimApiKey" TO "scimApiKeyHash";
ALTER INDEX "organizations_scimApiKey_key" RENAME TO "organizations_scimApiKeyHash_key";

UPDATE "org_invitations" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
ALTER TABLE "org_invitations" RENAME COLUMN "token" TO "tokenHash";
ALTER INDEX "org_invitations_token_key" RENAME TO "org_invitations_tokenHash_key";
