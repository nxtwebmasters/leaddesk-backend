import { Prisma } from '@prisma/client';

// ai_generated_code: the only rule for who can read organization memory. Every reader must use one of these filters.

/** Memory one person can read: shared entries plus their own personal entries. */
export function visibleMemoryWhere(orgId: string, viewerUserId?: string | null): Prisma.SemanticMemoryWhereInput {
  return {
    orgId,
    AND: [
      {
        OR: [
          { visibility: { in: ['ORG', 'TEAM'] } },
          ...(viewerUserId ? [{ visibility: 'PERSONAL', ownerUserId: viewerUserId }] : []),
        ],
      },
    ],
  };
}

/** The same rule for raw SQL. `viewerParam` is the placeholder that holds the viewer id or NULL. */
export function visibleMemorySql(viewerParam: string): string {
  return `("visibility" IN ('ORG', 'TEAM') OR ("visibility" = 'PERSONAL' AND "ownerUserId" = ${viewerParam}::uuid))`;
}
