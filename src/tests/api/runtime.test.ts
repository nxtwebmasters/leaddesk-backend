import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { api, createTenant, createUser, prisma, startApi, stopApi, TestTenant } from './test-harness';
import { AuthService } from '../../modules/auth/auth.service';
import { TokenService } from '../../modules/auth/token.service';
import { IntegrationsService } from '../../modules/integrations/integrations.service';

let tenant: TestTenant;

before(async () => {
  await startApi();
  tenant = await createTenant('runtime');
});
after(stopApi);

async function createRefreshToken(userId: string) {
  const { rawToken, tokenHash, expiresAt } = TokenService.generateRefreshToken();
  await prisma.refreshToken.create({
    data: { userId, tokenHash, expiresAt, familyId: crypto.randomUUID() },
  });
  return rawToken;
}

test('B7: malformed identifiers and bodies are client errors, and the API keeps running', async () => {
  const user = tenant.owner;
  for (const path of [
    '/api/v1/auth/sso/initiate?orgId=not-a-uuid',
    '/api/v1/auth/sso/metadata/not-a-uuid',
    '/api/v1/auth/sso/initiate?orgId[a]=1',
  ]) {
    assert.equal((await api('GET', path)).status, 404, path);
  }
  assert.equal(
    (await api('POST', '/api/v1/auth/sso/callback', { body: { SAMLResponse: 'x', RelayState: 'https://idp.test/' } }))
      .status,
    400
  );
  const badId = await api('GET', '/api/v1/tasks/not-a-uuid', { user, orgId: tenant.orgId });
  assert.equal(badId.status, 400);
  assert.equal(badId.body.error.code, 'VALIDATION_ERROR');
  const unknown = await api('GET', '/api/v1/no-such-route');
  assert.equal(unknown.status, 404);
  assert.equal((await api('GET', '/api/v1/health')).status, 200);
});

test('B10: near-simultaneous refreshes keep the session, late reuse and sign-out end it', async () => {
  const user = await createUser('refresh');
  const first = await createRefreshToken(user.id);
  const [a, b] = await Promise.all([AuthService.refresh(first), AuthService.refresh(first)]);
  assert.ok(a && b);
  assert.ok(await AuthService.refresh(first));

  await prisma.refreshToken.update({
    where: { tokenHash: TokenService.hashToken(first) },
    data: { revokedAt: new Date(Date.now() - 60_000) },
  });
  assert.equal(await AuthService.refresh(first), null);
  assert.equal(await AuthService.refresh(a!.refreshToken), null);

  const second = await createRefreshToken(user.id);
  const rotated = await AuthService.refresh(second);
  await AuthService.logout(rotated!.refreshToken);
  assert.equal(await AuthService.refresh(second), null);
});

test('B11: a repeated capture updates one meeting and does not duplicate its records', async () => {
  const user = tenant.owner;
  const body = {
    title: 'Release planning',
    transcript:
      'Decision: we ship on Friday. Action: Sara will update the changelog. Follow up with Ahmed about the hosting contract.',
    externalMeetingId: `ext-${crypto.randomBytes(4).toString('hex')}`,
  };
  const results = await Promise.all([1, 2, 3].map(() => api('POST', '/api/v1/meetings/ingest', { user, orgId: tenant.orgId, body })));
  for (const res of results) assert.equal(res.status, 201, res.text);
  assert.equal(new Set(results.map((r) => r.body.data.meeting.id)).size, 1);

  const meeting = await prisma.meeting.findFirstOrThrow({
    where: { externalMeetingId: body.externalMeetingId },
    include: { actions: true, decisions: true, followUps: true },
  });
  assert.equal(meeting.orgId, tenant.orgId);
  for (const list of [meeting.actions.map((x) => x.title), meeting.decisions.map((x) => x.title), meeting.followUps.map((x) => x.subject)]) {
    assert.equal(new Set(list).size, list.length);
  }
  for (const f of meeting.followUps) assert.equal(f.orgId, tenant.orgId);
});

test('B11: converting actions twice at the same time creates one task each', async () => {
  const user = tenant.owner;
  const meeting = await prisma.meeting.create({
    data: {
      title: 'Convert',
      startedAt: new Date(),
      userId: user.id,
      orgId: tenant.orgId,
      actions: { create: [{ title: 'One' }, { title: 'Two', ownerName: 'Sara' }] },
    },
  });
  const path = `/api/v1/meetings/${meeting.id}/convert-all-actions`;
  const results = await Promise.all([1, 2].map(() => api('POST', path, { user, orgId: tenant.orgId })));
  for (const res of results) assert.equal(res.status, 200, res.text);
  assert.equal(results.reduce((sum, r) => sum + r.body.data.convertedCount, 0), 2);
});

test('stored plaintext webhook secrets are encrypted once at startup', async () => {
  const integration = await prisma.integration.create({
    data: {
      provider: 'GITHUB',
      name: 'Old',
      orgId: tenant.orgId,
      webhookSecret: 'whsec_old_plaintext',
    },
  });
  assert.ok((await IntegrationsService.encryptStoredWebhookSecrets()) >= 1);
  assert.equal(await IntegrationsService.encryptStoredWebhookSecrets(), 0);
  const saved = await prisma.integration.findUniqueOrThrow({ where: { id: integration.id } });
  assert.match(saved.webhookSecret!, /^v1:/);
});
