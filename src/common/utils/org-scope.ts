import { Request } from 'express';
import { prisma } from '../prisma';
import { normalizeOrgId, pickTargetOrgId, orgFilter } from './org-scope-pure';

export { normalizeOrgId, pickTargetOrgId, orgFilter };

/** Reads the active organization id from the request context or x-org-id header. */
export function extractRequestOrgId(req: Request): string | undefined {
  return normalizeOrgId(req.orgId || (req.headers['x-org-id'] as string | undefined));
}

/**
 * Resolves and verifies that the authenticated user belongs to the target organization.
 * Prefers an explicit `bodyOrgId` (chosen from a dropdown in a create/edit form),
 * falling back to the request's active `x-org-id` header.
 */
export async function resolveVerifiedOrgId(
  userId: string,
  req: Request,
  bodyOrgId?: string | null
): Promise<string | undefined> {
  const candidate = pickTargetOrgId(bodyOrgId, extractRequestOrgId(req));
  if (!candidate) return undefined;

  const membership = await prisma.orgMembership.findUnique({
    where: { orgId_userId: { orgId: candidate, userId } },
    select: { orgId: true },
  });
  if (!membership) {
    throw new Error('You do not have access to the selected organization.');
  }
  return membership.orgId;
}
