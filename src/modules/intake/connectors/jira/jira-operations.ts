import {
  AttachmentResult,
  ConnectorContext,
  TargetComment,
  TargetConnector,
  TargetLinkType,
  TargetOption,
  TargetTransition,
} from '../connector.types';
import { assertSafeUrl, connectorFetch, extractPlainText } from '../connector.utils';
import { buildDuplicateJql, rankDuplicates, RawJiraIssue } from './jira-duplicates';
import { buildFieldValue, FieldDescriptor, normalizeCreateMeta } from './jira-fields';
import { toJiraDateTime, toRichText, userIdOf } from './jira-flavor';
import { JiraSession, jiraError, openJiraSession } from './jira-client';

const enc = encodeURIComponent;
const DEFAULT_UPLOAD_LIMIT = 10 * 1024 * 1024;

/** Create-screen fields for a project + issue type (issue type is matched by name). */
export async function fetchCreateFields(
  jira: JiraSession,
  projectKey: string,
  issueTypeName?: string
): Promise<FieldDescriptor[]> {
  const headers = jira.headers();
  const projectRes = await jira.fetch(jira.api(`/project/${enc(projectKey)}`), { headers });
  if (!projectRes.ok) throw await jiraError(projectRes, 'project lookup');
  const types: any[] = ((await projectRes.json()) as any).issueTypes || [];
  const wanted = (issueTypeName || 'Task').toLowerCase();
  const type = types.find((t) => String(t.name).toLowerCase() === wanted) || types.find((t) => !t.subtask);
  if (!type) throw new Error(`Issue type "${issueTypeName || 'Task'}" was not found in project ${projectKey}.`);

  const res = await jira.fetch(
    jira.api(`/issue/createmeta/${enc(projectKey)}/issuetypes/${enc(String(type.id))}?maxResults=200`),
    { headers }
  );
  if (res.ok) return normalizeCreateMeta(await res.json());

  if (res.status === 404 || res.status === 400) {
    // Older Data Center versions only have the expand= form
    const legacy = await jira.fetch(
      jira.api(
        `/issue/createmeta?projectKeys=${enc(projectKey)}&issuetypeIds=${enc(String(type.id))}&expand=projects.issuetypes.fields`
      ),
      { headers }
    );
    if (legacy.ok) return normalizeCreateMeta(await legacy.json());
    throw await jiraError(legacy, 'create screen lookup');
  }
  throw await jiraError(res, 'create screen lookup');
}

/** Turns lead-entered values into the Jira payload, using the field descriptors. */
export function buildFieldPayload(
  jira: JiraSession,
  descs: FieldDescriptor[],
  values: Record<string, unknown>
): { values: Record<string, unknown>; unknown: string[] } {
  const out: Record<string, unknown> = {};
  const unknown: string[] = [];
  const ctx = {
    flavor: jira.flavor,
    toRichText: (text: string) => toRichText(jira.flavor, text.slice(0, 30000)),
    toDateTime: toJiraDateTime,
  };
  for (const [id, input] of Object.entries(values)) {
    const desc = descs.find((d) => d.id === id);
    if (!desc) {
      unknown.push(id);
      continue;
    }
    const value = buildFieldValue(desc, input, ctx);
    if (value !== undefined) out[id] = value;
  }
  return { values: out, unknown };
}

async function searchIssues(jira: JiraSession, jql: string, fields: string, max: number): Promise<any[]> {
  const headers = jira.headers();
  const query = `jql=${enc(jql)}&maxResults=${max}&fields=${fields}`;
  let res = await jira.fetch(jira.api(jira.flavor === 'CLOUD' ? `/search/jql?${query}` : `/search?${query}`), { headers });
  if (jira.flavor === 'CLOUD' && (res.status === 404 || res.status === 410)) {
    res = await jira.fetch(jira.api(`/search?${query}`), { headers });
  }
  if (!res.ok) throw await jiraError(res, 'issue search');
  const json: any = await res.json();
  return Array.isArray(json.issues) ? json.issues : [];
}

export async function fetchIssueStatus(jira: JiraSession, key: string): Promise<string | null> {
  const res = await jira.fetch(jira.api(`/issue/${enc(key)}?fields=status`), { headers: jira.headers() });
  if (!res.ok) throw await jiraError(res, 'status lookup');
  const json: any = await res.json();
  return json.fields?.status?.name || null;
}

