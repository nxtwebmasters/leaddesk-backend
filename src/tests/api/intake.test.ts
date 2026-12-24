// ai_generated_code: intake imports read every change, and moving to a new encryption key keeps every stored secret
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import crypto from 'crypto';
import { createTenant, prisma, TestTenant } from './test-harness';
import { decryptSensitiveValue, encryptSensitiveValue } from '../../common/crypto';
import { rotateStoredSecrets } from '../../common/secret-rotation';
import { IntakeIngestService } from '../../modules/intake/intake-ingest.service';
import { IntakeAttachmentsService } from '../../modules/intake/intake-attachments.service';

/* eslint-disable @typescript-eslint/no-require-imports */
const ssrf = require('../../common/security/ssrf');
const realFetch = ssrf.safeFetch;

let tenant: TestTenant;
let respond: (url: URL, init: any) => unknown;
let requests: Array<{ url: URL; init: any }> = [];

before(async () => {
  tenant = await createTenant('intake');
  ssrf.safeFetch = async (raw: string, init: any = {}) => {
    const url = new URL(raw);
    requests.push({ url, init });
    return new Response(JSON.stringify(respond(url, init)), { status: 200 });
  };
});
after(async () => {
  ssrf.safeFetch = realFetch;
  await prisma.$disconnect();
});

async function source(provider: 'JIRA' | 'LINEAR' | 'CLICKUP' | 'GITHUB', config: object) {
  requests = [];
  return prisma.integration.create({
    data: { orgId: tenant.orgId, provider, name: `${provider} ${crypto.randomUUID()}`, apiKey: encryptSensitiveValue('key'), config: { roles: ['SOURCE'], ...config } },
  });
}

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const imported = (integrationId: string) => prisma.intakeItem.count({ where: { integrationId } });

test('Jira: a later sync reads every page and does not depend on the time zone', async () => {
  const integration = await source('JIRA', { baseApiUrl: 'https://team.atlassian.net', jiraDeployment: 'cloud', jqlFilter: 'project = A ORDER BY key' });
  const issue = (n: number, minutesAgo: number) => ({ id: `${n}`, key: `A-${n}`, fields: { summary: `Issue ${n}`, updated: at(minutesAgo) } });
  respond = () => ({ issues: [issue(1, 90)] });
  await IntakeIngestService.pullIntegration(integration);

  const pages = [
    { issues: Array.from({ length: 50 }, (_, i) => issue(i + 2, 80)), nextPageToken: 'p2' },
    { issues: Array.from({ length: 10 }, (_, i) => issue(i + 52, 10)) },
  ];
  respond = (url) => pages[url.searchParams.get('nextPageToken') === 'p2' ? 1 : 0];
  requests = [];
  await IntakeIngestService.pullIntegration(integration);
  assert.equal(await imported(integration.id), 61);
  assert.match(requests[0].url.searchParams.get('jql')!, /^\(project = A\) AND updated >= "-9[12]m" ORDER BY updated ASC$/);
});

test('Linear: the first import looks back 30 days, later ones follow the cursor', async () => {
  const integration = await source('LINEAR', {});
  const issue = (n: number, minutesAgo: number) => ({ id: `l${n}`, identifier: `T-${n}`, title: `Issue ${n}`, updatedAt: at(minutesAgo) });
  respond = () => ({ data: { issues: { nodes: [issue(1, 60)], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } });
  await IntakeIngestService.pullIntegration(integration);
  assert.equal(requests.length, 1);
  const since = new Date(JSON.parse(requests[0].init.body).variables.since).getTime();
  assert.ok(Math.abs(Date.now() - since - 30 * 86_400_000) < 60_000);

  respond = (_url, init) =>
    JSON.parse(init.body).variables.after === 'c2'
      ? { data: { issues: { nodes: [issue(2, 50)], pageInfo: { hasNextPage: false } } } }
      : { data: { issues: { nodes: [issue(3, 5)], pageInfo: { hasNextPage: true, endCursor: 'c2' } } } };
  await IntakeIngestService.pullIntegration(integration);
  assert.equal(await imported(integration.id), 3);
});

test('GitHub and ClickUp: a later sync reads every page', async () => {
  const github = await source('GITHUB', { connector: { repository: 'acme/app' } });
  const issue = (n: number, minutesAgo: number) => ({ id: n, number: n, title: `Issue ${n}`, updated_at: at(minutesAgo) });
  respond = () => [issue(1, 60)];
  await IntakeIngestService.pullIntegration(github);
  respond = (url) =>
    url.searchParams.get('page') === '1' ? Array.from({ length: 100 }, (_, i) => issue(i + 2, 30)) : [issue(200, 1)];
  await IntakeIngestService.pullIntegration(github);
  assert.equal(await imported(github.id), 102);

  const clickup = await source('CLICKUP', { connector: { listIds: ['7'] } });
  const task = (n: number, minutesAgo: number) => ({ id: `c${n}`, name: `Task ${n}`, date_updated: String(Date.parse(at(minutesAgo))) });
  respond = () => ({ tasks: [task(1, 60)], last_page: true });
  await IntakeIngestService.pullIntegration(clickup);
  respond = (url) =>
    url.searchParams.get('page') === '0'
      ? { tasks: Array.from({ length: 100 }, (_, i) => task(i + 2, 30)), last_page: false }
      : { tasks: [task(200, 1)], last_page: true };
  await IntakeIngestService.pullIntegration(clickup);
  assert.equal(await imported(clickup.id), 102);
});

test('file downloads may follow a redirect to the file server', async () => {
  const integration = await source('JIRA', { baseApiUrl: 'https://team.atlassian.net', jiraDeployment: 'cloud' });
  respond = () => 'file';
  const item = await prisma.intakeItem.create({
    data: { orgId: tenant.orgId, integrationId: integration.id, externalId: 'x', title: 'With file' },
  });
  const url = 'https://team.atlassian.net/rest/api/3/attachment/content/1';
  await IntakeAttachmentsService.cacheItemAttachments(integration, item.id, [{ name: 'a.txt', url }]);
  const download = requests.find((r) => r.url.toString() === url);
  assert.ok(download, 'the file was requested');
  assert.notEqual(download.init.redirect, 'manual');
  assert.ok(download.init.headers.Authorization);
});

test('a new encryption key takes over every stored secret, or nothing changes', async () => {
  const encryptWith = (key: string, text: string) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(key).digest(), iv);
    const data = Buffer.concat([cipher.update(text), cipher.final()]);
    return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${data.toString('base64')}`;
  };
  // Other test files share this database, so only look at our own rows
  const integration = await source('JIRA', {});
  await prisma.integration.update({
    where: { id: integration.id },
    data: { apiKey: encryptWith('old-key', 'api'), webhookSecret: 'plain-secret' },
  });
  await prisma.user.update({ where: { id: tenant.owner.id }, data: { mfaSecretEncrypted: encryptWith('old-key', 'mfa') } });

  const refused = await rotateStoredSecrets(['wrong-key']);
  assert.ok(refused.unreadable.includes(`Integration.apiKey ${integration.id}`));
  assert.equal((await prisma.integration.findUniqueOrThrow({ where: { id: integration.id } })).webhookSecret, 'plain-secret');

  await rotateStoredSecrets(['old-key'], true);
  const row = await prisma.integration.findUniqueOrThrow({ where: { id: integration.id } });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: tenant.owner.id } });
  assert.equal(decryptSensitiveValue(row.apiKey!), 'api');
  assert.equal(decryptSensitiveValue(row.webhookSecret!), 'plain-secret');
  assert.equal(decryptSensitiveValue(user.mfaSecretEncrypted!), 'mfa');
});
