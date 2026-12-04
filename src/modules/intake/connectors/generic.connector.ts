import {
  ConnectorContext,
  ConvertRequest,
  ConvertResult,
  NormalizedIntakeItem,
  SourceConnector,
  TargetConnector,
} from './connector.types';
import { FieldMapping, applyFieldMapping, assertSafeUrl, connectorFetch, getPath } from './connector.utils';

/**
 * Canonical push/pull format. Any tool (including the custom feedback tool) can send this
 * to the public webhook route, or expose it from a REST endpoint, with no field mapping at all.
 */
export const CANONICAL_MAPPING: FieldMapping = {
  externalId: 'id',
  externalKey: 'key',
  externalUrl: 'url',
  title: 'title',
  description: 'description',
  itemType: 'type',
  priority: 'priority',
  status: 'status',
  reporterName: 'reporter.name',
  reporterEmail: 'reporter.email',
  labels: 'labels',
  attachments: 'attachments',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
};

export interface GenericSourceConfig {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  itemsPath?: string; // where the array lives in the response; default: the response itself
  sinceParam?: string; // query param to send the last sync time (ISO) in
  mapping?: FieldMapping; // default: canonical
}

export interface GenericTargetConfig {
  createUrl: string;
  method?: 'POST' | 'PUT';
  headers?: Record<string, string>;
  bodyTemplate: unknown; // JSON with {{placeholders}}
  keyPath: string; // where the created ticket key/id is in the response
  urlPath?: string;
  statusUrl?: string; // may contain {{key}}
  statusPath?: string;
}

export interface GenericConnectorConfig {
  authType?: 'NONE' | 'BEARER' | 'HEADER' | 'BASIC';
  authHeaderName?: string;
  source?: GenericSourceConfig;
  webhook?: { itemsPath?: string; mapping?: FieldMapping };
  target?: GenericTargetConfig;
}

function connectorConfig(ctx: ConnectorContext): GenericConnectorConfig {
  return ((ctx.config.connector as GenericConnectorConfig) || {}) as GenericConnectorConfig;
}

function authHeaders(ctx: ConnectorContext, cfg: GenericConnectorConfig): Record<string, string> {
  const type = cfg.authType || 'BEARER';
  if (type === 'NONE' || !ctx.apiKey) return {};
  if (type === 'HEADER') return { [cfg.authHeaderName || 'X-API-Key']: ctx.apiKey };
  if (type === 'BASIC') {
    return { Authorization: `Basic ${Buffer.from(`${ctx.config.apiEmail || ''}:${ctx.apiKey}`).toString('base64')}` };
  }
  return { Authorization: `Bearer ${ctx.apiKey}` };
}

function extractItems(payload: any, itemsPath?: string): any[] {
  const root = itemsPath ? getPath(payload, itemsPath) : payload;
  if (Array.isArray(root)) return root;
  if (root && typeof root === 'object') {
    if (Array.isArray(root.items)) return root.items;
    return [root];
  }
  return [];
}

export function mapItems(rows: any[], mapping: FieldMapping): NormalizedIntakeItem[] {
  return rows.map((r) => applyFieldMapping(r, mapping)).filter(Boolean) as NormalizedIntakeItem[];
}

