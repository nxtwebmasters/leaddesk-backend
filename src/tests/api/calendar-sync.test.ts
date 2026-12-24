import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { api, createTenant, prisma, startApi, stopApi, TestTenant } from './test-harness';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import { CalendarOAuthService } from '../../modules/calendar/calendar-oauth.service';
import { JobQueueService } from '../../common/queue/job-queue.service';

/* eslint-disable @typescript-eslint/no-require-imports */
const ssrf = require('../../common/security/ssrf');
const realFetch = ssrf.safeFetch;

type Stored = Record<string, any>;

// In-memory stand-in for the Google and Microsoft APIs
let events: Map<string, Stored>;
let calls: Array<{ method: string; url: string }>;
let pageSize: number;
let rejectTokens: boolean;
let icsFeed = '';

const reply = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });

async function fakeProvider(url: string, init: any = {}): Promise<Response> {
  const method = init.method || 'GET';
  calls.push({ method, url });
  if (url.endsWith('.ics')) return new Response(icsFeed, { status: 200 });
  if (url.includes('/token')) {
    if (rejectTokens) return reply(400, { error: 'invalid_grant' });
    return reply(200, { access_token: 'new-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
  }
  if (url.includes('/revoke')) return reply(200);
  const google = url.startsWith('https://www.googleapis.com/');
  const path = new URL(url).pathname;
  const id = decodeURIComponent(path.split('/events/')[1] || '');
  if (method === 'GET') {
    const items = [...events.values()];
    const start = Number(new URL(url).searchParams.get(google ? 'pageToken' : '$skip') || 0);
    const page = items.slice(start, start + pageSize);
    const next = start + pageSize < items.length ? start + pageSize : null;
    return google
      ? reply(200, { items: page, ...(next ? { nextPageToken: String(next) } : {}) })
      : reply(200, {
          value: page,
          ...(next ? { '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/calendarView?$skip=${next}` } : {}),
        });
  }
  const body = init.body ? JSON.parse(init.body) : {};
  if (method === 'POST') {
    const newId = body.id || `ms-${events.size + 1}`;
    if (events.has(newId)) return reply(409);
    events.set(newId, { ...body, id: newId });
    return reply(201, events.get(newId));
  }
  if (!events.has(id)) return reply(404);
  if (method === 'DELETE') {
    events.delete(id);
    return reply(204);
  }
  events.set(id, { ...events.get(id), ...body });
  return reply(200, events.get(id));
}

let tenant: TestTenant;
let userId: string;
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000);

async function connect(provider: 'GOOGLE' | 'MICROSOFT', expired = false) {
  return prisma.calendarConnection.create({
    data: {
      userId,
      orgId: tenant.orgId,
      provider,
      accountEmail: 'owner@example.test',
      accessTokenEncrypted: encryptSensitiveValue('access'),
      refreshTokenEncrypted: encryptSensitiveValue('refresh'),
      tokenExpiresAt: expired ? inHours(-1) : inHours(1),
    },
  });
}

const addMeeting = (title: string, hours = 24) =>
  prisma.meeting.create({
    data: { title, userId, orgId: tenant.orgId, startedAt: inHours(hours), endedAt: inHours(hours + 1) },
  });

before(async () => {
  ssrf.safeFetch = fakeProvider;
  await startApi();
});
after(async () => {
  ssrf.safeFetch = realFetch;
  await stopApi();
});
beforeEach(async () => {
  events = new Map();
  calls = [];
  pageSize = 100;
  rejectTokens = false;
  tenant = await createTenant('calendar');
  userId = tenant.owner.id;
});

for (const provider of ['GOOGLE', 'MICROSOFT'] as const) {
  test(`B9: ${provider} meetings are sent once, updated in place and removed with the meeting`, async () => {
    await connect(provider);
    const meeting = await addMeeting('Planning');
    const sync = () => CalendarOAuthService.syncConnection(userId, tenant.orgId, provider);

    await sync();
    await sync();
    await sync();
    assert.equal(events.size, 1);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
    assert.equal(await prisma.calendarEvent.count({ where: { userId } }), 0, 'our own meeting is not imported back');

    await prisma.meeting.update({ where: { id: meeting.id }, data: { title: 'Planning (moved)' } });
    await sync();
    const [event] = [...events.values()];
    assert.equal(events.size, 1);
    assert.equal(event.summary || event.subject, 'Planning (moved)');

    // Deleted by the user in the provider: a later sync does not bring it back
    events.clear();
    await sync();
    assert.equal(events.size, 0);

    const second = await addMeeting('Retro');
    await sync();
    assert.equal(events.size, 1);
    await prisma.meeting.delete({ where: { id: second.id } });
    await sync();
    assert.equal(events.size, 0);
  });
}

test('B9: reconnecting the same account does not add the meetings again', async () => {
  await connect('GOOGLE');
  await addMeeting('Planning');
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'GOOGLE');
  const res = await api('DELETE', '/api/v1/calendar/connections/google', { user: tenant.owner, orgId: tenant.orgId });
  assert.equal(res.status, 200, res.text);
  await connect('GOOGLE');
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'GOOGLE');
  assert.equal(events.size, 1);
});

test('B9: all pages are read, and events deleted in the provider disappear', async () => {
  await connect('GOOGLE');
  pageSize = 2;
  for (let i = 0; i < 5; i++) {
    events.set(`g${i}`, {
      id: `g${i}`,
      summary: `Event ${i}`,
      start: { dateTime: inHours(i + 2).toISOString() },
      end: { dateTime: inHours(i + 3).toISOString() },
    });
  }
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'GOOGLE');
  assert.equal(await prisma.calendarEvent.count({ where: { userId } }), 5);
  events.delete('g3');
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'GOOGLE');
  assert.equal(await prisma.calendarEvent.count({ where: { userId } }), 4);
});

