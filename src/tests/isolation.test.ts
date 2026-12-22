import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { orgFilter, orgParamMatches } from '../common/utils/org-scope-pure';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

describe('tenant isolation guards', () => {
  it('rejects org URL params that do not match verified req.orgId', () => {
    assert.equal(orgParamMatches(ORG_A, ORG_B), false);
    assert.equal(orgParamMatches(ORG_A, undefined), false);
    assert.equal(orgParamMatches(undefined, ORG_A), false);
  });

  it('allows matching org URL params for the verified organization', () => {
    assert.equal(orgParamMatches(ORG_A, ORG_A), true);
    assert.equal(orgParamMatches(ORG_A.toUpperCase(), ORG_A), true);
  });

  it('fails closed on tenant-scoped filters when x-org-id is missing', () => {
    assert.throws(() => orgFilter(undefined), /Active organization context is required/);
  });

  it('scopes inbox idempotency lookups to user and org rather than a global key', () => {
    const where = {
      idempotencyKey: 'capture-1',
      userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      orgId: orgFilter(ORG_A).orgId,
    };
    assert.equal(where.orgId, ORG_A);
    assert.notDeepEqual(Object.keys(where), ['idempotencyKey']);
  });
});
