import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOrgId, pickTargetOrgId, orgFilter } from '../common/utils/org-scope-pure';

describe('org-scope isolation helpers', () => {
  it('rejects non-uuid org ids', () => {
    assert.equal(normalizeOrgId('not-a-uuid'), undefined);
    assert.equal(normalizeOrgId(''), undefined);
  });

  it('prefers explicit body org id over header org id', () => {
    const body = '11111111-1111-4111-8111-111111111111';
    const header = '22222222-2222-4222-8222-222222222222';
    assert.equal(pickTargetOrgId(body, header), body);
  });

  it('scopes prisma filters to a verified org id', () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    assert.deepEqual(orgFilter(orgId), { orgId });
  });

  it('fails closed when org id is missing or invalid', () => {
    assert.throws(() => orgFilter(undefined), /Active organization context is required/);
    assert.throws(() => orgFilter('bad'), /Active organization context is required/);
  });
});
