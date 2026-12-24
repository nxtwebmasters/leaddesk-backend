import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, api, createTenant, createUser, prisma, startApi, stopApi, TestTenant, TestUser } from './test-harness';
import { AuditService } from '../../modules/compliance/audit.service';
import { RetentionService } from '../../modules/compliance/retention.service';
import { CleanupService } from '../../modules/scheduler/cleanup.service';
import { getStorageProvider } from '../../modules/attachments/storage';

let tenant: TestTenant;
let member: TestUser;

before(async () => {
  await startApi();
  tenant = await createTenant('compliance');
  member = await createUser('compliance-member');
  await addMember(tenant.orgId, member, 'MEMBER');
});
after(stopApi);

const as = (user: TestUser, body?: unknown, orgId = tenant.orgId) => ({ user, orgId, body });
const DAY = 24 * 60 * 60 * 1000;

async function upload(user: TestUser, name: string, type: string, content: string | Buffer, links: Record<string, string>) {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  for (const [key, value] of Object.entries(links)) form.append(key, value);
  const encoded = new Response(form);
  return api('POST', '/api/v1/attachments/upload', {
    user,
    orgId: tenant.orgId,
    rawBody: Buffer.from(await encoded.arrayBuffer()),
    headers: { 'Content-Type': encoded.headers.get('content-type')! },
  });
}

test('audit retention keeps the chain verifiable, and removed entries outside of it are still detected', async () => {
  const org = await createTenant('audit-chain');
  for (let i = 0; i < 5; i++) await AuditService.log({ orgId: org.orgId, action: 'TEST', entityType: 'Test', payload: { i } });
  // Shift the first three entries into the past and rebuild their hashes the way the service computes them
  const rows = await prisma.auditLog.findMany({ where: { orgId: org.orgId }, orderBy: { createdAt: 'asc' } });
  let prevHash = rows[0].prevHash;
  for (const [i, row] of rows.entries()) {
    const createdAt = i < 3 ? new Date(Date.now() - 100 * DAY + i) : row.createdAt;
    const hash = AuditService.computeBlockHash(prevHash, org.orgId, row.action, row.entityType, row.entityId, createdAt, row.payload);
    await prisma.auditLog.update({ where: { id: row.id }, data: { createdAt, prevHash, hash } });
    prevHash = hash;
  }
  await prisma.retentionPolicy.create({ data: { orgId: org.orgId, entityType: 'AUDIT_LOGS', retentionDays: 30, action: 'DELETE' } });
  await RetentionService.runPurge(org.orgId, org.owner.id);

  let result = await AuditService.verifyIntegrity(org.orgId);
  assert.deepEqual([result.isValid, result.checkedRecords, result.purgedRecords], [true, 3, 3]);

  // Everything removed: the next entry continues from the checkpoint
  await AuditService.purgeBefore(org.orgId, new Date(Date.now() + DAY));
  await AuditService.log({ orgId: org.orgId, action: 'TEST', entityType: 'Test' });
  await AuditService.log({ orgId: org.orgId, action: 'TEST', entityType: 'Test' });
  result = await AuditService.verifyIntegrity(org.orgId);
  assert.deepEqual([result.isValid, result.checkedRecords], [true, 2]);

  const oldest = await prisma.auditLog.findFirstOrThrow({ where: { orgId: org.orgId }, orderBy: { createdAt: 'asc' } });
  await prisma.auditLog.delete({ where: { id: oldest.id } });
  assert.equal((await AuditService.verifyIntegrity(org.orgId)).isValid, false);
});