test('B9: Microsoft times without a suffix are read as UTC', async () => {
  await connect('MICROSOFT');
  const start = inHours(5);
  start.setMilliseconds(0);
  events.set('m1', {
    id: 'm1',
    subject: 'Call',
    start: { dateTime: start.toISOString().replace('.000Z', '.0000000') },
    end: { dateTime: inHours(6).toISOString().replace('Z', '') },
  });
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'MICROSOFT');
  const saved = await prisma.calendarEvent.findFirstOrThrow({ where: { userId } });
  assert.equal(saved.startAt.toISOString(), start.toISOString());
});

test('B9: rotated refresh tokens are saved, and rejected ones ask the user to reconnect', async () => {
  await prisma.organizationCalendarOAuthConfig.create({
    data: { orgId: tenant.orgId, microsoftClientId: 'client', microsoftClientSecretEncrypted: encryptSensitiveValue('secret') },
  });
  const conn = await connect('MICROSOFT', true);
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'MICROSOFT');
  const saved = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: conn.id } });
  assert.equal(decryptSensitiveValue(saved.refreshTokenEncrypted!), 'rotated-refresh');

  await prisma.calendarConnection.update({ where: { id: conn.id }, data: { tokenExpiresAt: inHours(-1) } });
  rejectTokens = true;
  await assert.rejects(CalendarOAuthService.syncConnection(userId, tenant.orgId, 'MICROSOFT'), /Connect the calendar again/);
  const failed = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: conn.id } });
  assert.equal(failed.needsReconnect, true);
  assert.ok(failed.lastSyncError);
});

test('B9: extra copies are listed first and deleted only on request', async () => {
  await connect('GOOGLE');
  await addMeeting('Planning');
  await CalendarOAuthService.syncConnection(userId, tenant.orgId, 'GOOGLE');
  const [original] = [...events.values()];
  events.set('copy', { ...original, id: 'copy' });
  events.set('own', { ...original, id: 'own', extendedProperties: undefined });
  const check = (apply: boolean) => CalendarOAuthService.removeDuplicateCopies(userId, tenant.orgId, 'GOOGLE', apply);
  assert.equal((await check(false))[0].extra, 1);
  assert.equal(events.size, 3);
  assert.equal((await check(true))[0].removed, 1);
  assert.deepEqual([...events.keys()].sort(), [original.id, 'own'].sort());

  await connect('MICROSOFT');
  events.clear();
  const times = { start: { dateTime: inHours(3).toISOString() }, end: { dateTime: inHours(4).toISOString() } };
  for (const id of ['a', 'b']) events.set(id, { id, subject: 'Call', bodyPreview: 'Synced from Nxt Work Suite', ...times });
  for (const id of ['c', 'd']) events.set(id, { id, subject: 'Call', bodyPreview: 'mine', ...times });
  await CalendarOAuthService.removeDuplicateCopies(userId, tenant.orgId, 'MICROSOFT', true);
  assert.deepEqual([...events.keys()], ['a', 'c', 'd']);
});

