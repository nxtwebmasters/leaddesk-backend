// ai_generated_code: Linear GraphQL source/target connector for bi-directional intake sync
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
import { coerceItemType, coercePriority, connectorFetch, toDateOrNull } from './connector.utils';

const MAX_PAGES = 20;

async function linearQuery(ctx: ConnectorContext, query: string, variables?: Record<string, unknown>) {
  if (!ctx.apiKey) throw new Error('Linear API key is not configured on this integration.');
  const res = await connectorFetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { Authorization: ctx.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Linear request failed (${res.status})`);
  const json: any = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0]?.message || 'Linear GraphQL error');
  return json.data;
}

function mapIssue(issue: any): NormalizedIntakeItem | null {
  if (!issue?.id) return null;
  const labels = (issue.labels?.nodes || []).map((l: any) => String(l.name || '')).filter(Boolean);
  return {
    externalId: String(issue.id),
    externalKey: issue.identifier || null,
    externalUrl: issue.url || null,
    title: String(issue.title || 'Linear issue').slice(0, 500),
    description: issue.description || null,
    itemType: coerceItemType(labels.join(' '), undefined, 'TASK'),
    priority: coercePriority(issue.priority),
    rawStatus: issue.state?.name || null,
    reporterName: issue.creator?.name || null,
    reporterEmail: issue.creator?.email || null,
    labels,
    sourceCreatedAt: toDateOrNull(issue.createdAt),
    sourceUpdatedAt: toDateOrNull(issue.updatedAt),
    raw: issue,
  };
}

export const linearSourceConnector: SourceConnector = {
  async pull(ctx, since) {
    // The first import takes the newest 50 of the last 30 days; later syncs read every change since the last one
    const from = since || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const issues: any[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: any = await linearQuery(
        ctx,
        `query($since: DateTimeOrDuration, $after: String) {
          issues(first: 50, after: $after, orderBy: updatedAt, filter: { updatedAt: { gte: $since } }) {
            nodes { id identifier title description url priority createdAt updatedAt state { name } creator { name email } labels { nodes { name } } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { since: from.toISOString(), after }
      );
      issues.push(...(data?.issues?.nodes || []));
      if (!since || !data?.issues?.pageInfo?.hasNextPage) break;
      after = data.issues.pageInfo.endCursor;
    }
    return issues.map(mapIssue).filter(Boolean) as NormalizedIntakeItem[];
  },
  async parseWebhook(_ctx, payload) {
    const item = mapIssue(payload?.data || payload);
    return item ? [item] : [];
  },
};

export const linearTargetConnector: TargetConnector = {
  async listOptions(ctx, kind: TargetOptionKind): Promise<TargetOption[]> {
    if (kind !== 'projects') return [];
    const data = await linearQuery(ctx, `query { teams { nodes { id name key } } }`);
    return (data?.teams?.nodes || []).map((t: any) => ({ id: t.id, name: `${t.key} / ${t.name}` }));
  },
  async createItem(ctx, req: ConvertRequest): Promise<ConvertResult> {
    if (!req.settings.projectKey) throw new Error('A Linear team is required to convert this item.');
    const data = await linearQuery(
      ctx,
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url state { name } } } }`,
      {
        input: {
          teamId: req.settings.projectKey,
          title: req.item.title,
          description: [req.item.description || '', req.sourceLink ? `Source: ${req.sourceLink}` : ''].filter(Boolean).join('\n\n'),
        },
      }
    );
    const issue = data?.issueCreate?.issue;
    if (!issue) throw new Error('Linear issue creation failed');
    return { key: issue.identifier, url: issue.url || null, status: issue.state?.name || null, projectKey: req.settings.projectKey, warnings: [] };
  },
  async getItemStatus(ctx, key) {
    const data = await linearQuery(
      ctx,
      `query($id: String!) { issue(id: $id) { state { name } } }`,
      { id: key }
    ).catch(async () => {
      return linearQuery(ctx, `query { issues(filter: { number: { eq: ${Number(String(key).replace(/\D/g, '')) || 0} } }, first: 1) { nodes { state { name } } } }`);
    });
    return data?.issue?.state?.name || data?.issues?.nodes?.[0]?.state?.name || null;
  },
  async addComment(ctx, key, text) {
    const data = await linearQuery(
      ctx,
      `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }`,
      { input: { issueId: key, body: text } }
    );
    return { id: String(data?.commentCreate?.comment?.id || '') };
  },
};