test('files open only through a signed link, and active content is never shown inline', async () => {
  const note = await prisma.note.create({ data: { title: 'n', content: 'c', userId: member.id, orgId: tenant.orgId } });
  const html = await upload(member, 'отчёт "1".html', 'text/html', '<script>alert(1)</script>', { noteId: note.id });
  assert.equal(html.status, 201);
  assert.equal(html.body.data.fileName, 'отчёт "1".html');
  const { viewUrl, id } = html.body.data;

  assert.equal((await api('GET', `/api/v1/attachments/${id}/view?token=${member.token}`)).status, 401);
  assert.equal((await api('GET', viewUrl.slice(0, -1) + (viewUrl.endsWith('A') ? 'B' : 'A'))).status, 401);
  const view = await api('GET', viewUrl);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get('content-type'), 'application/octet-stream');
  assert.match(view.headers.get('content-disposition')!, /^attachment; .*filename\*=UTF-8''%D0%BE/);
  assert.equal(view.headers.get('x-content-type-options'), 'nosniff');

  const png = await upload(member, 'a.png', 'image/png', 'png', { noteId: note.id });
  assert.match((await api('GET', png.body.data.viewUrl)).headers.get('content-disposition')!, /^inline/);
  assert.match((await api('GET', png.body.data.downloadUrl)).headers.get('content-disposition')!, /^attachment/);

  // A link belongs to one file
  const link = png.body.data.viewUrl.split('?')[1];
  assert.equal((await api('GET', `/api/v1/attachments/${id}/view?${link}`)).status, 401);

  await prisma.orgMembership.updateMany({ where: { userId: member.id, orgId: tenant.orgId }, data: { isActive: false } });
  assert.equal((await api('GET', png.body.data.viewUrl)).status, 404);
  await prisma.orgMembership.updateMany({ where: { userId: member.id, orgId: tenant.orgId }, data: { isActive: true } });

  assert.equal((await upload(member, 'run.exe', 'application/octet-stream', 'x', { noteId: note.id })).status, 400);
  assert.equal((await upload(member, 'big.bin', 'application/octet-stream', Buffer.alloc(26 * 1024 * 1024), { noteId: note.id })).status, 413);

  const { storageKey } = await prisma.attachment.findUniqueOrThrow({ where: { id } });
  assert.equal(await getStorageProvider().exists(storageKey), true);
  assert.equal((await api('DELETE', `/api/v1/notes/${note.id}`, as(member))).status, 200);
  assert.equal(await getStorageProvider().exists(storageKey), false);
});

test('erasure removes a person everywhere in the organization and leaves similar addresses alone', async () => {
  const target = await createUser('erase_me');
  const lookalike = target.email.replace('_', 'x');
  await addMember(tenant.orgId, target, 'MEMBER');
  const { orgId } = tenant;
  const upper = target.email.toUpperCase();
  const task = await prisma.task.create({
    data: { title: 'Shared', userId: tenant.owner.id, orgId, type: 'DELEGATED', assigneeName: 'Erased', assigneeEmail: upper, assigneeUserId: target.id },
  });
  const other = await prisma.task.create({ data: { title: 'Other', userId: tenant.owner.id, orgId, assigneeEmail: lookalike } });
  await prisma.contact.createMany({
    data: [
      { name: 'Erased', email: upper, userId: tenant.owner.id, orgId },
      { name: 'Lookalike', email: lookalike, userId: tenant.owner.id, orgId },
    ],
  });
  const meeting = await prisma.meeting.create({
    data: { title: 'Sync', startedAt: new Date(), userId: tenant.owner.id, orgId, participants: [target.email, 'someone@else.test'] },
  });
  const note = await prisma.note.create({ data: { title: 'Private', content: 'secret', userId: target.id, orgId } });
  const file = await upload(target, 'cv.pdf', 'application/pdf', 'pdf', { noteId: note.id });
  await prisma.calendarEvent.create({ data: { title: 'Dentist', startAt: new Date(), userId: target.id, orgId } });
  await prisma.oneOnOneAgenda.create({ data: { orgId, leadId: tenant.owner.id, memberId: target.id, talkingPoints: [] } });
  await prisma.semanticMemory.create({ data: { orgId, entityType: 'NOTE', entityId: note.id, title: 't', content: 'secret', ownerUserId: target.id, visibility: 'PERSONAL' } });
  await prisma.notificationPreference.create({ data: { userId: target.id, emailAddress: target.email } });
  const { storageKey } = await prisma.attachment.findUniqueOrThrow({ where: { id: file.body.data.id } });
  assert.equal((await api('POST', '/api/v1/compliance/exports', as(tenant.owner, { type: 'GDPR_TAKEOUT', targetUserId: target.id }))).status, 201);

  const forget = (id: string, email: string, user = tenant.owner) =>
    api('POST', '/api/v1/compliance/gdpr/forget', as(user, { targetUserId: id, confirmEmail: email }));

  const hold = await prisma.retentionPolicy.create({ data: { orgId, entityType: 'TASKS', legalHold: true } });
  assert.equal((await forget(target.id, target.email)).status, 400);
  await prisma.retentionPolicy.delete({ where: { id: hold.id } });
  assert.equal((await forget(tenant.owner.id, tenant.owner.email)).status, 400);
  const admin = await createUser('compliance-admin');
  await addMember(orgId, admin, 'ORG_ADMIN');
  assert.equal((await forget(tenant.owner.id, tenant.owner.email, admin)).status, 403);

  const done = await forget(target.id, target.email);
  assert.equal(done.status, 200, done.text);

  const saved = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
  assert.deepEqual([saved.title, saved.assigneeEmail, saved.assigneeUserId], ['Shared', null, null]);
  assert.equal((await prisma.task.findUniqueOrThrow({ where: { id: other.id } })).assigneeEmail, lookalike);
  assert.deepEqual((await prisma.contact.findMany({ where: { orgId } })).map((c) => c.name), ['Lookalike']);
  const participants = (await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).participants as string[];
  assert.match(participants[0], /^Redacted User/);
  assert.equal(participants[1], 'someone@else.test');
  const owned = { userId: target.id };
  assert.equal(await prisma.calendarEvent.count({ where: owned }), 0);
  assert.equal(await prisma.attachment.count({ where: owned }), 0);
  assert.equal(await prisma.notificationPreference.count({ where: owned }), 0);
  assert.equal(await prisma.oneOnOneAgenda.count({ where: { memberId: target.id } }), 0);
  assert.equal(await prisma.semanticMemory.count({ where: { ownerUserId: target.id } }), 0);
  assert.equal(await prisma.complianceExport.count({ where: { orgId } }), 0);
  assert.equal(await getStorageProvider().exists(storageKey), false);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).isActive, false);
});

