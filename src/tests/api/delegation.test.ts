import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, api, createTenant, createUser, prisma, startApi, stopApi, TestTenant, TestUser } from './test-harness';

let tenant: TestTenant;
let member: TestUser;
let bystander: TestUser;

before(async () => {
  await startApi();
  tenant = await createTenant('delegation');
  member = await createUser('assignee');
  bystander = await createUser('bystander');
  await addMember(tenant.orgId, member, 'MEMBER');
  await addMember(tenant.orgId, bystander, 'MEMBER');
});
after(stopApi);

const as = (user: TestUser, body?: unknown) => ({ user, orgId: tenant.orgId, body });

async function delegate(email: string | null) {
  const res = await api(
    'POST',
    '/api/v1/tasks',
    as(tenant.owner, { title: 'Delegated work', type: 'DELEGATED', assigneeName: 'Someone', assigneeEmail: email })
  );
  assert.equal(res.status, 201, res.text);
  return res.body.data.task;
}

test('an assignee can view a task and update its status and subtasks, but not edit or delete it', async () => {
  const task = await delegate(member.email.toUpperCase());
  const path = `/api/v1/tasks/${task.id}`;

  const list = await api('GET', '/api/v1/tasks?view=assigned', as(member));
  assert.deepEqual(list.body.data.tasks.map((t: any) => t.id), [task.id]);
  assert.equal(list.body.data.tasks[0].user.displayName, 'delegation-owner');
  assert.equal((await api('GET', '/api/v1/tasks', as(member))).body.data.total, 0);

  assert.equal((await api('GET', path, as(member))).status, 200);
  assert.equal((await api('PATCH', `${path}/status`, as(member, { status: 'IN_PROGRESS' }))).status, 200);
  const subtask = await api('POST', `${path}/subtasks`, as(member, { title: 'Step 1' }));
  assert.equal(subtask.status, 201);
  assert.equal(
    (await api('PATCH', `${path}/subtasks/${subtask.body.data.subtask.id}`, as(member, { isCompleted: true }))).status,
    200
  );

  assert.equal((await api('PATCH', path, as(member, { title: 'Changed' }))).status, 404);
  assert.equal((await api('PATCH', `${path}/status`, as(member, { status: 'ARCHIVED' }))).status, 404);
  assert.equal((await api('DELETE', path, as(member))).status, 404);
  assert.equal((await api('GET', path, as(bystander))).status, 404);

  const reassigned = await api('PATCH', path, as(tenant.owner, { assigneeEmail: bystander.email }));
  assert.equal(reassigned.status, 200);
  assert.equal((await api('GET', path, as(member))).status, 404);
  assert.equal((await api('GET', path, as(bystander))).status, 200);
});

test('an address outside the organization gives no access, and an empty address is accepted', async () => {
  const outsider = await createUser('outsider');
  assert.equal((await delegate(outsider.email)).assigneeUserId, null);
  assert.equal((await delegate('')).assigneeEmail, null);
});

test('a deleted task disappears everywhere and can be restored by its owner', async () => {
  const task = await delegate(member.email);
  const path = `/api/v1/tasks/${task.id}`;
  assert.equal((await api('DELETE', path, as(tenant.owner))).status, 200);
  assert.equal((await api('GET', path, as(tenant.owner))).status, 404);
  assert.equal((await api('GET', path, as(member))).status, 404);
  assert.equal(await prisma.task.count({ where: { id: task.id } }), 0);
  assert.equal((await api('POST', `${path}/restore`, as(member))).status, 404);
  assert.equal((await api('POST', `${path}/restore`, as(tenant.owner))).status, 200);
  assert.equal((await api('GET', path, as(tenant.owner))).status, 200);
});

test('decisions and follow-ups captured without a meeting are visible in their organization only', async () => {
  const other = await createTenant('delegation-other');
  await addMember(other.orgId, tenant.owner, 'MEMBER');
  const batch = await api(
    'POST',
    '/api/v1/inbox/batch-create',
    as(tenant.owner, {
      tasks: [],
      notes: [{ title: 'Tagged', content: 'x', tags: ['Shared'] }],
      followUps: [{ contactName: 'Ahmed', subject: 'Contract', nextFollowUpAt: new Date().toISOString() }],
      decisions: [{ title: 'Standalone decision' }],
    })
  );
  assert.equal(batch.status, 201, batch.text);
  const titles = (res: any) => res.body.data.items.map((d: any) => d.title);
  assert.deepEqual(titles(await api('GET', '/api/v1/decisions', as(tenant.owner))), ['Standalone decision']);
  assert.deepEqual(titles(await api('GET', '/api/v1/decisions', { user: tenant.owner, orgId: other.orgId })), []);

  const note = await api('POST', '/api/v1/notes', {
    user: other.owner,
    orgId: other.orgId,
    body: { title: 'Other', content: 'y', tags: ['shared'] },
  });
  assert.equal(note.status, 201, note.text);
  const tags = await prisma.tag.findMany({ where: { name: 'shared', orgId: { in: [tenant.orgId, other.orgId] } } });
  assert.equal(tags.length, 2);
});
