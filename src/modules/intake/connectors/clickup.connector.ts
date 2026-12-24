import { Priority } from '@prisma/client';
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

const CLICKUP_API = 'https://api.clickup.com/api/v2';
const MAX_PAGES = 20;

function headers(ctx: ConnectorContext, json = false): Record<string, string> {
  if (!ctx.apiKey) throw new Error('ClickUp API token is not configured on this integration.');
  // ClickUp personal tokens are sent as-is (no "Bearer" prefix).
  return { Authorization: ctx.apiKey, Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) };
}

async function clickupGet(ctx: ConnectorContext, path: string): Promise<any> {
  const res = await connectorFetch(`${CLICKUP_API}${path}`, { headers: headers(ctx) });
  if (!res.ok) throw new Error(`ClickUp request failed (${res.status}) for ${path.split('?')[0]}`);
  return res.json();
}

function listIds(ctx: ConnectorContext): string[] {
  const ids = ctx.config.connector?.listIds;
  return Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
}

function mapTask(task: any): NormalizedIntakeItem | null {
  if (!task?.id) return null;
  const tags: string[] = Array.isArray(task.tags) ? task.tags.map((t: any) => String(t.name || '')).filter(Boolean) : [];
  return {
    externalId: String(task.id),
    externalKey: task.custom_id || String(task.id),
    externalUrl: task.url || null,
    title: String(task.name || `ClickUp task ${task.id}`).slice(0, 500),
    description: task.text_content || task.description || null,
    itemType: coerceItemType(tags.join(' '), undefined, 'TASK'),
    priority: coercePriority(task.priority?.priority ?? task.priority?.id),
    rawStatus: task.status?.status || null,
    reporterName: task.creator?.username || null,
    reporterEmail: task.creator?.email ? String(task.creator.email).toLowerCase() : null,
    labels: tags,
    attachments: Array.isArray(task.attachments)
      ? task.attachments.map((a: any) => ({ name: String(a.title || 'attachment'), url: String(a.url || '') })).filter((a: any) => a.url)
      : [],
    sourceCreatedAt: toDateOrNull(task.date_created ? Number(task.date_created) : null),
    sourceUpdatedAt: toDateOrNull(task.date_updated ? Number(task.date_updated) : null),
    raw: task,
  };
}

export const clickupSourceConnector: SourceConnector = {
  async pull(ctx, since) {
    const ids = listIds(ctx);
    if (!ids.length) throw new Error('Add at least one ClickUp list id in the connector settings (connector.listIds).');
    const items: NormalizedIntakeItem[] = [];
    for (const id of ids) {
      const sinceQuery = since ? `&date_updated_gt=${since.getTime()}` : '';
      // The first import takes one page; later syncs read every change since the last one
      for (let page = 0; page < MAX_PAGES; page++) {
        const json = await clickupGet(
          ctx,
          `/list/${encodeURIComponent(id)}/task?include_closed=false&order_by=updated&reverse=true&page=${page}${sinceQuery}`
        );
        const tasks: any[] = json.tasks || [];
        for (const t of tasks) {
          const item = mapTask(t);
          if (item) items.push(item);
        }
        if (!since || json.last_page === true || tasks.length < 100) break;
      }
    }
    return items;
  },

  // ClickUp webhooks only carry the task id, so the full task is fetched.
  async parseWebhook(ctx, payload) {
    const taskId = payload?.task_id;
    if (!taskId || String(payload?.event || '').toLowerCase().includes('deleted')) return [];
    const item = mapTask(await clickupGet(ctx, `/task/${encodeURIComponent(String(taskId))}`));
    return item ? [item] : [];
  },
};

const PRIORITY_TO_CLICKUP: Record<Priority, number> = {
  URGENT: 1,
  HIGH: 2,
  MEDIUM: 3,
  LOW: 4,
};

export const clickupTargetConnector: TargetConnector = {
  // For ClickUp the "project" is a List (sprints are lists inside a Sprint folder), so only lists are offered.
  async listOptions(ctx, kind: TargetOptionKind): Promise<TargetOption[]> {
    if (kind !== 'projects') return [];
    const options: TargetOption[] = [];
    const teams = (await clickupGet(ctx, '/team')).teams || [];
    for (const team of teams.slice(0, 5)) {
      const spaces = (await clickupGet(ctx, `/team/${team.id}/space?archived=false`)).spaces || [];
      for (const space of spaces.slice(0, 30)) {
        const folderless = (await clickupGet(ctx, `/space/${space.id}/list?archived=false`)).lists || [];
        for (const l of folderless) options.push({ id: String(l.id), name: `${space.name} / ${l.name}` });
        const folders = (await clickupGet(ctx, `/space/${space.id}/folder?archived=false`)).folders || [];
        for (const f of folders) {
          for (const l of f.lists || []) options.push({ id: String(l.id), name: `${space.name} / ${f.name} / ${l.name}` });
        }
      }
    }
    return options;
  },

  async createItem(ctx, req: ConvertRequest): Promise<ConvertResult> {
    const { item, settings } = req;
    if (!settings.projectKey) throw new Error('A ClickUp list is required to convert this item.');
    const description = [
      item.description || '',
      '',
      `Imported from ${item.sourceName}${item.externalKey ? ` (${item.externalKey})` : ''}`,
      req.sourceLink ? `Source: ${req.sourceLink}` : '',
      item.reporterName || item.reporterEmail ? `Reported by: ${[item.reporterName, item.reporterEmail].filter(Boolean).join(' - ')}` : '',
    ]
      .filter((l, i, a) => l || (i > 0 && a[i - 1]))
      .join('\n');

    const tags = Array.from(new Set([...(settings.labels || []), ...(item.labels || [])]));
    const res = await connectorFetch(`${CLICKUP_API}/list/${encodeURIComponent(settings.projectKey)}/task`, {
      method: 'POST',
      headers: headers(ctx, true),
      body: JSON.stringify({
        name: item.title.slice(0, 500),
        markdown_description: description,
        priority: PRIORITY_TO_CLICKUP[item.priority || 'MEDIUM'],
        ...(tags.length ? { tags } : {}),
      }),
    });
    if (!res.ok) throw new Error(`ClickUp task creation failed (${res.status})`);
    const created: any = await res.json();
    return {
      key: String(created.id),
      url: created.url || null,
      status: created.status?.status || null,
      projectKey: settings.projectKey,
      warnings: [],
    };
  },

  async getItemStatus(ctx, key) {
    const task = await clickupGet(ctx, `/task/${encodeURIComponent(key)}`);
    return task.status?.status || null;
  },

  async addComment(ctx, key, text) {
    const res = await connectorFetch(`${CLICKUP_API}/task/${encodeURIComponent(key)}/comment`, {
      method: 'POST',
      headers: headers(ctx, true),
      body: JSON.stringify({ comment_text: text }),
    });
    if (!res.ok) throw new Error(`ClickUp comment failed (${res.status})`);
    const json: any = await res.json();
    return { id: String(json.id || '') };
  },
};
