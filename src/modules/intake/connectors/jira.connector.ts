import {
  ConnectorContext,
  ConvertRequest,
  ConvertResult,
  NormalizedIntakeItem,
  SourceConnector,
  TargetConnector,
  TargetOption,
  TargetOptionKind,
} from './connector.types';
import { coerceItemType, coercePriority, extractPlainText, toDateOrNull } from './connector.utils';
import { jiraBaseUrl, jiraError, jiraHeaders, openJiraSession } from './jira/jira-client';
import { FieldDescriptor } from './jira/jira-fields';
import { toRichText, userRef } from './jira/jira-flavor';
import { buildFieldPayload, fetchCreateFields, fetchIssueStatus, jiraOperations } from './jira/jira-operations';

export function mapJiraIssueToItem(issue: any, baseUrl: string): NormalizedIntakeItem | null {
  if (!issue?.key || !issue?.id) return null;
  const f = issue.fields || {};
  return {
    externalId: String(issue.id),
    externalKey: issue.key,
    externalUrl: `${baseUrl}/browse/${issue.key}`,
    title: String(f.summary || `Jira Issue ${issue.key}`).slice(0, 500),
    description: extractPlainText(f.description),
    itemType: coerceItemType(f.issuetype?.name, undefined, 'TASK'),
    priority: coercePriority(f.priority?.name),
    rawStatus: f.status?.name || null,
    reporterName: f.reporter?.displayName || null,
    reporterEmail: f.reporter?.emailAddress ? String(f.reporter.emailAddress).toLowerCase() : null,
    labels: Array.isArray(f.labels) ? f.labels.map(String) : [],
    attachments: Array.isArray(f.attachment)
      ? f.attachment.map((a: any) => ({ name: String(a.filename || 'attachment'), url: String(a.content || '') })).filter((a: any) => a.url)
      : [],
    sourceCreatedAt: toDateOrNull(f.created),
    sourceUpdatedAt: toDateOrNull(f.updated),
    raw: issue,
  };
}

function withUpdatedSince(jql: string, since: Date | null): string {
  if (!since) return jql;
  const m = /\border\s+by\b/i.exec(jql);
  const where = (m ? jql.slice(0, m.index) : jql).trim();
  // Jira reads dates in the time zone of the API user, so ask for "the last n minutes" instead
  const minutes = Math.max(1, Math.ceil((Date.now() - since.getTime()) / 60_000));
  // Oldest first, so a very large backlog continues at the right place on the next sync
  return `${where ? `(${where}) AND ` : ''}updated >= "-${minutes}m" ORDER BY updated ASC`;
}

const MAX_PAGES = 10;

const SEARCH_FIELDS = 'summary,description,status,priority,reporter,issuetype,labels,created,updated,attachment';

export const jiraSourceConnector: SourceConnector = {
  async pull(ctx, since) {
    const jira = await openJiraSession(ctx);
    const baseUrl = jira.base;
    const headers = jira.headers();
    const baseJql = ctx.config.jqlFilter || 'statusCategory != Done ORDER BY updated DESC';
    const jql = withUpdatedSince(baseJql, since);
    const query = `jql=${encodeURIComponent(jql)}&maxResults=50&fields=${SEARCH_FIELDS}`;

    // Cloud has the newer search/jql endpoint; Data Center only has the classic search
    let path = jira.flavor === 'CLOUD' ? '/search/jql' : '/search';
    const issues: any[] = [];
    let next = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      let res = await jira.fetch(jira.api(`${path}?${query}${next}`), { headers });
      if (path === '/search/jql' && (res.status === 404 || res.status === 410)) {
        path = '/search';
        res = await jira.fetch(jira.api(`${path}?${query}${next}`), { headers });
      }
      if (!res.ok) throw await jiraError(res, 'issue search');
      const json: any = await res.json();
      const rows: any[] = Array.isArray(json.issues) ? json.issues : [];
      issues.push(...rows);
      // The first import takes the newest 50; later syncs need every change since the last one
      if (!since || !rows.length) break;
      if (json.nextPageToken) next = `&nextPageToken=${encodeURIComponent(json.nextPageToken)}`;
      else if (Number(json.total) > issues.length) next = `&startAt=${issues.length}`;
      else break;
    }
    return issues.map((i) => mapJiraIssueToItem(i, baseUrl)).filter(Boolean) as NormalizedIntakeItem[];
  },

  parseWebhook(ctx, payload) {
    const baseUrl = String(ctx.config.baseApiUrl || '').replace(/\/$/, '');
    const item = payload?.issue ? mapJiraIssueToItem(payload.issue, baseUrl) : null;
    return item ? [item] : [];
  },

  attachmentHeaders(ctx, url) {
    // Only send the Jira credentials to the Jira site itself
    try {
      return new URL(url).origin === new URL(jiraBaseUrl(ctx)).origin ? jiraHeaders(ctx) : {};
    } catch {
      return {};
    }
  },
};

