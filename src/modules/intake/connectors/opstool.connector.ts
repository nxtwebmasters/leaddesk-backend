import { ConnectorContext, NormalizedIntakeItem, SourceConnector } from './connector.types';
import { assertSafeUrl, connectorFetch } from './connector.utils';
import { mapOpsToolTicket, matchesOpsToolAssignee } from './opstool-mapper';

export const DEFAULT_OPSTOOL_BASE_URL = 'https://opstool.aivarevolution.com/api/v1';
const MAX_PAGES = 20;
const PER_PAGE = 100;

export interface OpsToolFilterConfig {
  state?: 'open' | 'closed' | 'all';
  types?: string | string[];
  clients?: string | string[];
  product?: string;
  priorities?: string | string[];
  assignees?: string | string[];
}

export function resolveOpsToolBaseUrl(ctx: ConnectorContext): string {
  const raw = String(ctx.config.baseApiUrl || DEFAULT_OPSTOOL_BASE_URL).trim();
  return raw.replace(/\/+$/, '');
}

function authHeaders(ctx: ConnectorContext): Record<string, string> {
  if (!ctx.apiKey) throw new Error('OpsTool API key (aiva_ops_...) is required.');
  return {
    Authorization: `Bearer ${ctx.apiKey}`,
    Accept: 'application/json',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 2000;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 15_000);
  const dateMs = Date.parse(header) - Date.now();
  if (Number.isFinite(dateMs) && dateMs > 0) return Math.min(dateMs, 15_000);
  return 2000;
}

async function opstoolError(res: Response, action: string): Promise<Error> {
  let detail = '';
  try {
    const json: any = await res.json();
    detail = json?.error?.message || json?.message || '';
  } catch {
    // ignore non-JSON body
  }
  return new Error(`OpsTool ${action} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
}

/** Fetches from OpsTool with a single bounded 429 Retry-After retry and light rate-limit pacing. */
async function opstoolFetch(url: string, headers: Record<string, string>, timeoutMs = 20_000): Promise<Response> {
  let res = await connectorFetch(url, { headers, redirect: 'manual' }, timeoutMs);
  if (res.status === 429) {
    await sleep(parseRetryAfterMs(res.headers.get('retry-after')));
    res = await connectorFetch(url, { headers, redirect: 'manual' }, timeoutMs);
  }
  const remaining = Number(res.headers.get('x-ratelimit-remaining'));
  if (Number.isFinite(remaining) && remaining <= 5) {
    await sleep(600);
  }
  return res;
}

function csvParam(value?: string | string[]): string {
  if (!value) return '';
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean).join(',');
  return String(value)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .join(',');
}

/** Verifies an OpsTool API key via GET /api/v1/ and returns owner, scopes and expiry info. */
export async function testOpsToolConnection(ctx: ConnectorContext): Promise<{
  ok: boolean;
  identity?: string;
  message: string;
}> {
  const baseUrl = resolveOpsToolBaseUrl(ctx);
  await assertSafeUrl(baseUrl);
  const headers = authHeaders(ctx);
  const res = await opstoolFetch(`${baseUrl}/`, headers, 12_000);
  if (!res.ok) throw await opstoolError(res, 'authentication');
  const json: any = await res.json().catch(() => ({}));
  const info = json?.data ?? json ?? {};
  const owner =
    info.owner?.name ||
    info.owner?.email ||
    info.user?.name ||
    info.user?.email ||
    info.name ||
    info.email ||
    'API key';
  const expires = info.expires_at || info.expiry || null;
  const expText = expires ? ` (expires ${String(expires).slice(0, 10)})` : '';
  return {
    ok: true,
    identity: String(owner),
    message: `Connected to OpsTool as ${owner}${expText}`,
  };
}

export const opstoolSourceConnector: SourceConnector = {
  async pull(ctx, since): Promise<NormalizedIntakeItem[]> {
    const baseUrl = resolveOpsToolBaseUrl(ctx);
    const baseParsed = await assertSafeUrl(baseUrl);
    const headers = authHeaders(ctx);
    const filters = ((ctx.config.connector as any)?.opstool || {}) as OpsToolFilterConfig;

    const state = filters.state || 'open';
    const types = csvParam(filters.types);
    const clients = csvParam(filters.clients);
    const priorities = csvParam(filters.priorities);
    const product = filters.product ? String(filters.product).trim() : '';

    const results: NormalizedIntakeItem[] = [];
    let page: number | null = 1;
    let pagesFetched = 0;

    while (page && pagesFetched < MAX_PAGES) {
      const listUrl = new URL(`${baseUrl}/tickets`);
      listUrl.searchParams.set('state', state);
      listUrl.searchParams.set('page', String(page));
      listUrl.searchParams.set('per_page', String(PER_PAGE));
      if (types) listUrl.searchParams.set('type', types);
      if (clients) listUrl.searchParams.set('client', clients);
      if (priorities) listUrl.searchParams.set('priority', priorities);
      if (product) listUrl.searchParams.set('product', product);
      if (since) listUrl.searchParams.set('updated_since', since.toISOString());

      const listRes = await opstoolFetch(listUrl.toString(), headers);
      if (!listRes.ok) throw await opstoolError(listRes, 'ticket list');
      const body: any = await listRes.json().catch(() => {
        throw new Error('OpsTool did not return valid JSON.');
      });

      const rows: any[] = Array.isArray(body?.data) ? body.data : [];
      for (const row of rows) {
        if (filters.assignees && !matchesOpsToolAssignee(row, filters.assignees)) continue;
        let full = row;
        const detailUrl = resolveDetailUrl(baseUrl, baseParsed.origin, row);
        if (detailUrl) {
          try {
            const detailRes = await opstoolFetch(detailUrl, headers);
            if (detailRes.ok) {
              const detailJson: any = await detailRes.json().catch(() => null);
              if (detailJson?.data && typeof detailJson.data === 'object') {
                full = detailJson.data;
              }
            }
          } catch {
            // Fall back to list payload so one failing detail call does not abort the whole sync
          }
        }
        const mapped = mapOpsToolTicket(full);
        if (mapped) results.push(mapped);
      }

      pagesFetched++;
      page = body?.has_more && body?.next_page ? Number(body.next_page) : null;
    }

    return results;
  },

  parseWebhook(): NormalizedIntakeItem[] {
    // OpsTool Tickets API is read-only pull.
    return [];
  },

  attachmentHeaders(ctx, url): Record<string, string> {
    if (!ctx.apiKey) return {};
    try {
      const baseOrigin = new URL(resolveOpsToolBaseUrl(ctx)).origin;
      if (new URL(url).origin !== baseOrigin) return {};
      return { Authorization: `Bearer ${ctx.apiKey}` };
    } catch {
      return {};
    }
  },
};

function resolveDetailUrl(baseUrl: string, baseOrigin: string, row: any): string | null {
  if (typeof row?.api_url === 'string' && row.api_url.trim()) {
    try {
      const parsed = new URL(row.api_url.trim());
      if (parsed.origin === baseOrigin) return parsed.toString();
    } catch {
      // fall through to ref/id
    }
  }
  const ref = row?.ref || row?.id;
  return ref ? `${baseUrl}/tickets/${encodeURIComponent(String(ref))}` : null;
}
