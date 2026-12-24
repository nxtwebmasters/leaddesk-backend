import { prisma } from '../../common/prisma';
import { orgFilter } from '../../common/utils/org-scope';
import { visibleMemorySql, visibleMemoryWhere } from '../ai-decision/memory-visibility';
import {
  SearchResultItem,
  SearchResponse,
  SearchGroupedResults,
} from './search.types';

export class SearchService {
  private static extractSnippet(text: string | null | undefined, query: string, maxLength = 100): string | undefined {
    if (!text) return undefined;
    const cleanText = text.replace(/\s+/g, ' ').trim();
    const lowerText = cleanText.toLowerCase();
    const lowerQuery = query.toLowerCase();
    const index = lowerText.indexOf(lowerQuery);

    if (index === -1) {
      return cleanText.length > maxLength ? cleanText.substring(0, maxLength) + '...' : cleanText;
    }

    const start = Math.max(0, index - 30);
    const end = Math.min(cleanText.length, index + query.length + 50);
    let snippet = cleanText.substring(start, end);

    if (start > 0) snippet = '...' + snippet;
    if (end < cleanText.length) snippet = snippet + '...';

    return snippet;
  }

  // ai_generated_code: Rank org-scoped rows with PostgreSQL tsvector/ts_rank, falling back to ILIKE if FTS is unavailable
  private static async ftsIds(
    table: string,
    documentSql: string,
    userId: string | null,
    orgId: string | undefined,
    query: string,
    limit: number,
    memoryViewerId?: string
  ): Promise<Array<{ id: string; rank: number }>> {
    const tsQuery = query.replace(/[^\w\s-]/g, ' ').trim();
    if (!tsQuery) return [];
    try {
      // ai_generated_code: organization tables have no "userId" column, so scope each table by the columns it has
      const scope = memoryViewerId
        ? `$2::uuid IS NOT NULL AND ${visibleMemorySql('$2')}`
        : userId
          ? `"userId" = $2::uuid`
          : `$2::uuid IS NULL`;
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string; rank: number }>>(
        `SELECT id, ts_rank(${documentSql}, plainto_tsquery('english', $1)) AS rank
         FROM "${table}"
         WHERE ${scope}
           AND "orgId" = $3::uuid
           AND ${documentSql} @@ plainto_tsquery('english', $1)
         ORDER BY rank DESC
         LIMIT $4`,
        tsQuery,
        memoryViewerId || userId,
        orgId || null,
        limit
      );
      return rows;
    } catch {
      return [];
    }
  }

  static async searchAll(userId: string, query: string, limit = 20, orgId?: string): Promise<SearchResponse> {
    const q = query.trim();
    if (!q) {
      return {
        query: '',
        total: 0,
        items: [],
        grouped: {
          tasks: [],
          contacts: [],
          followUps: [],
          meetings: [],
          notes: [],
          decisions: [],
          pullRequests: [],
          intakeItems: [],
          incidents: [],
          objectives: [],
          semanticDocs: [],
        },
      };
    }

    const perCategoryLimit = Math.min(8, limit);
    const scoped = orgFilter(orgId);

    const [tasks, contacts, followUps, meetings, notes, decisions] = await Promise.all([
      prisma.task.findMany({
        where: {
          userId,
          ...scoped,
          status: { not: 'CANCELLED' },
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
            { assigneeName: { contains: q, mode: 'insensitive' } },
          ],
        },
        take: perCategoryLimit,
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.contact.findMany({
        where: {
          userId,
          ...scoped,
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { role: { contains: q, mode: 'insensitive' } },
            { organization: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
            { handle: { contains: q, mode: 'insensitive' } },
          ],
        },
        take: perCategoryLimit,
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.followUp.findMany({
        where: {
          userId,
          ...scoped,
          status: { not: 'CANCELLED' },
          OR: [
            { subject: { contains: q, mode: 'insensitive' } },
            { contactName: { contains: q, mode: 'insensitive' } },
            { context: { contains: q, mode: 'insensitive' } },
            { organization: { contains: q, mode: 'insensitive' } },
          ],
        },
        take: perCategoryLimit,
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.meeting.findMany({
        where: {
          userId,
          ...scoped,
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
            { location: { contains: q, mode: 'insensitive' } },
            { notesMarkdown: { contains: q, mode: 'insensitive' } },
          ],
        },
        take: perCategoryLimit,
        orderBy: { startedAt: 'desc' },
      }),
      prisma.note.findMany({
        where: {
          userId,
          ...scoped,
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { content: { contains: q, mode: 'insensitive' } },
          ],
        },
        take: perCategoryLimit,
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.decision.findMany({
        where: orgId
          ? {
              orgId,
              OR: [{ userId }, { meeting: { userId } }],
              AND: [
                {
                  OR: [
                    { title: { contains: q, mode: 'insensitive' } },
                    { description: { contains: q, mode: 'insensitive' } },
                  ],
                },
              ],
            }
          : {
              OR: [{ userId }, { meeting: { userId } }],
              AND: [
                {
                  OR: [
                    { title: { contains: q, mode: 'insensitive' } },
                    { description: { contains: q, mode: 'insensitive' } },
                  ],
                },
              ],
            },
        include: { meeting: { select: { title: true } } },
        take: perCategoryLimit,
        orderBy: { decidedAt: 'desc' },
      }),
    ]);

    const [prRows, intakeRows, incidentRows, objectiveRows, semanticRows] = await Promise.all([
      orgId
        ? prisma.pullRequestWatch.findMany({
            where: {
              orgId,
              OR: [
                { title: { contains: q, mode: 'insensitive' } },
                { repository: { contains: q, mode: 'insensitive' } },
                { authorUsername: { contains: q, mode: 'insensitive' } },
              ],
            },
            take: perCategoryLimit,
            orderBy: { updatedAt: 'desc' },
          })
        : Promise.resolve([]),
      orgId
        ? prisma.intakeItem.findMany({
            where: {
              orgId,
              OR: [
                { title: { contains: q, mode: 'insensitive' } },
                { description: { contains: q, mode: 'insensitive' } },
                { externalKey: { contains: q, mode: 'insensitive' } },
              ],
            },
            take: perCategoryLimit,
            orderBy: { updatedAt: 'desc' },
          })
        : Promise.resolve([]),
      orgId
        ? prisma.incident.findMany({
            where: {
              orgId,
              OR: [
                { title: { contains: q, mode: 'insensitive' } },
                { description: { contains: q, mode: 'insensitive' } },
                { serviceName: { contains: q, mode: 'insensitive' } },
              ],
            },
            take: perCategoryLimit,
            orderBy: { startedAt: 'desc' },
          })
        : Promise.resolve([]),
      orgId
        ? prisma.objective.findMany({
            where: {
              orgId,
              OR: [
                { title: { contains: q, mode: 'insensitive' } },
                { description: { contains: q, mode: 'insensitive' } },
              ],
            },
            take: perCategoryLimit,
            orderBy: { updatedAt: 'desc' },
          })
        : Promise.resolve([]),
      orgId
        ? prisma.semanticMemory.findMany({
            where: {
              ...visibleMemoryWhere(orgId, userId),
              OR: [
                { title: { contains: q, mode: 'insensitive' } },
                { content: { contains: q, mode: 'insensitive' } },
              ],
            },
            take: perCategoryLimit,
            orderBy: { updatedAt: 'desc' },
          })
        : Promise.resolve([]),
    ]);

    // ai_generated_code: Prefer PostgreSQL tsvector/ts_rank results when GIN indexes return hits
    const rankedTasks = await this.ftsIds(
      'tasks',
      `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("assigneeName", ''))`,
      userId,
      orgId,
      q,
      perCategoryLimit
    );
    const taskSource = rankedTasks.length
      ? await prisma.task.findMany({ where: { id: { in: rankedTasks.map((r) => r.id) }, userId, ...scoped } })
      : tasks;
    const rankedTaskOrder = new Map(rankedTasks.map((r, idx) => [r.id, idx]));
    taskSource.sort((a: any, b: any) => (rankedTaskOrder.get(a.id) ?? 999) - (rankedTaskOrder.get(b.id) ?? 999));

    const rankByFts = async <T extends { id: string }>(
      rows: T[],
      table: string,
      documentSql: string,
      scopedUserId: string | null,
      fetchByIds: (ids: string[]) => Promise<T[]>,
      memoryViewerId?: string
    ): Promise<T[]> => {
      const ranked = await this.ftsIds(table, documentSql, scopedUserId, orgId, q, perCategoryLimit, memoryViewerId);
      if (!ranked.length) return rows;
      const fetched = await fetchByIds(ranked.map((r) => r.id));
      const order = new Map(ranked.map((r, idx) => [r.id, idx]));
      return fetched.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
    };

    const contactSource = await rankByFts(contacts, 'contacts', `to_tsvector('english', coalesce("name", '') || ' ' || coalesce("role", '') || ' ' || coalesce("organization", '') || ' ' || coalesce("email", ''))`, userId, (ids) => prisma.contact.findMany({ where: { id: { in: ids }, userId, ...scoped } }));
    const followUpSource = await rankByFts(followUps, 'follow_ups', `to_tsvector('english', coalesce("subject", '') || ' ' || coalesce("contactName", '') || ' ' || coalesce("context", ''))`, userId, (ids) => prisma.followUp.findMany({ where: { id: { in: ids }, userId, ...scoped } }));
    const meetingSource = await rankByFts(meetings, 'meetings', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("notesMarkdown", ''))`, userId, (ids) => prisma.meeting.findMany({ where: { id: { in: ids }, userId, ...scoped } }));
    const noteSource = await rankByFts(notes, 'notes', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("content", ''))`, userId, (ids) => prisma.note.findMany({ where: { id: { in: ids }, userId, ...scoped } }));
    const prSource = orgId ? await rankByFts(prRows, 'pull_request_watches', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("repository", '') || ' ' || coalesce("authorUsername", ''))`, null, (ids) => prisma.pullRequestWatch.findMany({ where: { id: { in: ids }, orgId } })) : prRows;
    const intakeSource = orgId ? await rankByFts(intakeRows, 'intake_items', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("externalKey", ''))`, null, (ids) => prisma.intakeItem.findMany({ where: { id: { in: ids }, orgId } })) : intakeRows;
    const incidentSource = orgId ? await rankByFts(incidentRows, 'incidents', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", '') || ' ' || coalesce("serviceName", ''))`, null, (ids) => prisma.incident.findMany({ where: { id: { in: ids }, orgId } })) : incidentRows;
    const objectiveSource = orgId ? await rankByFts(objectiveRows, 'objectives', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("description", ''))`, null, (ids) => prisma.objective.findMany({ where: { id: { in: ids }, orgId } })) : objectiveRows;
    const semanticSource = orgId ? await rankByFts(semanticRows, 'semantic_memories', `to_tsvector('english', coalesce("title", '') || ' ' || coalesce("content", ''))`, null, (ids) => prisma.semanticMemory.findMany({ where: { ...visibleMemoryWhere(orgId, userId), id: { in: ids } } }), userId) : semanticRows;


    const taskItems: SearchResultItem[] = taskSource.map((t: any) => ({
      id: t.id,
      type: 'task',
      title: t.title,
      subtitle: t.assigneeName ? `Assigned to: ${t.assigneeName}` : `Status: ${t.status}`,
      snippet: this.extractSnippet(t.description, q),
      badge: t.priority,
      badgeColor: t.priority === 'URGENT' ? 'red' : t.priority === 'HIGH' ? 'amber' : 'blue',
      route: `/tasks`,
      metadata: { status: t.status, priority: t.priority, dueAt: t.dueAt },
      updatedAt: t.updatedAt,
    }));

    const contactItems: SearchResultItem[] = contactSource.map((c: any) => ({
      id: c.id,
      type: 'contact',
      title: c.name,
      subtitle: [c.role, c.organization].filter(Boolean).join(' • ') || c.email || undefined,
      snippet: this.extractSnippet(c.notes, q),
      badge: c.organization || 'Team',
      badgeColor: 'emerald',
      route: `/team`,
      metadata: { email: c.email, role: c.role, handle: c.handle },
      updatedAt: c.updatedAt,
    }));

    const followUpItems: SearchResultItem[] = followUpSource.map((f: any) => ({
      id: f.id,
      type: 'followup',
      title: f.subject,
      subtitle: `With: ${f.contactName}${f.organization ? ` (${f.organization})` : ''}`,
      snippet: this.extractSnippet(f.context || f.expectedOutcome, q),
      badge: f.status,
      badgeColor: f.status === 'WAITING' ? 'amber' : 'purple',
      route: `/followups`,
      metadata: { status: f.status, contactName: f.contactName, nextFollowUpAt: f.nextFollowUpAt },
      updatedAt: f.updatedAt,
    }));

    const meetingItems: SearchResultItem[] = meetingSource.map((m: any) => ({
      id: m.id,
      type: 'meeting',
      title: m.title,
      subtitle: `${new Date(m.startedAt).toLocaleDateString()} ${m.location ? `• ${m.location}` : ''}`,
      snippet: this.extractSnippet(m.notesMarkdown || m.description, q),
      badge: m.status,
      badgeColor: m.status === 'COMPLETED' ? 'emerald' : 'sky',
      route: `/meetings`,
      metadata: { startedAt: m.startedAt, status: m.status },
      updatedAt: m.updatedAt,
    }));

    const noteItems: SearchResultItem[] = noteSource.map((n: any) => ({
      id: n.id,
      type: 'note',
      title: n.title,
      subtitle: n.isPinned ? '📌 Pinned Note' : 'Knowledge Note',
      snippet: this.extractSnippet(n.content, q),
      badge: 'Note',
      badgeColor: 'indigo',
      route: `/notes`,
      metadata: { isPinned: n.isPinned },
      updatedAt: n.updatedAt,
    }));

    const decisionItems: SearchResultItem[] = decisions.map((d: any) => ({
      id: d.id,
      type: 'decision',
      title: d.title,
      subtitle: d.meeting?.title ? `From: ${d.meeting.title}` : `Decided: ${new Date(d.decidedAt).toLocaleDateString()}`,
      snippet: this.extractSnippet(d.description, q),
      badge: 'Decision',
      badgeColor: 'teal',
      route: `/meetings`,
      metadata: { decidedAt: d.decidedAt, meetingId: d.meetingId },
      updatedAt: d.decidedAt,
    }));

    const prItems: SearchResultItem[] = prSource.map((p: any) => ({
      id: p.id,
      type: 'pull_request',
      title: p.title,
      subtitle: `${p.repository} #${p.prNumber}`,
      snippet: this.extractSnippet(p.title, q),
      badge: p.status,
      badgeColor: p.isStalled ? 'amber' : 'blue',
      route: `/integrations`,
      metadata: { repository: p.repository, prNumber: p.prNumber },
      updatedAt: p.updatedAt,
    }));

    const intakeItems: SearchResultItem[] = intakeSource.map((i: any) => ({
      id: i.id,
      type: 'intake',
      title: i.title,
      subtitle: i.externalKey || i.itemType,
      snippet: this.extractSnippet(i.description, q),
      badge: i.priority,
      badgeColor: 'purple',
      route: `/intake`,
      metadata: { status: i.triageStatus },
      updatedAt: i.updatedAt,
    }));

    const incidentItems: SearchResultItem[] = incidentSource.map((i: any) => ({
      id: i.id,
      type: 'incident',
      title: i.title,
      subtitle: i.serviceName,
      snippet: this.extractSnippet(i.description, q),
      badge: i.severity,
      badgeColor: 'red',
      route: `/engops`,
      metadata: { status: i.status },
      updatedAt: i.startedAt,
    }));

    const objectiveItems: SearchResultItem[] = objectiveSource.map((o: any) => ({
      id: o.id,
      type: 'objective',
      title: o.title,
      subtitle: o.quarter,
      snippet: this.extractSnippet(o.description, q),
      badge: o.status,
      badgeColor: 'teal',
      route: `/engops`,
      metadata: { progressPercent: o.progressPercent },
      updatedAt: o.updatedAt,
    }));

    const semanticItems: SearchResultItem[] = semanticSource.map((s: any) => ({
      id: s.id,
      type: 'semantic',
      title: s.title,
      subtitle: s.entityType,
      snippet: this.extractSnippet(s.content, q),
      badge: 'Memory',
      badgeColor: 'indigo',
      route: `/ai-decision`,
      metadata: { entityType: s.entityType },
      updatedAt: s.updatedAt,
    }));

    const grouped: SearchGroupedResults = {
      tasks: taskItems,
      contacts: contactItems,
      followUps: followUpItems,
      meetings: meetingItems,
      notes: noteItems,
      decisions: decisionItems,
      pullRequests: prItems,
      intakeItems,
      incidents: incidentItems,
      objectives: objectiveItems,
      semanticDocs: semanticItems,
    };

    const allItems: SearchResultItem[] = [
      ...taskItems,
      ...contactItems,
      ...followUpItems,
      ...meetingItems,
      ...noteItems,
      ...decisionItems,
      ...prItems,
      ...intakeItems,
      ...incidentItems,
      ...objectiveItems,
      ...semanticItems,
    ].slice(0, limit);

    const total =
      taskItems.length +
      contactItems.length +
      followUpItems.length +
      meetingItems.length +
      noteItems.length +
      decisionItems.length +
      prItems.length +
      intakeItems.length +
      incidentItems.length +
      objectiveItems.length +
      semanticItems.length;

    return { query: q, total, items: allItems, grouped };
  }
}