const DEFAULT_PRIORITY_NAMES: Record<string, string> = {
  URGENT: 'Highest',
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
};

function sanitizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, '-').slice(0, 255);
}

export const jiraTargetConnector: TargetConnector = {
  async listOptions(ctx, kind: TargetOptionKind, params): Promise<TargetOption[]> {
    const jira = await openJiraSession(ctx);
    const headers = jira.headers();

    if (kind === 'projects') {
      // Cloud pages through project/search; Data Center returns every visible project as a plain array
      const res = await jira.fetch(
        jira.flavor === 'CLOUD' ? jira.api('/project/search?maxResults=100&orderBy=name') : jira.api('/project'),
        { headers }
      );
      if (!res.ok) throw await jiraError(res, 'project lookup');
      const json: any = await res.json();
      const projects: any[] = Array.isArray(json) ? json : json.values || [];
      return projects.map((p: any) => ({ id: p.key, name: `${p.name} (${p.key})` }));
    }

    if (kind === 'issueTypes') {
      if (!params.projectKey) throw new Error('projectKey is required to list issue types.');
      const res = await jira.fetch(jira.api(`/project/${encodeURIComponent(params.projectKey)}`), { headers });
      if (!res.ok) throw await jiraError(res, 'issue type lookup');
      const json: any = await res.json();
      return (json.issueTypes || [])
        .filter((t: any) => !t.subtask)
        .map((t: any) => ({ id: String(t.name), name: String(t.name) }));
    }

    if (kind === 'boards') {
      if (!params.projectKey) throw new Error('projectKey is required to list boards.');
      const res = await jira.fetch(
        jira.agile(`/board?projectKeyOrId=${encodeURIComponent(params.projectKey)}&maxResults=50`),
        { headers }
      );
      if (!res.ok) throw await jiraError(res, 'board lookup');
      const json: any = await res.json();
      return (json.values || []).map((b: any) => ({ id: String(b.id), name: b.name, extra: { type: b.type } }));
    }

    // sprints
    if (!params.boardId) throw new Error('boardId is required to list sprints.');
    const res = await jira.fetch(
      jira.agile(`/board/${encodeURIComponent(params.boardId)}/sprint?state=active,future&maxResults=50`),
      { headers }
    );
    if (res.status === 400) return []; // Kanban boards have no sprints
    if (!res.ok) throw await jiraError(res, 'sprint lookup');
    const json: any = await res.json();
    return (json.values || []).map((s: any) => ({ id: String(s.id), name: s.name, extra: { state: s.state } }));
  },

  async createItem(ctx, req: ConvertRequest): Promise<ConvertResult> {
    const jira = await openJiraSession(ctx);
    const baseUrl = jira.base;
    const headers = jira.headers(true);
    const { item, settings } = req;
    const warnings: string[] = [];

    if (!settings.projectKey) throw new Error('A Jira project is required to convert this item.');

    const issueType =
      settings.issueType || settings.issueTypeMap?.[item.itemType || 'TASK'] || (item.itemType === 'BUG' ? 'Bug' : 'Task');
    const priorityName =
      settings.priorityMap?.[item.priority || 'MEDIUM'] || DEFAULT_PRIORITY_NAMES[item.priority || 'MEDIUM'];

    const bodyLines = [
      item.description || '',
      '',
      `Imported from ${item.sourceName}${item.externalKey ? ` (${item.externalKey})` : ''}`,
      req.sourceLink ? `Source: ${req.sourceLink}` : '',
      item.reporterName || item.reporterEmail ? `Reported by: ${[item.reporterName, item.reporterEmail].filter(Boolean).join(' - ')}` : '',
      ...(item.attachments || []).map((a) => `Attachment: ${a.name} - ${a.url}`),
    ];

    // Values entered in the wizard's "Ticket fields" step, checked against the project's create screen
    const extraRequired: Record<string, unknown> = {};
    const extraOptional: Record<string, unknown> = {};
    if (settings.fields && Object.keys(settings.fields).length) {
      const descs: FieldDescriptor[] = await fetchCreateFields(jira, settings.projectKey, issueType);
      const built = buildFieldPayload(jira, descs, settings.fields);
      for (const [id, value] of Object.entries(built.values)) {
        (descs.find((d) => d.id === id)?.required ? extraRequired : extraOptional)[id] = value;
      }
      for (const id of built.unknown) warnings.push(`Jira's create screen has no "${id}" field, so it was left out.`);
    }

    const labels = Array.from(new Set([...(settings.labels || []), ...(item.labels || [])].map(sanitizeLabel).filter(Boolean)));
    const optionalFields: Record<string, unknown> = {
      priority: { name: priorityName },
      ...(labels.length ? { labels } : {}),
      ...(settings.components?.length ? { components: settings.components.map((name) => ({ name })) } : {}),
      ...(settings.assigneeAccountId ? { assignee: userRef(jira.flavor, settings.assigneeAccountId) } : {}),
      ...extraOptional,
    };
    const requiredFields = {
      project: { key: settings.projectKey },
      summary: item.title.slice(0, 255),
      issuetype: { name: issueType },
      description: toRichText(jira.flavor, bodyLines.join('\n').slice(0, 30000)),
      ...extraRequired,
    };

    const post = (extra: Record<string, unknown>) =>
      jira.fetch(jira.api('/issue'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ fields: { ...requiredFields, ...extra } }),
      });

    let res = await post(optionalFields);
    if (res.status === 400) {
      // Optional fields not on the project's create screen are dropped instead of failing the whole conversion
      const errBody: any = await res.clone().json().catch(() => ({}));
      const rejected = Object.keys(errBody?.errors || {}).filter((k) => k in optionalFields);
      if (rejected.length) {
        const retryFields = { ...optionalFields };
        for (const k of rejected) {
          delete retryFields[k];
          warnings.push(`Jira did not accept "${k}" for this project/issue type, so it was left out.`);
        }
        res = await post(retryFields);
      }
    }
    if (!res.ok) throw await jiraError(res, 'issue creation');
    const created: any = await res.json();
    const key = String(created.key);

    // Back-link to the source item (non-fatal)
    if (req.sourceLink) {
      const linkRes = await jira.fetch(jira.api(`/issue/${encodeURIComponent(key)}/remotelink`), {
        method: 'POST',
        headers,
        body: JSON.stringify({ object: { url: req.sourceLink, title: `${item.sourceName}${item.externalKey ? ` ${item.externalKey}` : ''}` } }),
      }).catch(() => null);
      if (!linkRes || !linkRes.ok) warnings.push('Created the ticket, but could not add the remote link to the source item.');
    }

    // Sprint placement (non-fatal)
    let sprintId: string | null = null;
    let sprintName: string | null = null;
    const mode = settings.sprintMode || 'NONE';
    if (mode !== 'NONE') {
      try {
        const sprint = await resolveSprint(ctx, settings.projectKey, mode, settings.boardId, settings.sprintId);
        if (!sprint) {
          warnings.push(
            mode === 'PICK'
              ? 'No sprint was selected, so the ticket was created in the backlog.'
              : `No ${mode === 'ACTIVE' ? 'active' : 'upcoming'} sprint was found, so the ticket was created in the backlog.`
          );
        } else {
          const addRes = await jira.fetch(jira.agile(`/sprint/${encodeURIComponent(sprint.id)}/issue`), {
            method: 'POST',
            headers,
            body: JSON.stringify({ issues: [key] }),
          });
          if (!addRes.ok) throw await jiraError(addRes, 'sprint assignment');
          sprintId = sprint.id;
          sprintName = sprint.name;
        }
      } catch (err: any) {
        warnings.push(`Created the ticket, but could not place it in a sprint: ${err?.message || 'unknown error'}`);
      }
    }

    return {
      key,
      url: `${baseUrl}/browse/${key}`,
      status: await this.getItemStatus(ctx, key).catch(() => null),
      projectKey: settings.projectKey,
      sprintId,
      sprintName,
      warnings,
    };
  },

  async getItemStatus(ctx, key) {
    return fetchIssueStatus(await openJiraSession(ctx), key);
  },

  ...jiraOperations,
};

