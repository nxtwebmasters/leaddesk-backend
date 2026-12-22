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

/** Prisma where-clause helper for strict per-organization scoping. Fail closed when org is missing. */
export function orgFilter(orgId?: string | null): { orgId: string } {
  const valid = normalizeOrgId(orgId);
  if (!valid) {
    throw new Error('Active organization context is required.');
  }
  return { orgId: valid };
}

/** True when a URL organization id matches the verified request organization. */
export function orgParamMatches(verifiedOrgId?: string | null, paramOrgId?: string | null): boolean {
  const verified = normalizeOrgId(verifiedOrgId);
  const param = normalizeOrgId(paramOrgId);
  return Boolean(verified && param && verified.toLowerCase() === param.toLowerCase());
}
