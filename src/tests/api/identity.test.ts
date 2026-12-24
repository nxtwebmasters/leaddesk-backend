import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  addMember,
  api,
  createTenant,
  createUser,
  prisma,
  startApi,
  stopApi,
  TestTenant,
  TestUser,
} from './test-harness';
import { SamlService } from '../../modules/auth/sso/saml.service';
import { OrgDomainsService } from '../../modules/organizations/org-domains.service';

const uniqueDomain = () => `corp-${crypto.randomBytes(5).toString('hex')}.test`;
const ssoSignIn = (email: string, orgId: string) =>
  SamlService.processSsoIdentity({ email, nameId: email, displayName: 'SSO User' }, orgId);

async function verifiedDomain(orgId: string): Promise<string> {
  const domain = uniqueDomain();
  await OrgDomainsService.claim(orgId, domain);
  await OrgDomainsService.markVerified(orgId, domain);
  return domain;
}

describe('identity and tenant boundaries', () => {
  let tenantA: TestTenant;
  let tenantB: TestTenant;
  let member: TestUser;
  let domainA: string;
  let domainB: string;
  let scimKey: string;

  const scim = (method: string, path: string, body?: unknown) =>
    api(method, `/scim/v2${path}`, { headers: { Authorization: `Bearer ${scimKey}` }, body });

  before(async () => {
    await startApi();
    tenantA = await createTenant('tenant-a');
    tenantB = await createTenant('tenant-b');
    member = await createUser('member');
    await addMember(tenantA.orgId, member, 'MEMBER');
    await prisma.organization.updateMany({
      where: { id: { in: [tenantA.orgId, tenantB.orgId] } },
      data: { ssoEnabled: true },
    });
    domainA = await verifiedDomain(tenantA.orgId);
    domainB = await verifiedDomain(tenantB.orgId);
    const issued = await api('POST', `/api/v1/orgs/${tenantB.orgId}/scim/token`, {
      user: tenantB.owner,
      orgId: tenantB.orgId,
    });
    assert.equal(issued.status, 200, issued.text);
    scimKey = issued.body.data.scimApiKey;
  });
  after(stopApi);

  it('control: a tenant owner can read their own organization but not another tenant', async () => {
    const own = await api('GET', `/api/v1/orgs/${tenantA.orgId}`, { user: tenantA.owner, orgId: tenantA.orgId });
    assert.equal(own.status, 200, own.text);
    const other = await api('GET', `/api/v1/orgs/${tenantB.orgId}`, { user: tenantA.owner, orgId: tenantA.orgId });
    assert.ok([403, 404].includes(other.status), other.text);
  });

  describe('B1: SSO sign-in', () => {
    it('rejects an existing user outside the verified domains', async () => {
      const victim = await createUser('victim', domainB);
      await assert.rejects(ssoSignIn(victim.email, tenantA.orgId), /not verified for SSO/);
      assert.equal(await prisma.orgMembership.count({ where: { orgId: tenantA.orgId, userId: victim.id } }), 0);
    });

    it('signs in and provisions users in a verified domain', async () => {
      const session = await ssoSignIn(`new-hire@${domainA}`, tenantA.orgId);
      assert.equal(session.user.orgId, tenantA.orgId);
      assert.equal(session.user.role, 'MEMBER');
    });

    it('rejects platform administrators and offboarded members', async () => {
      const admin = await createUser('platform-admin', domainA);
      await prisma.user.update({ where: { id: admin.id }, data: { platformRole: 'SUPER_ADMIN' } });
      await assert.rejects(ssoSignIn(admin.email, tenantA.orgId), /platform sign-in/);

      const leaver = await createUser('leaver', domainA);
      const membershipId = await addMember(tenantA.orgId, leaver, 'MEMBER');
      await prisma.orgMembership.update({ where: { id: membershipId }, data: { isActive: false } });
      await assert.rejects(ssoSignIn(leaver.email, tenantA.orgId), /deactivated/);
    });
  });

  describe('B2: domain ownership', () => {
    const lookup = async (domain: string) =>
      (await api('GET', `/api/v1/auth/sso/lookup?domain=${domain}`)).body.data;

    it('ignores unverified claims and routes verified domains', async () => {
      const claimed = uniqueDomain();
      const saved = await api('PATCH', `/api/v1/orgs/${tenantA.orgId}/sso`, {
        user: tenantA.owner,
        orgId: tenantA.orgId,
        body: { ssoEnabled: true, enforceSso: true, allowedDomains: [domainA, claimed] },
      });
      assert.equal(saved.status, 200, saved.text);
      assert.equal((await lookup(claimed)).ssoAvailable, false);
      const verified = await lookup(domainA);
      assert.equal(verified.orgId, tenantA.orgId);
      assert.equal(verified.enforceSso, true);
    });

    it('does not carry verification over when the organization domain is changed', async () => {
      const target = uniqueDomain();
      const res = await api('PATCH', `/api/v1/orgs/${tenantA.orgId}`, {
        user: tenantA.owner,
        orgId: tenantA.orgId,
        body: { domain: target },
      });
      assert.equal(res.status, 200, res.text);
      assert.equal((await lookup(target)).ssoAvailable, false);
    });

    it('allows only one organization to verify a domain', async () => {
      await OrgDomainsService.claim(tenantB.orgId, domainA);
      await assert.rejects(OrgDomainsService.markVerified(tenantB.orgId, domainA), /already verified/);
      assert.equal((await lookup(domainA)).orgId, tenantA.orgId);
    });
  });

  describe('B3: secrets in organization responses', () => {
    it('never returns key hashes, invitation tokens or verification tokens to members', async () => {
      const invited = await api('POST', `/api/v1/orgs/${tenantA.orgId}/invitations`, {
        user: tenantA.owner,
        orgId: tenantA.orgId,
        body: { email: `pending-${crypto.randomUUID()}@example.test`, role: 'MEMBER' },
      });
      assert.equal(invited.status, 201, invited.text);
      const issued = await api('POST', `/api/v1/orgs/${tenantA.orgId}/scim/token`, {
        user: tenantA.owner,
        orgId: tenantA.orgId,
      });
      const org = await prisma.organization.findUniqueOrThrow({
        where: { id: tenantA.orgId },
        include: { domains: true, invitations: true },
      });
      const secrets = [
        invited.body.data.invitation.token,
        issued.body.data.scimApiKey,
        org.scimApiKeyHash!,
        ...org.domains.map((d) => d.verificationToken),
        ...org.invitations.map((i) => i.tokenHash),
      ];

      for (const path of ['/api/v1/orgs/my', `/api/v1/orgs/${tenantA.orgId}`, `/api/v1/orgs/${tenantA.orgId}/hierarchy`]) {
        for (const user of [member, tenantA.owner]) {
          const res = await api('GET', path, { user, orgId: tenantA.orgId });
          assert.ok(!secrets.some((secret) => res.text.includes(secret)), `${path} exposed a secret`);
        }
      }
      const asMember = await api('GET', `/api/v1/orgs/${tenantA.orgId}`, { user: member, orgId: tenantA.orgId });
      assert.deepEqual(asMember.body.data.organization.invitations, []);
    });

    it('accepts an invitation once, and resending retires the previous link', async () => {
      const invitee = await createUser('invitee');
      const ctx = { user: tenantA.owner, orgId: tenantA.orgId };
      const invited = await api('POST', `/api/v1/orgs/${tenantA.orgId}/invitations`, {
        ...ctx,
        body: { email: invitee.email, role: 'MANAGER' },
      });
      const { id, token: firstToken } = invited.body.data.invitation;
      const resent = await api('POST', `/api/v1/orgs/${tenantA.orgId}/invitations/${id}/resend`, ctx);
      const secondToken = resent.body.data.invitation.token;

      const accept = (token: string) =>
        api('POST', '/api/v1/orgs/invitations/accept', { user: invitee, body: { token } });
      assert.equal((await accept(firstToken)).status, 400);
      const accepted = await accept(secondToken);
      assert.equal(accepted.status, 200, accepted.text);
      assert.equal(accepted.body.data.membership.role, 'MANAGER');
      assert.equal((await accept(secondToken)).status, 400);
    });
  });

  describe('B4: SCIM boundaries', () => {
    it('cannot attach, rename or deactivate an account outside the verified domains', async () => {
      const outsider = await createUser('outsider', domainA);
      const res = await scim('POST', '/Users', { userName: outsider.email, displayName: 'Renamed', active: false });
      assert.equal(res.status, 400, res.text);
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: outsider.id } });
      assert.equal(stored.isActive, true);
      assert.equal(stored.displayName, 'outsider');
      assert.equal(await prisma.orgMembership.count({ where: { orgId: tenantB.orgId, userId: outsider.id } }), 0);
    });

    it('offboards an invited external member from this organization only', async () => {
      const contractor = await createUser('contractor', uniqueDomain());
      await addMember(tenantB.orgId, contractor, 'MEMBER');
      const res = await scim('PATCH', `/Users/${contractor.id}`, {
        Operations: [{ op: 'replace', path: 'active', value: 'False' }],
      });
      assert.equal(res.status, 200, res.text);
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: contractor.id },
        include: { orgMemberships: true },
      });
      assert.equal(stored.isActive, true);
      assert.equal(stored.orgMemberships[0].isActive, false);
    });

    it('provisions, deactivates and reactivates users in a verified domain', async () => {
      const created = await scim('POST', '/Users', { userName: `employee@${domainB}`, displayName: 'Employee' });
      assert.equal(created.status, 201, created.text);
      const setActive = (value: unknown) =>
        scim('PATCH', `/Users/${created.body.id}`, { Operations: [{ op: 'replace', path: 'active', value }] });
      assert.equal((await setActive('False')).body.active, false);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: created.body.id } })).isActive, false);
      assert.equal((await setActive(true)).body.active, true);
    });

    it('cannot deactivate the last owner and rejects an unknown key', async () => {
      assert.equal((await scim('DELETE', `/Users/${tenantB.owner.id}`)).status, 404);
      const owner = await prisma.orgMembership.findFirstOrThrow({
        where: { orgId: tenantB.orgId, userId: tenantB.owner.id },
      });
      assert.equal(owner.isActive, true);
      const res = await api('GET', '/scim/v2/Users', { headers: { Authorization: 'Bearer ld_scim_unknown' } });
      assert.equal(res.status, 401);
    });
  });
});