test('legal discovery contains the organization records and can be downloaded', async () => {
  const org = await createTenant('discovery');
  const base = { userId: org.owner.id, orgId: org.orgId };
  await prisma.task.create({ data: { ...base, title: 'Removed task', deletedAt: new Date() } });
  await prisma.meeting.create({ data: { ...base, title: 'Board', startedAt: new Date() } });
  await prisma.attachment.create({ data: { ...base, fileName: 'x', mimeType: 'text/plain', sizeBytes: 5n, storageKey: `k-${org.orgId}` } });

  const created = await api('POST', '/api/v1/compliance/exports', as(org.owner, { type: 'LEGAL_DISCOVERY' }, org.orgId));
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.data.exportPayload, undefined);
  assert.equal(created.body.data.storageKey, undefined);
  const file = await api('GET', `/api/v1/compliance/exports/${created.body.data.id}/download`, as(org.owner, undefined, org.orgId));
  assert.equal(file.body.tasks[0].title, 'Removed task');
  assert.equal(file.body.meetings[0].title, 'Board');
  assert.equal(file.body.attachments[0].sizeBytes, 5);
  assert.equal(file.body.members.length, 1);
  assert.deepEqual(file.body.meta.limitsReached, []);
});

test('cleanup removes expired rows, finished jobs, export files and old deleted tasks, except under a legal hold', async () => {
  const [org, held] = [await createTenant('cleanup'), await createTenant('cleanup-hold')];
  await prisma.retentionPolicy.create({ data: { orgId: held.orgId, entityType: 'TASKS', legalHold: true } });
  const old = new Date(Date.now() - 90 * DAY);
  const deleted = (t: TestTenant, deletedAt: Date) =>
    prisma.task.create({ data: { title: 'x', userId: t.owner.id, orgId: t.orgId, deletedAt } });
  const [purged, kept, recent] = [await deleted(org, old), await deleted(held, old), await deleted(org, new Date())];
  const job = await prisma.backgroundJob.create({ data: { type: 'X', payload: {}, status: 'COMPLETED', completedAt: old } });
  const pending = await prisma.backgroundJob.create({ data: { type: 'X', payload: {}, status: 'PENDING', runAt: new Date(Date.now() + DAY), createdAt: old } });
  const token = await prisma.refreshToken.create({ data: { userId: org.owner.id, tokenHash: `t-${org.orgId}`, expiresAt: old } });
  const created = await api('POST', '/api/v1/compliance/exports', as(org.owner, { type: 'AUDIT_REPORT' }, org.orgId));
  const exportId = created.body.data.id;
  const { storageKey } = await prisma.complianceExport.update({ where: { id: exportId }, data: { expiresAt: old } });

  await CleanupService.run();

  assert.equal(await prisma.task.findUnique({ where: { id: purged.id } }), null);
  assert.ok(await prisma.task.findUnique({ where: { id: kept.id } }));
  assert.ok(await prisma.task.findUnique({ where: { id: recent.id } }));
  assert.equal(await prisma.backgroundJob.findUnique({ where: { id: job.id } }), null);
  assert.ok(await prisma.backgroundJob.findUnique({ where: { id: pending.id } }));
  assert.equal(await prisma.refreshToken.findUnique({ where: { id: token.id } }), null);
  assert.equal(await getStorageProvider().exists(storageKey!), false);
  assert.equal((await prisma.complianceExport.findUniqueOrThrow({ where: { id: exportId } })).status, 'EXPIRED');
});
