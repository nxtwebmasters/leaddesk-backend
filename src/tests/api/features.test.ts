import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { addMember, api, createTenant, createUser, prisma, startApi, stopApi, TestTenant, TestUser } from './test-harness';
import { encryptSensitiveValue } from '../../common/crypto';
import { parseDeployment } from '../../modules/engops/deployment-events';
import { keyResultProgress } from '../../modules/engops/okr.service';
import { dayBoundsForDateKey } from '../../common/timezone';
import { LeadBriefingService } from '../../modules/lead-automation/lead-briefing.service';
import { WorkflowAutomationService } from '../../modules/lead-automation/workflow-automation.service';

let tenant: TestTenant;
let member: TestUser;

before(async () => {
  await startApi();
  tenant = await createTenant('features');
  member = await createUser('feature-member');
  await addMember(tenant.orgId, member, 'MEMBER');
});
after(stopApi);

const as = (user: TestUser, body?: unknown) => ({ user, orgId: tenant.orgId, body });
const github = (extra: object) => ({ repository: { name: 'api', full_name: 'acme/api' }, ...extra });

test('only finished deployments count as deployments', () => {
  const run = { id: 1, status: 'completed', conclusion: 'success', head_sha: 'abc' };
  assert.equal(parseDeployment('GITHUB', github({ workflow_run: { ...run, name: 'CI tests' } })), null);
  assert.equal(parseDeployment('GITHUB', github({ workflow_run: { ...run, name: 'Deploy', status: 'in_progress', conclusion: null } })), null);
  assert.equal(parseDeployment('GITHUB', github({ workflow_run: { ...run, name: 'Deploy' } }))?.environment, 'PRODUCTION');
  assert.equal(parseDeployment('GITHUB', github({ workflow_run: { ...run, name: 'Deploy staging' } }))?.environment, 'STAGING');
  const deployment = { id: 7, sha: 'abc', environment: 'production' };
  assert.equal(parseDeployment('GITHUB', github({ deployment })), null);
  assert.equal(parseDeployment('GITHUB', github({ deployment, deployment_status: { state: 'pending' } })), null);
  assert.equal(parseDeployment('GITHUB', github({ deployment, deployment_status: { state: 'failure' } }))?.status, 'FAILED');
  assert.equal(parseDeployment('GITLAB', { object_kind: 'pipeline', object_attributes: { id: 1, status: 'success', duration: 600 } }), null);
  assert.equal(parseDeployment('GITLAB', { object_kind: 'deployment', status: 'success', environment: 'pre-prod' })?.environment, 'STAGING');
});

test('a signed GitHub deployment is stored once with the lead time of its own pull request', async () => {
  const integration = await prisma.integration.create({
    data: { orgId: tenant.orgId, provider: 'GITHUB', name: 'GitHub', webhookSecret: encryptSensitiveValue('hook-secret') },
  });
  const pr = (prNumber: number, hours: number) =>
    prisma.pullRequestWatch.create({
      data: {
        orgId: tenant.orgId,
        integrationId: integration.id,
        repository: 'acme/api',
        prNumber,
        title: `PR ${prNumber}`,
        prUrl: 'https://github.com/acme/api',
        authorUsername: 'dev',
        openedAt: new Date(Date.now() - hours * 3_600_000),
      },
    });
  const own = await pr(5, 2);
  await pr(6, 500);

  const body = github({
    workflow_run: {
      id: 99, name: 'Deploy', status: 'completed', conclusion: 'success', head_sha: 'abc',
      head_commit: { message: 'Fix login (#5)' },
    },
  });
  const signature = `sha256=${crypto.createHmac('sha256', 'hook-secret').update(JSON.stringify(body)).digest('hex')}`;
  const send = (value: string) =>
    api('POST', `/api/v1/engops/webhooks/deployment/${integration.id}`, { body, headers: { 'x-hub-signature-256': value } });
  assert.equal((await send('sha256=00')).status, 401);
  assert.equal((await send(signature)).status, 200);
  assert.equal((await send(signature)).status, 200);

  const stored = await prisma.deployment.findMany({ where: { orgId: tenant.orgId } });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].pullRequestWatchId, own.id);
  assert.equal(stored[0].leadTimeMinutes, 120);
});