export const genericSourceConnector: SourceConnector = {
  async pull(ctx, since) {
    const cfg = connectorConfig(ctx);
    const src = cfg.source;
    if (!src?.url) throw new Error('Generic REST source is not configured (connector.source.url is missing).');
    const url = await assertSafeUrl(src.url);
    for (const [k, v] of Object.entries(src.query || {})) url.searchParams.set(k, v);
    if (since && src.sinceParam) url.searchParams.set(src.sinceParam, since.toISOString());

    const method = src.method || 'GET';
    const res = await connectorFetch(url.toString(), {
      method,
      headers: {
        Accept: 'application/json',
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        ...(src.headers || {}),
        ...authHeaders(ctx, cfg),
      },
      body: method === 'POST' && src.body ? JSON.stringify(src.body) : undefined,
      redirect: 'manual',
    });
    if (!res.ok) throw new Error(`Source endpoint returned HTTP ${res.status}`);
    const json = await res.json().catch(() => {
      throw new Error('Source endpoint did not return JSON.');
    });
    return mapItems(extractItems(json, src.itemsPath), src.mapping || CANONICAL_MAPPING);
  },

  parseWebhook(ctx, payload) {
    const cfg = connectorConfig(ctx);
    return mapItems(extractItems(payload, cfg.webhook?.itemsPath), cfg.webhook?.mapping || CANONICAL_MAPPING);
  },

  attachmentHeaders(ctx, url) {
    // Only send the tool's credentials to the tool's own host
    const cfg = connectorConfig(ctx);
    try {
      if (!cfg.source?.url || new URL(url).origin !== new URL(cfg.source.url).origin) return {};
      return authHeaders(ctx, cfg);
    } catch {
      return {};
    }
  },
};

function renderTemplate(node: unknown, vars: Record<string, unknown>): unknown {
  if (typeof node === 'string') {
    const whole = /^\{\{\s*(\w+)\s*\}\}$/.exec(node);
    if (whole) return vars[whole[1]] ?? '';
    return node.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, name) => String(vars[name] ?? ''));
  }
  if (Array.isArray(node)) return node.map((n) => renderTemplate(n, vars));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node as object).map(([k, v]) => [k, renderTemplate(v, vars)]));
  }
  return node;
}

export const genericTargetConnector: TargetConnector = {
  async listOptions() {
    return []; // Generic targets are fully described by their body template.
  },

  async createItem(ctx, req: ConvertRequest): Promise<ConvertResult> {
    const cfg = connectorConfig(ctx);
    const tgt = cfg.target;
    if (!tgt?.createUrl) throw new Error('Generic REST target is not configured (connector.target.createUrl is missing).');
    const url = await assertSafeUrl(tgt.createUrl);

    const { item, settings } = req;
    const vars: Record<string, unknown> = {
      title: item.title,
      description: item.description || '',
      itemType: item.itemType || 'TASK',
      priority: item.priority || 'MEDIUM',
      labels: item.labels || [],
      sourceName: item.sourceName,
      sourceKey: item.externalKey || item.externalId,
      sourceLink: req.sourceLink || '',
      reporterName: item.reporterName || '',
      reporterEmail: item.reporterEmail || '',
      projectKey: settings.projectKey || '',
      issueType: settings.issueType || '',
    };

    const res = await connectorFetch(url.toString(), {
      method: tgt.method || 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(tgt.headers || {}), ...authHeaders(ctx, cfg) },
      body: JSON.stringify(renderTemplate(tgt.bodyTemplate, vars)),
      redirect: 'manual',
    });
    if (!res.ok) throw new Error(`Target endpoint returned HTTP ${res.status}`);
    const json = await res.json().catch(() => ({}));
    const key = getPath(json, tgt.keyPath);
    if (key === undefined || key === null || key === '') {
      throw new Error(`Target created the item but the response had no value at "${tgt.keyPath}".`);
    }
    const created = getPath(json, tgt.urlPath);
    return {
      key: String(key),
      url: created ? String(created) : null,
      status: tgt.statusPath ? getPath(json, tgt.statusPath) ?? null : null,
      projectKey: settings.projectKey || null,
      warnings: [],
    };
  },

  async getItemStatus(ctx, key) {
    const cfg = connectorConfig(ctx);
    const tgt = cfg.target;
    if (!tgt?.statusUrl || !tgt.statusPath) return null;
    const url = await assertSafeUrl(tgt.statusUrl.replace(/\{\{\s*key\s*\}\}/g, encodeURIComponent(key)));
    const res = await connectorFetch(url.toString(), {
      headers: { Accept: 'application/json', ...(tgt.headers || {}), ...authHeaders(ctx, cfg) },
      redirect: 'manual',
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const status = getPath(json, tgt.statusPath);
    return status ? String(status) : null;
  },
};
