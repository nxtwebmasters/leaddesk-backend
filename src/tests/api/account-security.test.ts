// ai_generated_code: account, token and outbound request security
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { addMember, api, createTenant, createUser, prisma, startApi, stopApi, TestTenant } from './test-harness';
import { MfaService } from '../../modules/auth/mfa/mfa.service';
import { SamlService } from '../../modules/auth/sso/saml.service';
import { TokenService } from '../../modules/auth/token.service';
import { InteractiveActionsService } from '../../modules/integrations/interactive-actions.service';
import { decryptSensitiveValue } from '../../common/crypto';
import { assertSafeExternalUrl, isPrivateIpAddress, safeFetch } from '../../common/security/ssrf';

const PASSWORD = 'correct-horse-battery';
let tenant: TestTenant;

before(async () => {
  await startApi();
  tenant = await createTenant('security');
});
after(stopApi);

async function userWithPassword(label: string, data: Record<string, unknown> = {}) {
  const user = await createUser(label);
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: await bcrypt.hash(PASSWORD, 4), ...data },
  });
  return user;
}

const login = (email: string, password = PASSWORD, extra: Record<string, unknown> = {}) =>
  api('POST', '/api/v1/auth/login', { body: { email, password, ...extra } });

test('a new account gets no session until its email address is confirmed', async () => {
  const email = `new-${crypto.randomBytes(4).toString('hex')}@example.test`;
  const registered = await api('POST', '/api/v1/auth/register', {
    body: { displayName: 'New User', email, password: PASSWORD },
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.data.verificationRequired, true);
  assert.equal(registered.body.data.accessToken, undefined);

  const blocked = await login(email);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'EMAIL_NOT_VERIFIED');

  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  const token = crypto.randomBytes(32).toString('hex');
  await prisma.emailVerificationToken.create({
    data: { userId: user.id, tokenHash: TokenService.hashToken(token), expiresAt: new Date(Date.now() + 60_000) },
  });
  assert.equal((await login(email, 'wrong-password', { verificationToken: token })).status, 401);
  assert.equal((await login(email, PASSWORD, { verificationToken: token })).status, 200);
  assert.equal((await login(email)).status, 200);
});

test('a confirmation token only works for the account it was sent to', async () => {
  const victim = await userWithPassword('victim', { emailVerifiedAt: null });
  const other = await userWithPassword('other', { emailVerifiedAt: null });
  const token = crypto.randomBytes(32).toString('hex');
  await prisma.emailVerificationToken.create({
    data: { userId: other.id, tokenHash: TokenService.hashToken(token), expiresAt: new Date(Date.now() + 60_000) },
  });
  assert.equal((await login(victim.email, PASSWORD, { verificationToken: token })).status, 403);
});

test('SSO sign-in to an unconfirmed account disables the password it was registered with', async () => {
  const domain = `sso-${crypto.randomBytes(4).toString('hex')}.test`;
  const org = await prisma.organization.update({ where: { id: tenant.orgId }, data: { ssoEnabled: true } });
  await prisma.organizationDomain.create({
    data: { orgId: org.id, domain, verificationToken: 'x', verifiedAt: new Date() },
  });
  const squatter = await createUser('squatter', domain);
  await prisma.user.update({
    where: { id: squatter.id },
    data: { passwordHash: await bcrypt.hash(PASSWORD, 4), emailVerifiedAt: null },
  });
  await SamlService.processSsoIdentity(
    { email: squatter.email, nameId: squatter.email, displayName: 'Real Person' },
    org.id
  );
  assert.equal((await login(squatter.email)).status, 401);
});

test('ten wrong passwords lock the account, and a password reset unlocks it', async () => {
  const user = await userWithPassword('lockout');
  for (let i = 0; i < 10; i++) assert.equal((await login(user.email, 'wrong')).status, 401);
  const locked = await login(user.email);
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'ACCOUNT_LOCKED');

  const token = crypto.randomBytes(32).toString('hex');
  await prisma.passwordResetToken.create({
    data: { userId: user.id, tokenHash: TokenService.hashToken(token), expiresAt: new Date(Date.now() + 60_000) },
  });
  const reset = await api('POST', '/api/v1/auth/reset-password', { body: { token, newPassword: 'another-password' } });
  assert.equal(reset.status, 200);
  assert.equal((await login(user.email, 'another-password')).status, 200);
});

