// Lists follow-ups and decisions that belong to no organization and are therefore hidden in the app.
// Read-only. Run: node dist/scripts/report-unassigned-records.js
import { prisma } from '../common/prisma';

async function main() {
  const rows = await prisma.$queryRaw<
    Array<{ kind: string; email: string | null; memberships: number; records: number; ids: string[] }>
  >`
    SELECT r.kind, u."email",
           (SELECT count(*)::int FROM "org_memberships" m WHERE m."userId" = r."userId") AS memberships,
           count(*)::int AS records,
           (array_agg(r."id"::text))[1:20] AS ids
    FROM (
      SELECT 'follow_up' AS kind, "id", "userId" FROM "follow_ups" WHERE "orgId" IS NULL
      UNION ALL
      SELECT 'decision', "id", "userId" FROM "decisions" WHERE "orgId" IS NULL
    ) r
    LEFT JOIN "users" u ON u."id" = r."userId"
    GROUP BY r.kind, u."email", r."userId"
    ORDER BY r.kind, u."email"
  `;
  if (rows.length === 0) {
    console.log('No unassigned follow-ups or decisions.');
    return;
  }
  for (const row of rows) {
    console.log(
      `${row.kind}: ${row.records} record(s) of ${row.email || 'unknown user'} (${row.memberships} memberships), first ids: ${row.ids.join(', ')}`
    );
  }
}

main()
  .catch((err) => {
    console.error('Report failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
