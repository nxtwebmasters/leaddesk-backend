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
import { coerceItemType, coercePriority, connectorFetch, extractPlainText, toDateOrNull } from './connector.utils';

function jiraBaseUrl(ctx: ConnectorContext): string {
  const baseUrl = String(ctx.config.baseApiUrl || '').replace(/\/$/, '');
  if (!baseUrl) throw new Error('Jira Base Site URL is required (e.g. https://company.atlassian.net).');
  return baseUrl;
}

function jiraHeaders(ctx: ConnectorContext, json = false): Record<string, string> {
  if (!ctx.apiKey) throw new Error('Jira API token is not configured on this integration.');
  const auth = ctx.config.apiEmail
    ? `Basic ${Buffer.from(`${ctx.config.apiEmail}:${ctx.apiKey}`).toString('base64')}`
    : `Bearer ${ctx.apiKey}`;
  return { Authorization: auth, Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) };
}

async function jiraError(res: Response, action: string): Promise<Error> {
  let detail = `HTTP ${res.status}`;
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      const parts = [
        ...(json.errorMessages || []),
        ...Object.entries(json.errors || {}).map(([k, v]) => `${k}: ${v}`),
      ];
      detail = parts.length ? parts.join('; ') : text.slice(0, 300);
    } catch {
      detail = text.slice(0, 300) || detail;
    }
  } catch {
    // keep default detail
  }
  return new Error(`Jira ${action} failed (${res.status}): ${detail}`);
}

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
  const order = m ? jql.slice(m.index) : 'ORDER BY updated DESC';
  const stamp = since.toISOString().slice(0, 16).replace('T', ' ');
  return `${where ? `(${where}) AND ` : ''}updated >= "${stamp}" ${order}`;
}

const SEARCH_FIELDS = 'summary,description,status,priority,reporter,issuetype,labels,created,updated,attachment';

export const jiraSourceConnector: SourceConnector = {
  async pull(ctx, since) {
    const baseUrl = jiraBaseUrl(ctx);
    const headers = jiraHeaders(ctx);
    const baseJql = ctx.config.jqlFilter || 'statusCategory != Done ORDER BY updated DESC';
    const jql = withUpdatedSince(baseJql, since);

    let res = await connectorFetch(
      `${baseUrl}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=50&fields=${SEARCH_FIELDS}`,
      { headers }
    );
    if (res.status === 404 || res.status === 410) {
      res = await connectorFetch(
        `${baseUrl}/rest/api/3/search?jql=${encodeURIComponent(jql)}&maxResults=50&fields=${SEARCH_FIELDS}`,
        { headers }
      );
    }
    if (!res.ok) throw await jiraError(res, 'issue search');
    const json: any = await res.json();
    return (Array.isArray(json.issues) ? json.issues : [])
      .map((i: any) => mapJiraIssueToItem(i, baseUrl))
      .filter(Boolean) as NormalizedIntakeItem[];
  },

  parseWebhook(ctx, payload) {
    const baseUrl = String(ctx.config.baseApiUrl || '').replace(/\/$/, '');
    const item = payload?.issue ? mapJiraIssueToItem(payload.issue, baseUrl) : null;
    return item ? [item] : [];
  },
};

function toAdf(text: string) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 400);
  return {
    type: 'doc',
    version: 1,
    content: (lines.length ? lines : ['(no description)']).map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line.slice(0, 2000) }],
    })),
  };
}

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
    const baseUrl = jiraBaseUrl(ctx);
    const headers = jiraHeaders(ctx);

    if (kind === 'projects') {
      const res = await connectorFetch(`${baseUrl}/rest/api/3/project/search?maxResults=100&orderBy=name`, { headers });
      if (!res.ok) throw await jiraError(res, 'project lookup');
      const json: any = await res.json();
      return (json.values || []).map((p: any) => ({ id: p.key, name: `${p.name} (${p.key})` }));
    }

    if (kind === 'issueTypes') {
      if (!params.projectKey) throw new Error('projectKey is required to list issue types.');
      const res = await connectorFetch(`${baseUrl}/rest/api/3/project/${encodeURIComponent(params.projectKey)}`, { headers });
      if (!res.ok) throw await jiraError(res, 'issue type lookup');
      const json: any = await res.json();
      return (json.issueTypes || [])
        .filter((t: any) => !t.subtask)
        .map((t: any) => ({ id: String(t.name), name: String(t.name) }));
    }

    if (kind === 'boards') {
      if (!params.projectKey) throw new Error('projectKey is required to list boards.');
      const res = await connectorFetch(
        `${baseUrl}/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(params.projectKey)}&maxResults=50`,
        { headers }
      );
      if (!res.ok) throw await jiraError(res, 'board lookup');
      const json: any = await res.json();
      return (json.values || []).map((b: any) => ({ id: String(b.id), name: b.name, extra: { type: b.type } }));
    }

    // sprints
    if (!params.boardId) throw new Error('boardId is required to list sprints.');
    const res = await connectorFetch(
      `${baseUrl}/rest/agile/1.0/board/${encodeURIComponent(params.boardId)}/sprint?state=active,future&maxResults=50`,
      { headers }
    );
    if (res.status === 400) return []; // Kanban boards have no sprints
    if (!res.ok) throw await jiraError(res, 'sprint lookup');
    const json: any = await res.json();
    return (json.values || []).map((s: any) => ({ id: String(s.id), name: s.name, extra: { state: s.state } }));
  },

  async createItem(ctx, req: ConvertRequest): Promise<ConvertResult> {
    const baseUrl = jiraBaseUrl(ctx);
    const headers = jiraHeaders(ctx, true);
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

    const labels = Array.from(new Set([...(settings.labels || []), ...(item.labels || [])].map(sanitizeLabel).filter(Boolean)));
    const optionalFields: Record<string, unknown> = {
      priority: { name: priorityName },
      ...(labels.length ? { labels } : {}),
      ...(settings.components?.length ? { components: settings.components.map((name) => ({ name })) } : {}),
      ...(settings.assigneeAccountId ? { assignee: { accountId: settings.assigneeAccountId } } : {}),
    };
    const requiredFields = {
      project: { key: settings.projectKey },
      summary: item.title.slice(0, 255),
      issuetype: { name: issueType },
      description: toAdf(bodyLines.join('\n').slice(0, 30000)),
    };

    const post = (extra: Record<string, unknown>) =>
      connectorFetch(`${baseUrl}/rest/api/3/issue`, {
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
      const linkRes = await connectorFetch(`${baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`, {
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
          const addRes = await connectorFetch(`${baseUrl}/rest/agile/1.0/sprint/${encodeURIComponent(sprint.id)}/issue`, {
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
    const baseUrl = jiraBaseUrl(ctx);
    const res = await connectorFetch(`${baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`, {
      headers: jiraHeaders(ctx),
    });
    if (!res.ok) throw await jiraError(res, 'status lookup');
    const json: any = await res.json();
    return json.fields?.status?.name || null;
  },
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
    const res = await connectorFetch(`${jiraBaseUrl(ctx)}/rest/agile/1.0/sprint/${encodeURIComponent(sprintId)}`, {
      headers: jiraHeaders(ctx),
    }).catch(() => null);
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