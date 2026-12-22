import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeOrgId,
  pickTargetOrgId,
  orgFilter,
} from '../src/common/utils/org-scope-pure.ts';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

describe('org-scope-pure helpers', () => {
  it('normalizeOrgId accepts canonical UUIDs and trims whitespace', () => {
    assert.equal(normalizeOrgId(`  ${ORG_A}  `), ORG_A);
    assert.equal(normalizeOrgId(ORG_B.toUpperCase()), ORG_B.toUpperCase());
  });

  it('normalizeOrgId rejects non-UUID values and empty strings', () => {
    assert.equal(normalizeOrgId(''), undefined);
    assert.equal(normalizeOrgId(null), undefined);
    assert.equal(normalizeOrgId(undefined), undefined);
    assert.equal(normalizeOrgId('not-a-uuid'), undefined);
    assert.equal(normalizeOrgId('my-org-slug'), undefined);
  });

  it('pickTargetOrgId prefers explicit dropdown bodyOrgId over active headerOrgId', () => {
    assert.equal(pickTargetOrgId(ORG_B, ORG_A), ORG_B);
    assert.equal(pickTargetOrgId(undefined, ORG_A), ORG_A);
    assert.equal(pickTargetOrgId('', ORG_A), ORG_A);
    assert.equal(pickTargetOrgId('invalid', ORG_A), ORG_A);
    assert.equal(pickTargetOrgId(null, null), undefined);
  });

  it('orgFilter returns strict { orgId } clause for valid UUID and throws otherwise', () => {
    assert.deepEqual(orgFilter(ORG_A), { orgId: ORG_A });
    assert.throws(() => orgFilter(undefined), /Active organization context is required/);
    assert.throws(() => orgFilter('bad-id'), /Active organization context is required/);
  });
});