async function uploadLimit(jira: JiraSession): Promise<number> {
  try {
    const res = await jira.fetch(jira.api('/attachment/meta'), { headers: jira.headers() }, 8000);
    if (!res.ok) return DEFAULT_UPLOAD_LIMIT;
    const meta: any = await res.json();
    if (meta.enabled === false) throw new Error('Attachments are disabled in this Jira instance.');
    return Number(meta.uploadLimit) > 0 ? Number(meta.uploadLimit) : DEFAULT_UPLOAD_LIMIT;
  } catch (err: any) {
    if (/disabled/.test(err?.message || '')) throw err;
    return DEFAULT_UPLOAD_LIMIT;
  }
}

function safeFileName(name: string): string {
  return (name || 'attachment').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 200) || 'attachment';
}

async function listTransitionsOf(ctx: ConnectorContext, key: string): Promise<TargetTransition[]> {
  const jira = await openJiraSession(ctx);
  const res = await jira.fetch(jira.api(`/issue/${enc(key)}/transitions?expand=transitions.fields`), {
    headers: jira.headers(),
  });
  if (!res.ok) throw await jiraError(res, 'transition lookup');
  const json: any = await res.json();
  return (json.transitions || []).map((t: any) => ({
    id: String(t.id),
    name: String(t.name),
    toStatus: t.to?.name || null,
    // Only the screen's required fields (e.g. resolution) are asked for
    fields: normalizeCreateMeta({ fields: t.fields || {} }).filter((f) => f.required),
  }));
}

type JiraOperations = Pick<
  TargetConnector,
  | 'getCreateFields'
  | 'searchUsers'
  | 'findDuplicates'
  | 'addAttachments'
  | 'addComment'
  | 'listComments'
  | 'listTransitions'
  | 'transition'
  | 'listLinkTypes'
  | 'linkIssue'
  | 'addRemoteLink'
>;

