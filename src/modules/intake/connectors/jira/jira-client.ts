import { ConnectorContext } from '../connector.types';
import { connectorFetch } from '../connector.utils';
import { JiraFlavor, apiPrefix, flavorFromBaseUrl, flavorFromServerInfo, flavorOverride } from './jira-flavor';

export function jiraBaseUrl(ctx: ConnectorContext): string {
  const baseUrl = String(ctx.config.baseApiUrl || '').replace(/\/$/, '');
  if (!baseUrl) throw new Error('Jira Base Site URL is required (e.g. https://company.atlassian.net).');
  return baseUrl;
}

export function jiraHeaders(ctx: ConnectorContext, json = false): Record<string, string> {
  if (!ctx.apiKey) throw new Error('Jira API token is not configured on this integration.');
  const auth = ctx.config.apiEmail
    ? `Basic ${Buffer.from(`${ctx.config.apiEmail}:${ctx.apiKey}`).toString('base64')}`
    : `Bearer ${ctx.apiKey}`;
  return { Authorization: auth, Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) };
}

export async function jiraError(res: Response, action: string): Promise<Error> {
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

/** fetch for Jira that waits and retries once when Jira rate limits the request (429 + Retry-After). */
export async function jiraFetch(url: string, init: RequestInit = {}, timeoutMs?: number): Promise<Response> {
  const res = await connectorFetch(url, init, timeoutMs);
  if (res.status !== 429) return res;
  const waitSeconds = Math.min(Math.max(Number(res.headers.get('retry-after')) || 2, 1), 10);
  await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
  return connectorFetch(url, init, timeoutMs);
}

const FLAVOR_TTL_MS = 60 * 60 * 1000;
const flavorCache = new Map<string, { flavor: JiraFlavor; at: number }>();

export interface JiraServerInfo {
  flavor: JiraFlavor;
  version: string | null;
}

/** Detects Cloud vs Data Center: config override, then serverInfo, then the host name. */
export async function detectFlavor(ctx: ConnectorContext): Promise<JiraFlavor> {
  const forced = flavorOverride(ctx.config.jiraDeployment);
  if (forced) return forced;

  const baseUrl = jiraBaseUrl(ctx);
  const cacheKey = `${ctx.integration.id}|${baseUrl}`;
  const cached = flavorCache.get(cacheKey);
  if (cached && Date.now() - cached.at < FLAVOR_TTL_MS) return cached.flavor;

  let flavor: JiraFlavor | null = null;
  try {
    const res = await jiraFetch(`${baseUrl}/rest/api/2/serverInfo`, { headers: jiraHeaders(ctx) }, 8000);
    if (res.ok) flavor = flavorFromServerInfo(((await res.json()) as any)?.deploymentType);
  } catch {
    // fall back to the host name below
  }
  const resolved = flavor ?? flavorFromBaseUrl(baseUrl);
  flavorCache.set(cacheKey, { flavor: resolved, at: Date.now() });
  return resolved;
}

/** Used by the connection test: reports the detected deployment and Jira version. */
export async function readServerInfo(ctx: ConnectorContext): Promise<JiraServerInfo> {
  const flavor = await detectFlavor(ctx);
  let version: string | null = null;
  try {
    const res = await jiraFetch(`${jiraBaseUrl(ctx)}/rest/api/2/serverInfo`, { headers: jiraHeaders(ctx) }, 8000);
    if (res.ok) version = String(((await res.json()) as any)?.version || '') || null;
  } catch {
    // version is informational only
  }
  return { flavor, version };
}

/** Everything a Jira call needs once the deployment is known. */
export interface JiraSession {
  ctx: ConnectorContext;
  flavor: JiraFlavor;
  base: string;
  /** Full URL for a core REST path, e.g. api('/issue') */
  api(path: string): string;
  /** Full URL for an agile REST path, e.g. agile('/sprint/1') */
  agile(path: string): string;
  headers(json?: boolean): Record<string, string>;
  fetch(url: string, init?: RequestInit, timeoutMs?: number): Promise<Response>;
}

export async function openJiraSession(ctx: ConnectorContext): Promise<JiraSession> {
  const flavor = await detectFlavor(ctx);
  const base = jiraBaseUrl(ctx);
  return {
    ctx,
    flavor,
    base,
    api: (path) => `${base}${apiPrefix(flavor)}${path}`,
    agile: (path) => `${base}/rest/agile/1.0${path}`,
    headers: (json = false) => jiraHeaders(ctx, json),
    fetch: jiraFetch,
  };
}