test('empty pulse data is reported as missing, and members can submit a pulse', async () => {
  const empty = await api('GET', '/api/v1/engops/devex/radar', as(tenant.owner));
  assert.equal(empty.body.data.averageScore, null);
  assert.equal(empty.body.data.burnoutRisk, 'NO_DATA');
  assert.equal((await api('POST', '/api/v1/engops/devex/pulse', as(member, { score: 4 }))).status, 201);
  assert.equal((await api('GET', '/api/v1/engops/devex/radar', as(member))).status, 403);
  const radar = await api('GET', '/api/v1/engops/devex/radar', as(tenant.owner));
  assert.equal(radar.body.data.averageScore, 4);
  assert.equal(radar.body.data.averageFocusTimeHours, null);
});

test('key results can aim below their starting value', () => {
  assert.equal(keyResultProgress(8, 1, 8), 0);
  assert.equal(keyResultProgress(8, 1, 4.5), 50);
  assert.equal(keyResultProgress(8, 1, 0.5), 100);
  assert.equal(keyResultProgress(0, 100, 40), 40);
});

test('a briefing is one notification and uses the day in the user time zone', async () => {
  const day = dayBoundsForDateKey('Asia/Karachi', '2026-12-23');
  assert.equal(day.start.toISOString(), '2026-12-22T19:00:00.000Z');
  await LeadBriefingService.deliverMorningBrief(tenant.owner.id, tenant.orgId, '2026-12-23');
  assert.equal(await prisma.appNotification.count({ where: { userId: tenant.owner.id, type: 'DAILY_KICKOFF' } }), 1);

  const task = await prisma.task.create({ data: { title: 'Close me', userId: tenant.owner.id, orgId: tenant.orgId } });
  const act = (action: string, targetId: string) =>
    LeadBriefingService.handleInteractiveAction({ userId: tenant.owner.id, orgId: tenant.orgId, action, targetId });
  assert.equal((await act('MARK_TASK_DONE', 'task')).ok, false);
  assert.equal((await act('MARK_TASK_DONE', task.id)).ok, true);
  assert.ok((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).completedAt);
});

test('an automation draft runs once, can be dismissed, and reminds the assignee', async () => {
  const created = await api('POST', '/api/v1/automation/rules', as(tenant.owner, {
    name: 'Late work', triggerType: 'DELEGATED_OVERDUE', actionType: 'SEND_NUDGE',
  }));
  assert.equal(created.status, 200, created.text);
  assert.equal((await api('POST', '/api/v1/automation/rules', as(tenant.owner, { name: 'x', triggerType: 'NOPE' }))).status, 400);
  const late = { userId: tenant.owner.id, orgId: tenant.orgId, type: 'DELEGATED' as const, dueAt: new Date(Date.now() - 3 * 86_400_000) };
  await prisma.task.create({ data: { ...late, title: 'Late 1', assigneeUserId: member.id } });
  await prisma.task.create({ data: { ...late, title: 'Late 2', assigneeUserId: member.id } });
  await WorkflowAutomationService.sweep();
  await WorkflowAutomationService.sweep();

  const drafts = (await api('GET', '/api/v1/automation/drafts', as(tenant.owner))).body.data.drafts;
  assert.equal(drafts.length, 2);
  const approve = () => api('POST', `/api/v1/automation/drafts/${drafts[0].id}/approve`, as(tenant.owner));
  const statuses = (await Promise.all([approve(), approve()])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 400]);
  assert.equal(await prisma.appNotification.count({ where: { userId: member.id, type: 'TASK_ASSIGNED' } }), 1);
  assert.equal((await api('POST', `/api/v1/automation/drafts/${drafts[1].id}/dismiss`, as(tenant.owner))).status, 200);
  await WorkflowAutomationService.sweep();
  assert.equal((await api('GET', '/api/v1/automation/drafts', as(tenant.owner))).body.data.drafts.length, 0);
  assert.equal((await api('DELETE', `/api/v1/automation/rules/${created.body.data.id}`, as(tenant.owner))).status, 200);
});