async function resolveSprint(
  ctx: ConnectorContext,
  projectKey: string,
  mode: 'ACTIVE' | 'NEXT' | 'PICK' | 'NONE',
  boardId?: string,
  sprintId?: string
): Promise<{ id: string; name: string } | null> {
  if (mode === 'PICK') {
    if (!sprintId) return null;
    const jira = await openJiraSession(ctx);
    const res = await jira
      .fetch(jira.agile(`/sprint/${encodeURIComponent(sprintId)}`), { headers: jira.headers() })
      .catch(() => null);
    const json: any = res && res.ok ? await res.json().catch(() => null) : null;
    return { id: sprintId, name: json?.name || `Sprint ${sprintId}` };
  }
  let board = boardId;
  if (!board) {
    const boards = await jiraTargetConnector.listOptions(ctx, 'boards', { projectKey });
    const scrum = boards.find((b) => b.extra?.type === 'scrum') || boards[0];
    board = scrum?.id;
  }
  if (!board) return null;
  const sprints = await jiraTargetConnector.listOptions(ctx, 'sprints', { boardId: board });
  const wanted = sprints.find((s) => s.extra?.state === (mode === 'ACTIVE' ? 'active' : 'future'));
  return wanted ? { id: wanted.id, name: wanted.name } : null;
}