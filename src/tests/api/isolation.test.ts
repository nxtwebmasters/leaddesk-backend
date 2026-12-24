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
import { JiraLinearSyncService } from '../../modules/integrations/jira-linear-sync.service';
import { VectorMemoryService } from '../../modules/ai-decision/vector-memory.service';
import { SolutionKnowledgeService } from '../../modules/pr-review/solution-knowledge.service';

const jiraIssue = (key: string, summary: string, assignee?: string) => ({
  issue: {
    key,
    self: `https://site.atlassian.net/rest/api/3/issue/${key}`,
    fields: {
      summary,
      status: { name: 'In Progress' },
      priority: { name: 'High' },
      ...(assignee ? { assignee: { emailAddress: assignee, displayName: 'Assignee' } } : {}),
    },
  },
});

describe('data isolation', () => {
  let tenantA: TestTenant;
  let tenantB: TestTenant;
  let colleague: TestUser;
  let jiraA: string;
  let jiraB: string;

  before(async () => {
    await startApi();
    tenantA = await createTenant('iso-a');
    tenantB = await createTenant('iso-b');
    colleague = await createUser('colleague');
    await addMember(tenantA.orgId, colleague, 'ORG_ADMIN');
    const create = (orgId: string) =>
      prisma.integration.create({ data: { orgId, provider: 'JIRA', name: 'Jira', webhookSecret: 'secret' } });
    jiraA = (await create(tenantA.orgId)).id;
    jiraB = (await create(tenantB.orgId)).id;
  });
  after(stopApi);

  describe('B5: Jira and Linear sync', () => {
    it('keeps equal issue keys of two tenants apart', async () => {
      await JiraLinearSyncService.processJiraWebhook(jiraA, tenantA.orgId, jiraIssue('ENG-1', 'Tenant A issue'));
      await JiraLinearSyncService.processJiraWebhook(jiraB, tenantB.orgId, jiraIssue('ENG-1', 'Tenant B issue'));
      await JiraLinearSyncService.processJiraWebhook(jiraB, tenantB.orgId, jiraIssue('ENG-1', 'Tenant B edited'));

      const tasks = await prisma.task.findMany({ where: { integrationId: { in: [jiraA, jiraB] }, externalKey: 'ENG-1' } });
      assert.equal(tasks.length, 2);
      const inA = tasks.find((t) => t.orgId === tenantA.orgId);
      const inB = tasks.find((t) => t.orgId === tenantB.orgId);
      assert.equal(inA?.title, 'Tenant A issue');
      assert.equal(inA?.userId, tenantA.owner.id);
      assert.equal(inB?.title, 'Tenant B edited');
      assert.equal(inB?.userId, tenantB.owner.id);

      const listed = await api('GET', '/api/v1/tasks', { user: tenantA.owner, orgId: tenantA.orgId });
      assert.ok(listed.text.includes('Tenant A issue'), 'synced task is visible to its owner');
      assert.ok(!listed.text.includes('Tenant B'));
    });

    it('assigns only active members of the organization', async () => {
      const outsider = await createUser('jira-outsider');
      await JiraLinearSyncService.processJiraWebhook(jiraA, tenantA.orgId, jiraIssue('ENG-2', 'Outside', outsider.email));
      await JiraLinearSyncService.processJiraWebhook(jiraA, tenantA.orgId, jiraIssue('ENG-3', 'Inside', colleague.email));
      const owner = async (externalKey: string) =>
        (await prisma.task.findFirstOrThrow({ where: { integrationId: jiraA, externalKey } })).userId;
      assert.equal(await owner('ENG-2'), tenantA.owner.id);
      assert.equal(await owner('ENG-3'), colleague.id);
    });

    it('creates one task when deliveries arrive together', async () => {
      const payload = jiraIssue('ENG-4', 'Concurrent');
      const results = await Promise.all(
        Array.from({ length: 5 }, () => JiraLinearSyncService.processJiraWebhook(jiraA, tenantA.orgId, payload))
      );
      assert.ok(results.every((r) => r.handled));
      assert.equal(await prisma.task.count({ where: { integrationId: jiraA, externalKey: 'ENG-4' } }), 1);
    });

    it('never sends an unlinked task to another integration', async () => {
      const task = await prisma.task.create({
        data: {
          title: 'legacy',
          userId: tenantA.owner.id,
          orgId: tenantA.orgId,
          sourceSystem: 'JIRA',
          externalKey: 'ENG-900',
        },
      });
      const result = await JiraLinearSyncService.syncTaskToExternal(task.id);
      assert.equal(result.synced, false);
    });
  });

  describe('B6: search and AI memory', () => {
    const word = `zebra${crypto.randomBytes(4).toString('hex')}`;
    let meetingId: string;
    let noteId: string;
    let sharedId: string;

    const search = async (user: TestUser) =>
      (await api('GET', `/api/v1/search?q=${word}&limit=50`, { user, orgId: tenantA.orgId })).body.data;
    const memory = async (user: TestUser) => {
      const res = await api('POST', '/api/v1/ai/vector/search', {
        user,
        orgId: tenantA.orgId,
        body: { query: word, minSimilarity: 0, limit: 20 },
      });
      assert.equal(res.status, 200, res.text);
      return res.body.data.results.map((r: any) => r.entityId);
    };

    before(async () => {
      const ctx = { user: tenantA.owner, orgId: tenantA.orgId };
      const meeting = await prisma.meeting.create({
        data: {
          title: `${word} performance review`,
          notesMarkdown: `${word} confidential`,
          startedAt: new Date(),
          userId: tenantA.owner.id,
          orgId: tenantA.orgId,
        },
      });
      meetingId = meeting.id;
      const note = await api('POST', '/api/v1/notes', {
        ...ctx,
        body: { title: `${word} pinned`, content: `${word} salary`, isPinned: true },
      });
      assert.equal(note.status, 201, note.text);
      noteId = (await prisma.note.findFirstOrThrow({ where: { title: `${word} pinned` } })).id;
      const synced = await api('POST', '/api/v1/ai/vector/sync', ctx);
      assert.equal(synced.status, 200, synced.text);
      const shared = await VectorMemoryService.indexDocument(tenantA.orgId, {
        entityType: 'RFC',
        title: `${word} shared RFC`,
        content: `${word} public to the organization`,
      });
      sharedId = shared.id;
    });

    it('shows meetings and notes only to their owner', async () => {
      const own = await search(tenantA.owner);
      assert.equal(own.grouped.semanticDocs.length, 3);
      const others = await search(colleague);
      assert.deepEqual(others.grouped.semanticDocs.map((d: any) => d.id), [sharedId]);
      assert.equal(others.total, 1);

      const ownMemory = await memory(tenantA.owner);
      assert.ok(ownMemory.includes(meetingId) && ownMemory.includes(noteId));
      const othersMemory = await memory(colleague);
      assert.ok(!othersMemory.includes(meetingId) && !othersMemory.includes(noteId));
    });

    it('keeps private records out of RAG answers and the PR review knowledge base', async () => {
      const answer = await api('POST', '/api/v1/ai/rag/ask', {
        user: colleague,
        orgId: tenantA.orgId,
        body: { question: `What was said about ${word}?` },
      });
      assert.equal(answer.status, 200, answer.text);
      assert.ok(!answer.text.includes('salary') && !answer.text.includes('confidential'));
      const docs = await SolutionKnowledgeService.listDocs(tenantA.orgId);
      assert.ok(!JSON.stringify(docs).includes('salary'));
    });

    it('does not let another member replace private memory', async () => {
      const res = await api('POST', '/api/v1/ai/vector/index', {
        user: colleague,
        orgId: tenantA.orgId,
        body: { entityType: 'NOTE', entityId: noteId, title: 'replaced', content: 'replaced' },
      });
      assert.equal(res.status, 403, res.text);
    });

    it('removes memory with its source and ignores older queued jobs', async () => {
      const ctx = { user: tenantA.owner, orgId: tenantA.orgId };
      assert.equal((await api('DELETE', `/api/v1/meetings/${meetingId}`, ctx)).status, 200);
      assert.equal((await api('DELETE', `/api/v1/notes/${noteId}`, ctx)).status, 200);
      await VectorMemoryService.indexQueued({
        orgId: tenantA.orgId,
        entityType: 'MEETING',
        entityId: meetingId,
        title: 'stale',
        content: 'stale',
        visibility: 'TEAM',
      });
      assert.equal(await prisma.semanticMemory.count({ where: { entityId: { in: [meetingId, noteId] } } }), 0);
    });
  });
});