test('B9: a calendar sign-in only completes in the browser that started it', async () => {
  await prisma.organizationCalendarOAuthConfig.create({
    data: { orgId: tenant.orgId, googleClientId: 'client', googleClientSecretEncrypted: encryptSensitiveValue('secret') },
  });
  const url = await CalendarOAuthService.buildAuthUrl('GOOGLE', userId, tenant.orgId, 'nonce-1');
  const state = new URL(url).searchParams.get('state')!;
  await assert.rejects(CalendarOAuthService.handleCallback('GOOGLE', 'code', state), /another browser/);
  await assert.rejects(CalendarOAuthService.handleCallback('GOOGLE', 'code', `${state}x`, 'nonce-1'), /Invalid OAuth state/);
  const done = await CalendarOAuthService.handleCallback('GOOGLE', 'code', state, 'nonce-1');
  assert.equal(done.provider, 'GOOGLE');
});

test('an iCal import follows changes in its source, and the exported feed is valid', async () => {
  const { orgId, owner } = tenant;
  const stamp = (h: number) => inHours(h).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = (h: number) => stamp(h).slice(0, 8);
  const feed = (...lines: string[]) => ['BEGIN:VCALENDAR', ...lines, 'END:VCALENDAR'].join('\r\n');
  const vevent = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];
  const run = () =>
    api('POST', '/api/v1/calendar/import-ics', { user: owner, orgId, body: { icsUrl: 'https://calendar.test/team.ics' } });

  const daily = vevent('UID:daily', 'SUMMARY:Standup', `DTSTART:${stamp(24)}`, 'RRULE:FREQ=DAILY;COUNT=3');
  const holiday = vevent('UID:off', 'SUMMARY:Off\\, all day', `DTSTART;VALUE=DATE:${day(48)}`, `DTEND;VALUE=DATE:${day(72)}`);
  icsFeed = feed(...daily, ...holiday);
  let res = await run();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.body.data.imported, res.body.data.updated, res.body.data.removed], [4, 0, 0]);
  assert.equal(res.body.data.externalIcsUrl, 'https://calendar.test/team.ics');

  // An event the user added by hand stays when the source calendar changes
  await prisma.calendarEvent.create({ data: { title: 'Mine', userId, orgId, startAt: inHours(30), sourceSystem: 'LEADDESK' } });
  icsFeed = feed(...holiday);
  res = await run();
  assert.deepEqual([res.body.data.imported, res.body.data.updated, res.body.data.removed], [0, 1, 3]);
  assert.equal(await prisma.calendarEvent.count({ where: { userId, title: 'Mine' } }), 1);

  icsFeed = 'BEGIN:VCALENDAR\r\n';
  assert.equal((await run()).status, 400);
  assert.equal(await prisma.calendarEvent.count({ where: { userId } }), 2, 'a broken feed removes nothing');

  await prisma.task.create({ data: { title: 'Plan; review, ship', description: 'one\ntwo', userId, orgId, dueAt: inHours(24) } });
  const token = (await api('GET', '/api/v1/calendar/feed-token', { user: owner, orgId })).body.data.token;
  const exported = await api('GET', `/api/v1/calendar/feed.ics?token=${token}&orgId=${orgId}`);
  assert.equal(exported.status, 200);
  assert.ok(exported.text.includes('SUMMARY:[TASK] Plan\\; review\\, ship'));
  assert.ok(exported.text.includes('DESCRIPTION:one\\ntwo'));
  assert.ok(exported.text.includes(`DTSTART;VALUE=DATE:${day(48)}\r\nDTEND;VALUE=DATE:${day(72)}`));

  const rotated = await api('POST', '/api/v1/calendar/feed-token/rotate', { user: owner, orgId, body: {} });
  assert.notEqual(rotated.body.data.token, token);
  assert.equal((await api('GET', `/api/v1/calendar/feed.ics?token=${token}&orgId=${orgId}`)).status, 401);
});

test('a long job does not block short ones, and each job runs once', async () => {
  const runs: string[] = [];
  const type = `TEST_${Date.now()}`;
  let release: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  JobQueueService.registerHandler(type, async (payload) => {
    if (payload.long) await blocked;
    runs.push(payload.name);
  });
  await JobQueueService.enqueue({ type, payload: { name: 'long', long: true } });
  const first = JobQueueService.processDueJobs();
  await new Promise((r) => setTimeout(r, 300));
  const key = `${type}:short`;
  const [a, b] = await Promise.all([1, 2].map(() => JobQueueService.enqueue({ type, payload: { name: 'short' }, idempotencyKey: key })));
  assert.equal(a.id, b.id);
  await JobQueueService.processDueJobs();
  assert.deepEqual(runs, ['short']);
  release();
  assert.deepEqual(await first, { processed: 1, failed: 0 });
  assert.deepEqual(runs, ['short', 'long']);
});