test('an authenticator code works once, and wrong codes count toward the lock', async () => {
  const secret = MfaService.generateBase32Secret();
  const user = await userWithPassword('mfa', {
    mfaEnabled: true,
    mfaSecretEncrypted: MfaService.encryptSecret(secret),
  });
  const verify = async (code: string) => {
    const challenge = (await login(user.email)).body.data.mfaChallengeToken;
    return api('POST', '/api/v1/auth/mfa/verify-login', { body: { mfaChallengeToken: challenge, code } });
  };
  const code = MfaService.generateTotp(secret);
  assert.equal((await verify(code)).status, 200);
  assert.equal((await verify(code)).status, 401, 'the same code is rejected');

  await prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 9 } });
  assert.equal((await verify('ZZZZ-ZZZZ')).status, 401);
  assert.equal((await login(user.email)).status, 429);
});

test('replacing an active authenticator needs the password and a current code', async () => {
  const secret = MfaService.generateBase32Secret();
  const user = await userWithPassword('mfa-replace', {
    mfaEnabled: true,
    mfaSecretEncrypted: MfaService.encryptSecret(secret),
  });
  assert.equal((await api('POST', '/api/v1/auth/mfa/setup', { user, body: {} })).status, 400);
  const enrollToken = TokenService.signMfaChallengeToken(user.id, user.email, 'mfa_enroll');
  const forced = await api('POST', '/api/v1/auth/mfa/setup', { body: { mfaChallengeToken: enrollToken } });
  assert.equal(forced.status, 400);
  const allowed = await api('POST', '/api/v1/auth/mfa/setup', {
    user,
    body: { currentPassword: PASSWORD, code: MfaService.generateTotp(secret) },
  });
  assert.equal(allowed.status, 200);
});

