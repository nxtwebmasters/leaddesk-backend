import { Request, Response } from 'express';
import { prisma } from '../prisma';
import { sendError } from '../response';
import { normalizeOrgId, pickTargetOrgId, orgFilter } from './org-scope-pure';

export { normalizeOrgId, pickTargetOrgId, orgFilter };

// ai_generated_code: Reads only the verified active organization id populated by tenantContext middleware
export function extractRequestOrgId(req: Request): string | undefined {
  return normalizeOrgId(req.orgId);
}

// ai_generated_code: Returns verified req.orgId or throws if tenant context was not established
export function requireVerifiedOrgId(req: Request): string {
  const orgId = normalizeOrgId(req.orgId);
  if (!orgId) {
    throw new Error('Active organization context is required.');
  }
  return orgId;
}

// ai_generated_code: Require verified tenant context and send 403 when missing
export function requireVerifiedOrgIdOrSend(req: Request, res: Response): string | null {
  const orgId = normalizeOrgId(req.orgId);
  if (!orgId) {
    sendError(res, 'FORBIDDEN', 'Active organization context is required.', 403);
    return null;
  }
  return orgId;
}

/**
 * Resolves and verifies that the authenticated user belongs to the target organization.
 * Prefers an explicit `bodyOrgId` (chosen from a dropdown in a create/edit form),
 * falling back to the verified request `req.orgId`.
 */
export async function resolveVerifiedOrgId(
  userId: string,
  req: Request,
  bodyOrgId?: string | null
): Promise<string | undefined> {
  const candidate = pickTargetOrgId(bodyOrgId, extractRequestOrgId(req));
  if (!candidate) return undefined;

  // ai_generated_code: Verify membership exists AND is active before permitting cross-org assignment
  const membership = await prisma.orgMembership.findUnique({
    where: { orgId_userId: { orgId: candidate, userId } },
    select: { orgId: true, isActive: true },
  });
  if (!membership || !membership.isActive) {
    throw new Error('You do not have active access to the selected organization.');
  }
  return membership.orgId;
}
