const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates a candidate organization ID string as a canonical UUID. */
export function normalizeOrgId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Picks the target organization ID for a write operation:
 * explicit dropdown `bodyOrgId` takes precedence over the active `headerOrgId`.
 */
export function pickTargetOrgId(bodyOrgId?: string | null, headerOrgId?: string | null): string | undefined {
  return normalizeOrgId(bodyOrgId) ?? normalizeOrgId(headerOrgId);
}

/** Prisma where-clause helper for strict per-organization scoping. */
export function orgFilter(orgId?: string | null): { orgId?: string } {
  const valid = normalizeOrgId(orgId);
  return valid ? { orgId: valid } : {};
}
