import { PrismaClient } from '@prisma/client';

/**
 * Before several providers could stay connected, the single active provider per org was the only usable one.
 * Orgs whose active provider has no default yet get it promoted to default. Idempotent: orgs that already
 * have a default are left alone, so it is safe to run on every startup.
 */
export async function backfillAiProviderDefaults(client: PrismaClient) {
  const activeRows = await client.organizationAiConfig.findMany({
    where: { isActive: true },
    orderBy: { updatedAt: 'desc' },
    select: { id: true, orgId: true, isDefault: true },
  });

  const orgsWithDefault = new Set(activeRows.filter((row) => row.isDefault).map((row) => row.orgId));
  const seenOrgs = new Set<string>();
  const rowsToPromote: string[] = [];

  for (const row of activeRows) {
    if (orgsWithDefault.has(row.orgId) || seenOrgs.has(row.orgId)) continue;
    seenOrgs.add(row.orgId);
    rowsToPromote.push(row.id);
  }

  if (rowsToPromote.length === 0) return;

  await client.organizationAiConfig.updateMany({
    where: { id: { in: rowsToPromote } },
    data: { isDefault: true },
  });
  console.log(`🤖 Set default AI provider for ${rowsToPromote.length} organization(s).`);
}