test('the SSO code exchange returns an MFA challenge for tenant users and works once', async () => {
  const user = await userWithPassword('sso-mfa', { mfaEnabled: true });
  const code = crypto.randomBytes(32).toString('hex');
  await prisma.ssoAuthCode.create({
    data: {
      codeHash: TokenService.hashToken(code),
      userId: user.id,
      orgId: tenant.orgId,
      accessToken: TokenService.signMfaChallengeToken(user.id, user.email, 'mfa_verify'),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const [first, second] = await Promise.all([
    api('POST', '/api/v1/auth/sso/exchange', { body: { code } }),
    api('POST', '/api/v1/auth/sso/exchange', { body: { code } }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 401]);
  const ok = first.status === 200 ? first : second;
  assert.equal(ok.body.data.mfaRequired, true);
  assert.equal(ok.body.data.accessToken, undefined);
});

test('administrators cannot hand out more access than they have', async () => {
  const { orgId, owner } = tenant;
  const ownerMembership = await prisma.orgMembership.findFirstOrThrow({ where: { orgId, userId: owner.id } });
  const admin = await createUser('admin');
  const adminMembership = await addMember(orgId, admin, 'ORG_ADMIN');
  const delegate = await createUser('delegate');
  const delegateMembership = await addMember(orgId, delegate, 'MEMBER');
  await prisma.orgMembership.update({
    where: { id: delegateMembership },
    data: { grantedPermissions: ['rbac:manage'] },
  });
  const member = await createUser('member');
  const memberMembership = await addMember(orgId, member, 'MEMBER');

  const invite = (user: typeof admin, role: string) =>
    api('POST', `/api/v1/orgs/${orgId}/invitations`, {
      user,
      orgId,
      body: { email: `${crypto.randomBytes(4).toString('hex')}@example.test`, role },
    });
  assert.equal((await invite(admin, 'OWNER')).status, 403);
  assert.equal((await invite(delegate, 'ORG_ADMIN')).status, 403);
  assert.equal((await invite(admin, 'ORG_ADMIN')).status, 201);

  const patch = (user: typeof admin, id: string, body: unknown) =>
    api('PATCH', `/api/v1/orgs/${orgId}/members/${id}`, { user, orgId, body });
  assert.equal((await patch(delegate, delegateMembership, { role: 'DIRECTOR' })).status, 403);
  assert.equal((await patch(delegate, memberMembership, { grantedPermissions: ['org:settings'] })).status, 403);
  assert.equal((await patch(delegate, adminMembership, { title: 'x' })).status, 403);
  assert.equal((await patch(admin, memberMembership, { role: 'MANAGER' })).status, 200);

  const remove = (user: typeof admin, id: string) =>
    api('DELETE', `/api/v1/orgs/${orgId}/members/${id}`, { user, orgId });
  assert.equal((await remove(admin, ownerMembership.id)).status, 403);
  assert.equal((await remove(owner, ownerMembership.id)).status, 400, 'the last owner stays');
});

test('managers and team leads must belong to the organization', async () => {
  const { orgId, owner } = tenant;
  const outside = await createTenant('outside');
  const outsideMembership = await prisma.orgMembership.findFirstOrThrow({ where: { orgId: outside.orgId } });
  const a = await addMember(orgId, await createUser('report-a'), 'MEMBER');
  const b = await addMember(orgId, await createUser('report-b'), 'MEMBER');
  const setManager = (id: string, reportsToId: string) =>
    api('PATCH', `/api/v1/orgs/${orgId}/members/${id}`, { user: owner, orgId, body: { reportsToId } });
  assert.equal((await setManager(a, outsideMembership.id)).status, 403);
  assert.equal((await setManager(a, b)).status, 200);
  assert.equal((await setManager(b, a)).status, 400, 'loops are rejected');

  const workspace = await prisma.workspace.create({ data: { orgId, name: 'W', slug: 'w' } });
  const team = await api('POST', `/api/v1/orgs/${orgId}/teams`, {
    user: owner,
    orgId,
    body: { name: 'Team', workspaceId: workspace.id, leadUserId: outside.owner.id },
  });
  assert.equal(team.status, 403);
});

test('an extension token can capture but cannot change or read anything else', async () => {
  const token = `ldext_${crypto.randomBytes(24).toString('hex')}`;
  await prisma.user.update({
    where: { id: tenant.owner.id },
    data: {
      extensionTokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      extensionTokenExpiresAt: new Date(Date.now() + 60_000),
      extensionTokenScopes: ['capture:write'],
    },
  });
  const call = (method: string, path: string, body?: unknown) =>
    api(method, path, { orgId: tenant.orgId, body, headers: { 'x-extension-token': token } });
  assert.equal((await call('GET', '/api/v1/auth/me')).status, 200);
  assert.equal((await call('POST', '/api/v1/inbox', { content: 'From the extension' })).status, 201);
  assert.equal((await call('GET', '/api/v1/inbox')).status, 403);
  assert.equal((await call('GET', '/api/v1/tasks')).status, 403, 'scope tasks:read was not granted');
  assert.equal((await call('POST', '/api/v1/meetings/ingest', {})).status, 403);
  assert.equal((await call('PATCH', `/api/v1/orgs/${tenant.orgId}`, { name: 'Taken over' })).status, 403);
  assert.equal((await call('GET', `/api/v1/orgs/${tenant.orgId}`)).status, 403);
});

test('webhook secrets are encrypted, shown once, and still verify webhooks', async () => {
  const { orgId, owner } = tenant;
  const created = await api('POST', '/api/v1/integrations', {
    user: owner,
    orgId,
    body: { provider: 'GITLAB', name: 'GitLab' },
  });
  assert.equal(created.status, 201);
  const { id, webhookSecret } = created.body.data;
  const stored = await prisma.integration.findUniqueOrThrow({ where: { id } });
  assert.ok(stored.webhookSecret!.startsWith('v1:'));
  assert.equal(decryptSensitiveValue(stored.webhookSecret!), webhookSecret);

  const listed = await api('GET', '/api/v1/integrations', { user: owner, orgId });
  assert.ok(!listed.text.includes(webhookSecret));
  assert.ok(!listed.text.includes(stored.webhookSecret!));
  assert.ok(listed.text.includes('"hasWebhookSecret":true'));

  const send = (secret: string) =>
    api('POST', `/api/v1/engops/webhooks/incident/${id}`, {
      body: { title: 'Outage', severity: 'SEV1' },
      headers: { 'x-webhook-secret': secret },
    });
  assert.equal((await send('wrong')).status, 401);
  assert.notEqual((await send(webhookSecret)).status, 401);

  await prisma.integration.update({ where: { id }, data: { webhookSecret: 'saved-before-encryption' } });
  assert.notEqual((await send('saved-before-encryption')).status, 401);
});

test('a Teams action cannot name the user it runs as', async () => {
  const key = crypto.randomBytes(32).toString('base64');
  await prisma.integration.create({
    data: { orgId: tenant.orgId, provider: 'TEAMS', name: 'Teams', webhookSecret: key },
  });
  const raw = JSON.stringify({ userId: tenant.owner.id, action: 'OPEN_DASHBOARD' });
  const signature = crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(raw).digest('base64');
  await assert.rejects(
    InteractiveActionsService.handleTeams({ authorization: `HMAC ${signature}` }, raw, JSON.parse(raw)),
    /Unable to resolve Teams actor/
  );
});

test('outbound requests cannot reach private addresses', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '::ffff:7f00:1', '[::ffff:a9fe:a9fe]', 'fd00::1', '64:ff9b::7f00:1']) {
    assert.equal(isPrivateIpAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPrivateIpAddress(ip), false, ip);
  for (const url of [
    'http://localhost/',
    'http://localhost./',
    'http://2130706433/',
    'http://[::ffff:127.0.0.1]/',
    'http://metadata.google.internal/',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(assertSafeExternalUrl(url), /blocked|Disallowed/, url);
    await assert.rejects(safeFetch(url), /blocked|Disallowed/, url);
  }
});
