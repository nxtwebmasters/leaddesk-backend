// ai_generated_code: GitHub Issues source/target connector for bi-directional intake sync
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

const MAX_PAGES = 10;

function headers(ctx: ConnectorContext): Record<string, string> {
  if (!ctx.apiKey) throw new Error('GitHub token is not configured on this integration.');
  return {
    Authorization: `Bearer ${ctx.apiKey}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'NxtWorkSuite',
  };
}

function repo(ctx: ConnectorContext): string {
  const value = ctx.config.connector?.repository || ctx.integration.externalOrg;
  if (!value) throw new Error('Configure connector.repository as owner/repo for GitHub Issues.');
  return String(value);
}

function mapIssue(issue: any): NormalizedIntakeItem | null {
  if (!issue?.id || issue.pull_request) return null;
  const labels = Array.isArray(issue.labels) ? issue.labels.map((l: any) => String(l.name || l)).filter(Boolean) : [];
  return {
    externalId: String(issue.id),
    externalKey: `#${issue.number}`,
    externalUrl: issue.html_url || null,
    title: String(issue.title || `Issue ${issue.number}`).slice(0, 500),
    description: issue.body || null,
    itemType: coerceItemType(labels.join(' '), undefined, 'TASK'),
    priority: coercePriority(labels.find((l: string) => /p[0-4]|urgent|high|low/i.test(l))),
    rawStatus: issue.state || null,
    reporterName: issue.user?.login || null,
    reporterEmail: null,
    labels,
    sourceCreatedAt: toDateOrNull(issue.created_at),
    sourceUpdatedAt: toDateOrNull(issue.updated_at),
    raw: issue,
  };
}

export const githubIssuesSourceConnector: SourceConnector = {
  async pull(ctx, since) {
    // The first import takes the newest 50; later syncs read every change since the last one, oldest first
    const query = since
      ? `state=all&per_page=100&sort=updated&direction=asc&since=${encodeURIComponent(since.toISOString())}`
      : 'state=all&per_page=50';
    const issues: any[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await connectorFetch(`https://api.github.com/repos/${repo(ctx)}/issues?${query}&page=${page}`, {
        headers: headers(ctx),
      });
      if (!res.ok) throw new Error(`GitHub Issues pull failed (${res.status})`);
      const json: any = await res.json();
      const rows = Array.isArray(json) ? json : [];
      issues.push(...rows);
      if (!since || rows.length < 100) break;
    }
    return issues.map(mapIssue).filter(Boolean) as NormalizedIntakeItem[];
  },
  async parseWebhook(_ctx, payload) {
    const item = mapIssue(payload?.issue);
    return item ? [item] : [];
  },
};

export const githubIssuesTargetConnector: TargetConnector = {
  async listOptions(ctx, kind: TargetOptionKind): Promise<TargetOption[]> {
    if (kind !== 'projects') return [];
    return [{ id: repo(ctx), name: repo(ctx) }];
  },
  async createItem(ctx, req: ConvertRequest): Promise<ConvertResult> {
    const targetRepo = req.settings.projectKey || repo(ctx);
    const res = await connectorFetch(`https://api.github.com/repos/${targetRepo}/issues`, {
      method: 'POST',
      headers: { ...headers(ctx), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: req.item.title,
        body: [req.item.description || '', req.sourceLink ? `Source: ${req.sourceLink}` : ''].filter(Boolean).join('\n\n'),
        labels: req.settings.labels || req.item.labels || [],
      }),
    });
    if (!res.ok) throw new Error(`GitHub issue creation failed (${res.status})`);
    const created: any = await res.json();
    return { key: `#${created.number}`, url: created.html_url || null, status: created.state || null, projectKey: targetRepo, warnings: [] };
  },
  async getItemStatus(ctx, key) {
    const number = String(key).replace('#', '');
    const res = await connectorFetch(`https://api.github.com/repos/${repo(ctx)}/issues/${number}`, { headers: headers(ctx) });
    if (!res.ok) return null;
    const json: any = await res.json();
    return json.state || null;
  },
  async addComment(ctx, key, text) {
    const number = String(key).replace('#', '');
    const res = await connectorFetch(`https://api.github.com/repos/${repo(ctx)}/issues/${number}/comments`, {
      method: 'POST',
      headers: { ...headers(ctx), 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: text }),
    });
    if (!res.ok) throw new Error(`GitHub comment failed (${res.status})`);
    const json: any = await res.json();
    return { id: String(json.id) };
  },
};