export const jiraOperations: JiraOperations = {
  async getCreateFields(ctx, params) {
    const jira = await openJiraSession(ctx);
    return fetchCreateFields(jira, params.projectKey, params.issueType);
  },

  async searchUsers(ctx, params): Promise<TargetOption[]> {
    const jira = await openJiraSession(ctx);
    const q = enc(params.query || '');
    const param = jira.flavor === 'CLOUD' ? 'query' : 'username';
    const path = params.projectKey
      ? `/user/assignable/search?project=${enc(params.projectKey)}&${param}=${q}&maxResults=20`
      : `/user/search?${param}=${q}&maxResults=20`;
    const res = await jira.fetch(jira.api(path), { headers: jira.headers() });
    if (!res.ok) throw await jiraError(res, 'user search');
    const users = (await res.json()) as any[];
    return users
      .filter((u) => u?.active !== false && userIdOf(jira.flavor, u))
      .map((u) => ({
        id: userIdOf(jira.flavor, u),
        name: `${u.displayName || userIdOf(jira.flavor, u)}${u.emailAddress ? ` (${u.emailAddress})` : ''}`,
      }));
  },

  async findDuplicates(ctx, params) {
    const jira = await openJiraSession(ctx);
    const jql = buildDuplicateJql({ projectKey: params.projectKey, title: params.title, sourceKey: params.sourceKey });
    const issues = await searchIssues(jira, jql, 'summary,status,assignee,description', 25);
    const raw: RawJiraIssue[] = issues.map((i: any) => ({
      key: String(i.key),
      summary: String(i.fields?.summary || ''),
      status: i.fields?.status?.name || null,
      assignee: i.fields?.assignee?.displayName || null,
      url: `${jira.base}/browse/${i.key}`,
      descriptionText: extractPlainText(i.fields?.description),
    }));
    return rankDuplicates({ title: params.title, key: params.sourceKey }, raw);
  },

  async addAttachments(ctx, key, files): Promise<AttachmentResult[]> {
    const jira = await openJiraSession(ctx);
    const limit = await uploadLimit(jira);
    const results: AttachmentResult[] = [];

    for (const file of files) {
      try {
        // Source-origin URLs (credentials attached) belong to a configured tool; anything else goes through the SSRF guard
        const trusted = !!file.headers && Object.keys(file.headers).length > 0;
        const url = trusted ? new URL(file.url) : await assertSafeUrl(file.url);
        const download = await connectorFetch(url.toString(), { headers: file.headers || {}, redirect: 'manual' }, 60000);
        if (!download.ok) throw new Error(`Download failed (HTTP ${download.status})`);
        if (Number(download.headers.get('content-length') || 0) > limit) {
          throw new Error(`File is larger than Jira's ${Math.round(limit / 1024 / 1024)} MB attachment limit.`);
        }
        const bytes = new Uint8Array(await download.arrayBuffer());
        if (bytes.byteLength > limit) {
          throw new Error(`File is larger than Jira's ${Math.round(limit / 1024 / 1024)} MB attachment limit.`);
        }

        const form = new FormData();
        form.append(
          'file',
          new Blob([bytes], { type: download.headers.get('content-type') || 'application/octet-stream' }),
          safeFileName(file.name)
        );
        const upload = await jira.fetch(
          jira.api(`/issue/${enc(key)}/attachments`),
          { method: 'POST', headers: { ...jira.headers(), 'X-Atlassian-Token': 'no-check' }, body: form },
          120000
        );
        if (!upload.ok) throw await jiraError(upload, 'attachment upload');
        results.push({ name: file.name, ok: true });
      } catch (err: any) {
        results.push({ name: file.name, ok: false, message: err?.message || 'Upload failed' });
      }
    }
    return results;
  },

  async addComment(ctx, key, text) {
    const jira = await openJiraSession(ctx);
    const res = await jira.fetch(jira.api(`/issue/${enc(key)}/comment`), {
      method: 'POST',
      headers: jira.headers(true),
      body: JSON.stringify({ body: toRichText(jira.flavor, text.slice(0, 30000)) }),
    });
    if (!res.ok) throw await jiraError(res, 'comment');
    const json: any = await res.json();
    return { id: String(json.id) };
  },

  async listComments(ctx, key): Promise<TargetComment[]> {
    const jira = await openJiraSession(ctx);
    const res = await jira.fetch(jira.api(`/issue/${enc(key)}/comment?maxResults=50`), { headers: jira.headers() });
    if (!res.ok) throw await jiraError(res, 'comment lookup');
    const json: any = await res.json();
    return (json.comments || [])
      .map((c: any) => ({
        id: String(c.id),
        author: c.author?.displayName || 'Unknown',
        body: extractPlainText(c.body) || '',
        createdAt: c.created || null,
      }))
      .sort((a: TargetComment, b: TargetComment) => String(b.createdAt).localeCompare(String(a.createdAt)));
  },

  listTransitions: (ctx, key) => listTransitionsOf(ctx, key),

  async transition(ctx, key, params) {
    const jira = await openJiraSession(ctx);
    const available = await listTransitionsOf(ctx, key);
    const chosen = available.find((t) => t.id === params.transitionId);
    if (!chosen) throw new Error('That status change is no longer available for this ticket. Refresh and try again.');

    const payload = buildFieldPayload(jira, chosen.fields as FieldDescriptor[], params.fields || {});
    const body: Record<string, unknown> = { transition: { id: chosen.id } };
    if (Object.keys(payload.values).length) body.fields = payload.values;
    if (params.comment?.trim()) {
      body.update = { comment: [{ add: { body: toRichText(jira.flavor, params.comment.trim().slice(0, 30000)) } }] };
    }

    const res = await jira.fetch(jira.api(`/issue/${enc(key)}/transitions`), {
      method: 'POST',
      headers: jira.headers(true),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await jiraError(res, 'status change');
    return { status: await fetchIssueStatus(jira, key).catch(() => chosen.toStatus) };
  },

  async listLinkTypes(ctx): Promise<TargetLinkType[]> {
    const jira = await openJiraSession(ctx);
    const res = await jira.fetch(jira.api('/issueLinkType'), { headers: jira.headers() });
    if (!res.ok) throw await jiraError(res, 'link type lookup');
    const json: any = await res.json();
    return (json.issueLinkTypes || []).map((t: any) => ({
      id: String(t.id),
      name: String(t.name),
      inward: String(t.inward || ''),
      outward: String(t.outward || ''),
    }));
  },

  async linkIssue(ctx, params) {
    const jira = await openJiraSession(ctx);
    // The outward issue shows the outward phrase ("duplicates"), so the new ticket is the outward side
    const res = await jira.fetch(jira.api('/issueLink'), {
      method: 'POST',
      headers: jira.headers(true),
      body: JSON.stringify({
        type: { name: params.linkType },
        inwardIssue: { key: params.existingKey },
        outwardIssue: { key: params.newKey },
      }),
    });
    if (!res.ok) throw await jiraError(res, 'issue link');
  },

  async addRemoteLink(ctx, key, link) {
    const jira = await openJiraSession(ctx);
    const res = await jira.fetch(jira.api(`/issue/${enc(key)}/remotelink`), {
      method: 'POST',
      headers: jira.headers(true),
      body: JSON.stringify({ object: { url: link.url, title: link.title } }),
    });
    if (!res.ok) throw await jiraError(res, 'remote link');
  },
};
