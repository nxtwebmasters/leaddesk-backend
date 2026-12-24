import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { encryptSensitiveValue, revealSensitiveValue as revealSecretSafe } from '../../common/crypto';
import { safeFetch } from '../../common/security/ssrf';
import {
  CreateIntegrationInput,
  UpdateIntegrationInput,
  PrWatchdogStats,
  resolveBitbucketBaseUrl,
} from './integrations.types';
import { GithubWatchdogService } from './github-watchdog.service';
import { PrFollowUpLifecycleService } from './pr-followup-lifecycle.service';
import { JiraLinearSyncService } from './jira-linear-sync.service';
import { SlackTeamsService } from './slack-teams.service';
import { IntakeIngestService, canIngest } from '../intake/intake-ingest.service';
import { IntakeStatusSyncService } from '../intake/intake-status-sync.service';
import { AuditService } from '../compliance/audit.service';
import { buildConnectorContext, connectorFetch } from '../intake/connectors/connector.utils';
import { getSourceConnector } from '../intake/connectors';
import { readServerInfo } from '../intake/connectors/jira/jira-client';
import { testOpsToolConnection } from '../intake/connectors/opstool.connector';

function sanitizeIntegration(item: any, hostUrl: string) {
  const { apiKey, webhookSecret, ...rest } = item;
  return {
    ...rest,
    hasApiKey: !!apiKey,
    hasWebhookSecret: Boolean(webhookSecret),
    webhookUrl: `${hostUrl}/api/v1/integrations/webhooks/${item.provider.toLowerCase()}/${item.id}`,
  };
}

function verifyHmacHex(rawBody: string | Buffer, sigHex: string, secret: string): boolean {
  try {
    const cleanHex = sigHex.includes('=') ? sigHex.split('=')[1] : sigHex;
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(cleanHex, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

async function fetchExternal(url: string, init: RequestInit, providerLabel: string): Promise<globalThis.Response> {
  try {
    // ai_generated_code: Enforce SSRF checks and timeout on all external integration HTTP requests
    return await safeFetch(url, init, { timeoutMs: 20000 });
  } catch (err: any) {
    const cause = err?.cause;
    const detailParts = [cause?.code, cause?.message].filter(Boolean);
    const detail = detailParts.length ? detailParts.join(': ') : err?.message || 'Unknown network error';
    let target = url;
    try {
      target = new URL(url).origin;
    } catch {
      // Keep original string if URL parsing fails
    }
    throw new Error(`${providerLabel} connection failed reaching ${target} (${detail})`);
  }
}

export class IntegrationsService {
  // ai_generated_code: encrypt webhook secrets saved as plaintext by earlier releases; safe to run on every start
  public static async encryptStoredWebhookSecrets(): Promise<number> {
    const rows = await prisma.integration.findMany({
      where: { webhookSecret: { not: null }, NOT: { webhookSecret: { startsWith: 'v1:' } } },
      select: { id: true, webhookSecret: true },
    });
    let encrypted = 0;
    for (const row of rows) {
      const plain = revealSecretSafe(row.webhookSecret);
      if (!plain) continue;
      const result = await prisma.integration.updateMany({
        where: { id: row.id, webhookSecret: row.webhookSecret },
        data: { webhookSecret: encryptSensitiveValue(plain) },
      });
      encrypted += result.count;
    }
    return encrypted;
  }

  /**
   * List all configured integrations for organization (masks stored API keys)
   */
  public static async listIntegrations(orgId: string, hostUrl = 'http://localhost:4000') {
    const integrations = await prisma.integration.findMany({
      where: { orgId },
      include: {
        workspace: {
          select: { id: true, name: true, slug: true },
        },
        _count: {
          select: {
            pullRequests: true,
            events: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return integrations.map((item) => sanitizeIntegration(item, hostUrl));
  }

  /**
   * Get single integration (masks stored API keys)
   */
  public static async getIntegration(orgId: string, id: string, hostUrl = 'http://localhost:4000') {
    const integration = await prisma.integration.findFirst({
      where: { id, orgId },
      include: {
        workspace: true,
      },
    });

    if (!integration) throw new Error('Integration not found');

    return sanitizeIntegration(integration, hostUrl);
  }

  /**
   * Create a new toolchain integration
   */
  public static async createIntegration(
    orgId: string,
    input: CreateIntegrationInput,
    hostUrl = 'http://localhost:4000'
  ) {
    const webhookSecret = input.webhookSecret || `whsec_${crypto.randomBytes(20).toString('hex')}`;
    const encryptedApiKey = input.apiKey ? encryptSensitiveValue(input.apiKey) : null;

    const integration = await prisma.integration.create({
      data: {
        orgId,
        provider: input.provider,
        name: input.name,
        webhookSecret: encryptSensitiveValue(webhookSecret),
        apiKey: encryptedApiKey,
        externalOrg: input.externalOrg || null,
        workspaceId: input.workspaceId || null,
        config: input.config || { prSlaHours: 24, autoFollowUpOnStall: true, autoSync: true },
      },
    });

    await AuditService.logSafe({
      orgId,
      action: 'INTEGRATION_CREATED',
      entityType: 'Integration',
      entityId: integration.id,
      payload: { provider: integration.provider, name: integration.name },
    });
    // The secret is returned once, when it is created or changed
    return { ...sanitizeIntegration(integration, hostUrl), webhookSecret };
  }

  /**
   * Update integration settings
   */
  public static async updateIntegration(
    orgId: string,
    id: string,
    input: UpdateIntegrationInput,
    hostUrl = 'http://localhost:4000',
    targetOrgId?: string
  ) {
    const existing = await prisma.integration.findFirst({ where: { id, orgId } });
    if (!existing) throw new Error('Integration not found');

    let nextApiKey = existing.apiKey;
    if (input.apiKey !== undefined) {
      if (input.apiKey === null) nextApiKey = null;
      else if (input.apiKey.trim()) nextApiKey = encryptSensitiveValue(input.apiKey.trim());
    }

    // A blank or missing secret keeps the stored one; inbound webhooks need a secret to be accepted
    const nextWebhookSecret = input.webhookSecret?.trim() || null;

    // ai_generated_code: tasks stay in their organization, so moving the integration ends their sync
    if (targetOrgId && targetOrgId !== existing.orgId) {
      await prisma.task.updateMany({ where: { integrationId: id }, data: { integrationId: null } });
    }

    const updated = await prisma.integration.update({
      where: { id },
      data: {
        orgId: targetOrgId ?? existing.orgId,
        name: input.name ?? existing.name,
        isEnabled: input.isEnabled ?? existing.isEnabled,
        webhookSecret: nextWebhookSecret ? encryptSensitiveValue(nextWebhookSecret) : existing.webhookSecret,
        apiKey: nextApiKey,
        externalOrg: input.externalOrg !== undefined ? input.externalOrg : existing.externalOrg,
        workspaceId: input.workspaceId !== undefined ? input.workspaceId : existing.workspaceId,
        config: input.config ? { ...((existing.config as any) || {}), ...input.config } : existing.config,
      },
    });

    await AuditService.logSafe({
      orgId,
      action: 'INTEGRATION_UPDATED',
      entityType: 'Integration',
      entityId: updated.id,
      payload: { provider: updated.provider, name: updated.name },
    });
    return {
      ...sanitizeIntegration(updated, hostUrl),
      ...(nextWebhookSecret ? { webhookSecret: nextWebhookSecret } : {}),
    };
  }

  /**
   * Delete an integration
   */
  public static async deleteIntegration(orgId: string, id: string) {
    const existing = await prisma.integration.findFirst({ where: { id, orgId } });
    if (!existing) throw new Error('Integration not found');

    const deleted = await prisma.integration.delete({ where: { id } });
    await AuditService.logSafe({
      orgId,
      action: 'INTEGRATION_DELETED',
      entityType: 'Integration',
      entityId: id,
      payload: { provider: existing.provider, name: existing.name },
    });
    return deleted;
  }

  /**
   * Live Connection Verification against External Provider APIs / Webhooks
   */
  public static async testConnection(orgId: string, id: string): Promise<{
    ok: boolean;
    identity?: string;
    message: string;
  }> {
    const integration = await prisma.integration.findFirst({ where: { id, orgId } });
    if (!integration) throw new Error('Integration not found');

    const apiKey = revealSecretSafe(integration.apiKey);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      if (!apiKey) throw new Error('GitHub Personal Access Token (API Key) is required to test API sync.');
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const res = await fetchExternal(`${apiBase}/user`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Nxt Work Suite-Watchdog/1.0',
        },
      }, 'GitHub');
      if (!res.ok) throw new Error(`GitHub authentication failed (HTTP ${res.status})`);
      const user: any = await res.json();
      return { ok: true, identity: user.login, message: `Connected to GitHub as @${user.login}` };
    }

    if (integration.provider === 'GITLAB') {
      if (!apiKey) throw new Error('GitLab Personal Access Token is required to test API sync.');
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await fetchExternal(`${baseUrl}/api/v4/user`, {
        headers: { 'PRIVATE-TOKEN': apiKey },
      }, 'GitLab');
      if (!res.ok) throw new Error(`GitLab authentication failed (HTTP ${res.status})`);
      const user: any = await res.json();
      return { ok: true, identity: user.username, message: `Connected to GitLab as @${user.username}` };
    }

    if (integration.provider === 'BITBUCKET') {
      if (!apiKey) throw new Error('Bitbucket App Password / Access Token is required to test API sync.');
      const { baseUrl, isCloud } = resolveBitbucketBaseUrl(config.baseApiUrl);
      const authHeader = config.apiEmail
        ? `Basic ${Buffer.from(`${config.apiEmail}:${apiKey}`).toString('base64')}`
        : `Bearer ${apiKey}`;
      const bbHeaders = { Authorization: authHeader, Accept: 'application/json' };
      const testPath = isCloud
        ? `${baseUrl}/user`
        : `${baseUrl}/rest/api/1.0/application-properties`;
      const res = await fetchExternal(testPath, { headers: bbHeaders }, 'Bitbucket');

      if (!res.ok) {
        // Scoped Atlassian API tokens (without Account:Read) and Workspace/Repo Access Tokens
        // cannot access /2.0/user; fall back to testing the configured repository PRs or workspace.
        let errorRes = res;
        if (isCloud && (res.status === 403 || (!config.apiEmail && res.status === 401))) {
          const repos: string[] = Array.isArray(config.repositories) ? config.repositories.filter(Boolean) : [];
          const fallbackTarget = repos[0]
            ? `${baseUrl}/repositories/${repos[0]}/pullrequests?pagelen=1`
            : integration.externalOrg
              ? `${baseUrl}/repositories/${encodeURIComponent(integration.externalOrg)}?pagelen=1`
              : null;

          if (fallbackTarget) {
            const fallbackRes = await fetchExternal(fallbackTarget, { headers: bbHeaders }, 'Bitbucket');
            if (fallbackRes.ok) {
              const scopeLabel = repos[0] || integration.externalOrg || 'workspace';
              return {
                ok: true,
                identity: scopeLabel,
                message: `Connected to Bitbucket (${scopeLabel})`,
              };
            }
            errorRes = fallbackRes;
          }
        }

        let detail = '';
        try {
          const rawBody = await errorRes.text();
          if (rawBody) {
            const parsed = JSON.parse(rawBody);
            detail = parsed?.error?.message || parsed?.message || '';
          }
        } catch {
          // Ignore non-JSON error body
        }
        const requiredScopes = errorRes.headers.get('x-accepted-oauth-scopes');
        const scopeHint =
          errorRes.status === 403
            ? ` (Endpoint: ${errorRes.url || testPath}${requiredScopes ? `; required scopes: ${requiredScopes}` : '; ensure Bitbucket scopes include read:user:bitbucket, read:repository:bitbucket, read:pullrequest:bitbucket'})`
            : '';
        throw new Error(
          `Bitbucket authentication failed (HTTP ${errorRes.status})${detail ? `: ${detail}` : ''}${scopeHint}`
        );
      }

      const data: any = await res.json();
      const identity = data.username || data.display_name || data.displayName || 'bitbucket-user';
      return { ok: true, identity, message: `Connected to Bitbucket as ${identity}` };
    }

    if (integration.provider === 'JIRA') {
      if (!apiKey || !config.baseApiUrl) {
        throw new Error('Jira Base Site URL and API Token are required.');
      }
      const baseUrl = String(config.baseApiUrl).replace(/\/$/, '');
      const authHeader = config.apiEmail
        ? `Basic ${Buffer.from(`${config.apiEmail}:${apiKey}`).toString('base64')}`
        : `Bearer ${apiKey}`;
      // Cloud and Data Center expose different API versions; detect which one this site is
      const info = await readServerInfo(buildConnectorContext(integration)).catch(() => null);
      const apiVersion = info?.flavor === 'DATA_CENTER' ? 2 : 3;
      const res = await fetchExternal(`${baseUrl}/rest/api/${apiVersion}/myself`, {
        headers: { Authorization: authHeader, Accept: 'application/json' },
      }, 'Jira');
      if (!res.ok) throw new Error(`Jira authentication failed (HTTP ${res.status})`);
      const user: any = await res.json();
      const who = user.displayName || user.emailAddress || user.name;
      const site = info ? `Jira ${info.flavor === 'DATA_CENTER' ? 'Data Center' : 'Cloud'}${info.version ? ' ' + info.version : ''}` : 'Jira';
      return {
        ok: true,
        identity: who,
        message: `Connected to ${site} as ${who}`,
      };
    }

    if (integration.provider === 'OPSTOOL') {
      return testOpsToolConnection(buildConnectorContext(integration));
    }

    if (integration.provider === 'LINEAR') {
      if (!apiKey) throw new Error('Linear Personal API Key is required.');
      const res = await fetchExternal('https://api.linear.app/graphql', {
        method: 'POST',
        headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '{ viewer { id name email } }' }),
      }, 'Linear');
      if (!res.ok) throw new Error(`Linear API failed (HTTP ${res.status})`);
      const json: any = await res.json();
      if (json.errors?.length) throw new Error(json.errors[0].message);
      const viewer = json.data?.viewer;
      return {
        ok: true,
        identity: viewer?.email || viewer?.name,
        message: `Connected to Linear as ${viewer?.name || viewer?.email}`,
      };
    }

    if (integration.provider === 'SLACK' || integration.provider === 'TEAMS') {
      const targetUrl = config.webhookUrl || config.baseApiUrl;
      if (apiKey && integration.provider === 'SLACK') {
        const res = await fetchExternal('https://slack.com/api/auth.test', {
          headers: { Authorization: `Bearer ${apiKey}` },
        }, 'Slack');
        const json: any = await res.json();
        if (!json.ok) throw new Error(`Slack auth failed: ${json.error || 'invalid token'}`);
        return { ok: true, identity: json.team, message: `Connected to Slack workspace "${json.team}"` };
      }
      if (!targetUrl) {
        throw new Error(`Add an Outbound ${integration.provider} Webhook URL or Bot Token first.`);
      }
      const ok = await SlackTeamsService.broadcastAlert(integration.id, {
        title: `Nxt Work Suite ${integration.provider} Connection Verified`,
        message: 'PR SLA breaches and workflow alerts will be posted to this channel.',
        level: 'info',
      });
      if (!ok) throw new Error(`Webhook endpoint returned an error for ${integration.provider}`);
      return { ok: true, message: `Verified outbound ${integration.provider} channel webhook!` };
    }

    if (integration.provider === 'CLICKUP') {
      if (!apiKey) throw new Error('ClickUp API token is required.');
      const res = await connectorFetch('https://api.clickup.com/api/v2/user', {
        headers: { Authorization: apiKey, Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`ClickUp authentication failed (HTTP ${res.status})`);
      const json: any = await res.json();
      const identity = json.user?.email || json.user?.username;
      return { ok: true, identity, message: `Connected to ClickUp as ${identity}` };
    }

    if (integration.provider === 'GENERIC_REST') {
      const connector = getSourceConnector('GENERIC_REST');
      if (config.connector?.source?.url && connector) {
        const items = await connector.pull(buildConnectorContext(integration), null);
        return { ok: true, message: `Source endpoint reachable; ${items.length} item(s) mapped from the first page` };
      }
      return { ok: true, message: 'Integration configuration validated (push mode: send events to the webhook URL)' };
    }

    return { ok: true, message: 'Integration configuration validated' };
  }

  /**
   * ai_generated_code: Mandatory cryptographic signature & replay check for all external inbound webhooks
   */
  public static verifyInboundWebhookAuth(
    provider: string,
    secret: string | null,
    headers: any,
    rawBytes: string | Buffer
  ): void {
    if (!secret) {
      throw new Error(`WEBHOOK_AUTH_FAILED: Webhook secret is not configured for ${provider} integration`);
    }

    const timingSafeEqualString = (a: string, b: string): boolean => {
      const bufA = Buffer.from(a, 'utf8');
      const bufB = Buffer.from(b, 'utf8');
      return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
    };

    switch (provider) {
      case 'GITHUB': {
        const sig = headers['x-hub-signature-256'];
        if (!sig || !verifyHmacHex(rawBytes, String(sig), secret)) {
          throw new Error('WEBHOOK_AUTH_FAILED: Missing or invalid X-Hub-Signature-256 on GitHub webhook');
        }
        return;
      }
      case 'BITBUCKET': {
        const sig = headers['x-hub-signature'] || headers['x-hub-signature-256'];
        if (!sig || !verifyHmacHex(rawBytes, String(sig), secret)) {
          throw new Error('WEBHOOK_AUTH_FAILED: Missing or invalid X-Hub-Signature on Bitbucket webhook');
        }
        return;
      }
      case 'GITLAB': {
        const token = headers['x-gitlab-token'];
        if (!token || !timingSafeEqualString(String(token), secret)) {
          throw new Error('WEBHOOK_AUTH_FAILED: Missing or invalid X-Gitlab-Token header');
        }
        return;
      }
      case 'LINEAR': {
        const sig = headers['linear-signature'];
        if (!sig || !verifyHmacHex(rawBytes, String(sig), secret)) {
          throw new Error('WEBHOOK_AUTH_FAILED: Missing or invalid Linear-Signature HMAC');
        }
        return;
      }
      case 'SLACK': {
        const sig = headers['x-slack-signature'];
        const tsRaw = headers['x-slack-request-timestamp'];
        if (!sig || !tsRaw) {
          throw new Error('WEBHOOK_AUTH_FAILED: Missing Slack signature or timestamp headers');
        }
        // ai_generated_code: Reject Slack webhook replays older than 5 minutes
        const tsSeconds = Number(tsRaw);
        const nowSeconds = Math.floor(Date.now() / 1000);
        if (!Number.isFinite(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > 300) {
          throw new Error('WEBHOOK_AUTH_FAILED: Slack webhook timestamp outside 5-minute replay window');
        }
        const bodyStr = typeof rawBytes === 'string' ? rawBytes : rawBytes.toString('utf8');
        const basestring = `v0:${tsRaw}:${bodyStr}`;
        const expected = `v0=${crypto.createHmac('sha256', secret).update(basestring).digest('hex')}`;
        if (!timingSafeEqualString(String(sig), expected)) {
          throw new Error('WEBHOOK_AUTH_FAILED: Invalid Slack v0 request signature');
        }
        return;
      }
      case 'JIRA': {
        const hmac = headers['x-hub-signature'] || headers['x-leaddesk-signature'];
        if (hmac && verifyHmacHex(rawBytes, String(hmac), secret)) return;
        const plain = headers['x-webhook-secret'];
        if (plain && timingSafeEqualString(String(plain), secret)) return;
        throw new Error('WEBHOOK_AUTH_FAILED: Missing or invalid Jira webhook signature (X-Hub-Signature, X-LeadDesk-Signature, or X-Webhook-Secret)');
      }
      case 'TEAMS': {
        const authHeader = String(headers['authorization'] || '');
        if (authHeader.startsWith('HMAC ')) {
          const provided = authHeader.slice(5).trim();
          const expected = crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(rawBytes).digest('base64');
          if (timingSafeEqualString(provided, expected)) return;
        }
        const hmac = headers['x-leaddesk-signature'];
        if (hmac && verifyHmacHex(rawBytes, String(hmac), secret)) return;
        const plain = headers['x-webhook-secret'];
        if (plain && timingSafeEqualString(String(plain), secret)) return;
        throw new Error('WEBHOOK_AUTH_FAILED: Missing or invalid Microsoft Teams HMAC signature');
      }
      case 'GENERIC_REST':
      case 'CLICKUP':
      case 'OPSTOOL': {
        try {
          this.verifyIntakeWebhookAuth(provider, secret, headers, rawBytes);
          return;
        } catch (err: any) {
          throw new Error(`WEBHOOK_AUTH_FAILED: ${err?.message || 'Invalid intake webhook signature'}`);
        }
      }
      default: {
        const hmac = headers['x-leaddesk-signature'];
        if (hmac && verifyHmacHex(rawBytes, String(hmac), secret)) return;
        throw new Error(`WEBHOOK_AUTH_FAILED: Missing or invalid signature for ${provider} webhook`);
      }
    }
  }

  /**
   * Inbound auth for push-style intake providers. A secret is mandatory because these routes
   * create records from request bodies; the integration id alone must never be enough.
   */
  private static verifyIntakeWebhookAuth(
    provider: string,
    secret: string | null,
    headers: any,
    rawBytes: string | Buffer
  ): void {
    if (!secret) {
      throw new Error(`Set a webhook secret on this ${provider} integration before sending events to it.`);
    }
    const signature = headers['x-leaddesk-signature'] || (provider === 'CLICKUP' ? headers['x-signature'] : undefined);
    if (signature) {
      if (!verifyHmacHex(rawBytes, String(signature), secret)) throw new Error('Invalid webhook signature');
      return;
    }
    const plain = provider === 'GENERIC_REST' ? headers['x-webhook-secret'] : undefined;
    if (plain) {
      const a = Buffer.from(String(plain));
      const b = Buffer.from(secret);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return;
    }
    throw new Error('Missing or invalid webhook signature (use X-LeadDesk-Signature or X-Webhook-Secret)');
  }

  /**
   * Active Pull Sync across GitHub / GitLab / Jira / Linear
   */
  public static async syncIntegration(orgId: string, id: string) {
    const integration = await prisma.integration.findFirst({ where: { id, orgId } });
    if (!integration) throw new Error('Integration not found');

    let result: any;
    if (integration.provider === 'GITHUB' || integration.provider === 'GITLAB' || integration.provider === 'BITBUCKET') {
      result = await GithubWatchdogService.pullSync(integration.id);
    } else if (integration.provider === 'JIRA' || integration.provider === 'LINEAR') {
      result = await JiraLinearSyncService.pullSync(integration.id);
    } else if (!canIngest(integration)) {
      throw new Error(`Active pull sync is for GitHub, GitLab, Bitbucket, Jira, Linear, or an intake source; use Test Connection or Simulate Event for ${integration.provider}.`);
    }

    // Universal intake: opt-in per integration, never blocks the existing sync
    if (canIngest(integration)) {
      if (result) {
        result = {
          ...result,
          intake: await IntakeIngestService.pullIntegration(integration).catch((err) => ({ error: err.message })),
        };
      } else {
        result = { intake: await IntakeIngestService.pullIntegration(integration) };
      }
    }

    await prisma.$transaction([
      prisma.integration.update({
        where: { id: integration.id },
        data: { lastSyncAt: new Date() },
      }),
      prisma.integrationEvent.create({
        data: {
          orgId,
          integrationId: integration.id,
          provider: integration.provider,
          eventType: 'api.pull_sync',
          payload: result,
          status: 'PROCESSED',
          processedAt: new Date(),
        },
      }),
    ]);

    return result;
  }

  /**
   * Ingest and route raw inbound webhooks (Central Event Mesh)
   */
  public static async handleInboundEvent(
    integrationId: string,
    eventType: string,
    payload: any,
    headers: any = {},
    rawBody?: Buffer | string,
    internalTrusted = false
  ): Promise<{ status: string; message: string; data?: any }> {
    const integration = await prisma.integration.findUnique({
      where: { id: integrationId },
    });

    if (!integration) {
      throw new Error(`Integration ${integrationId} does not exist`);
    }

    const deliveryId =
      headers['x-github-delivery'] ||
      headers['x-gitlab-event-uuid'] ||
      headers['x-request-uuid'] ||
      headers['linear-delivery'] ||
      headers['x-request-id'] ||
      `evt_${crypto.randomBytes(12).toString('hex')}`;

    // Deduplicate repeated webhook deliveries (e.g., Bitbucket/GitHub retries)
    const existingDelivery = await prisma.integrationEvent.findFirst({
      where: {
        integrationId: integration.id,
        deliveryId: String(deliveryId),
        status: 'PROCESSED',
      },
    });
    if (existingDelivery) {
      return {
        status: 'SUCCESS',
        message: 'Duplicate webhook delivery ignored (already processed)',
        data: { handled: true, deduplicated: true },
      };
    }

    const rawBytes = rawBody ?? (typeof payload === 'string' ? payload : JSON.stringify(payload));
    const secret = revealSecretSafe(integration.webhookSecret);

    // ai_generated_code: Enforce mandatory cryptographic signature/token validation & replay protection on all external inbound webhooks
    if (!internalTrusted) {
      this.verifyInboundWebhookAuth(integration.provider, secret, headers, rawBytes);
    }

    const eventLog = await prisma.integrationEvent.create({
      data: {
        orgId: integration.orgId,
        integrationId: integration.id,
        provider: integration.provider,
        eventType,
        deliveryId,
        payload,
        status: 'RECEIVED',
      },
    });

    try {
      let result: any = null;

      switch (integration.provider) {
        case 'GITHUB':
        case 'GITLAB':
        case 'BITBUCKET':
          result = await GithubWatchdogService.processWebhook(
            integration.id,
            integration.orgId,
            eventType,
            payload,
            {
              triggerAiReview: !String(deliveryId).startsWith('sim_'),
              // Real inbound activity brings an archived PR back to the main list
              restoreArchived: !String(deliveryId).startsWith('sim_'),
            }
          );
          if (canIngest(integration)) {
            const intake = await IntakeIngestService.handleWebhook(integration, payload).catch((err) => ({
              error: err.message,
            }));
            result = { ...result, intake };
          }
          await IntakeStatusSyncService.handleTargetWebhook(integration, payload).catch(() => 0);
          if (String(eventType).toLowerCase().includes('deploy') || payload?.deployment || payload?.workflow_run) {
            const { EngOpsWebhookService } = await import('../engops/engops-webhook.service');
            await EngOpsWebhookService.ingestDeployment(integration.orgId, integration.provider, payload).catch(() => null);
          }
          break;

        case 'JIRA':
          result = await JiraLinearSyncService.processJiraWebhook(
            integration.id,
            integration.orgId,
            payload
          );
          if (canIngest(integration)) {
            const intake = await IntakeIngestService.handleWebhook(integration, payload).catch((err) => ({
              error: err.message,
            }));
            result = { ...result, intake };
          }
          await IntakeStatusSyncService.handleTargetWebhook(integration, payload).catch(() => 0);
          break;

        case 'CLICKUP':
        case 'GENERIC_REST':
          result = await IntakeIngestService.handleWebhook(integration, payload);
          await IntakeStatusSyncService.handleTargetWebhook(integration, payload).catch(() => 0);
          break;

        case 'LINEAR':
          result = await JiraLinearSyncService.processLinearWebhook(
            integration.id,
            integration.orgId,
            payload
          );
          if (canIngest(integration)) {
            const intake = await IntakeIngestService.handleWebhook(integration, payload).catch((err) => ({
              error: err.message,
            }));
            result = { ...result, intake };
          }
          await IntakeStatusSyncService.handleTargetWebhook(integration, payload).catch(() => 0);
          break;

        case 'SLACK':
          result = await SlackTeamsService.processSlackCommand(
            integration.id,
            integration.orgId,
            payload
          );
          break;

        case 'TEAMS':
          result = await SlackTeamsService.processTeamsMessage(
            integration.id,
            integration.orgId,
            payload
          );
          break;

        default:
          result = { handled: false, message: `Unsupported provider: ${integration.provider}` };
      }

      await prisma.$transaction([
        prisma.integrationEvent.update({
          where: { id: eventLog.id },
          data: {
            status: result?.handled ? 'PROCESSED' : 'IGNORED',
            processedAt: new Date(),
          },
        }),
        prisma.integration.update({
          where: { id: integration.id },
          data: { lastSyncAt: new Date() },
        }),
      ]);

      return {
        status: 'SUCCESS',
        message: result?.message || 'Webhook event processed',
        data: result,
      };
    } catch (err: any) {
      console.error(`[Event Mesh Ingestion Failed] ${err.message}`, err);

      await prisma.integrationEvent.update({
        where: { id: eventLog.id },
        data: {
          status: 'FAILED',
          errorMessage: err.message || 'Unknown processing error',
          processedAt: new Date(),
        },
      });

      throw err;
    }
  }

  /**
   * One-Click Event Mesh Simulator for testing provider integrations cleanly
   */
  public static async simulateEvent(orgId: string, id: string, actorEmail?: string) {
    const integration = await prisma.integration.findFirst({ where: { id, orgId } });
    if (!integration) throw new Error('Integration not found');

    const num = Math.floor(100 + Math.random() * 899);
    const nowIso = new Date().toISOString();

    let eventType = 'webhook';
    let samplePayload: any = {};

    switch (integration.provider) {
      case 'GITHUB':
        eventType = 'pull_request';
        samplePayload = {
          action: 'opened',
          repository: { full_name: integration.externalOrg || 'acme/platform-core' },
          pull_request: {
            number: num,
            title: `feat(sync): sample GitHub PR #${num}`,
            html_url: `https://github.com/${integration.externalOrg || 'acme/platform-core'}/pull/${num}`,
            state: 'open',
            merged: false,
            draft: false,
            created_at: nowIso,
            user: { login: 'demo-engineer' },
            requested_reviewers: [{ login: 'tech-lead' }],
          },
        };
        break;
      case 'GITLAB':
        eventType = 'Merge Request Hook';
        samplePayload = {
          object_kind: 'merge_request',
          project: { path_with_namespace: integration.externalOrg || 'acme/backend' },
          user: { username: 'demo-gitlab' },
          object_attributes: {
            iid: num,
            title: `chore: sample GitLab MR !${num}`,
            url: `https://gitlab.com/acme/backend/-/merge_requests/${num}`,
            state: 'opened',
            created_at: nowIso,
            updated_at: nowIso,
          },
        };
        break;
      case 'BITBUCKET':
        eventType = 'pullrequest:created';
        samplePayload = {
          repository: { full_name: integration.externalOrg || 'acme/core-service' },
          actor: { display_name: 'Demo Bitbucket Dev', nickname: 'demo-bb' },
          pullrequest: {
            id: num,
            title: `feat(bb): sample Bitbucket PR #${num}`,
            state: 'OPEN',
            created_on: nowIso,
            updated_on: nowIso,
            links: { html: { href: `https://bitbucket.org/${integration.externalOrg || 'acme/core-service'}/pull-requests/${num}` } },
            author: { display_name: 'Demo Bitbucket Dev', nickname: 'demo-bb' },
            reviewers: [{ display_name: 'Tech Lead', nickname: 'tech-lead' }],
          },
        };
        break;
      case 'JIRA':
        eventType = 'jira:issue_created';
        samplePayload = {
          issue: {
            key: `ENG-${num}`,
            self: `https://acme.atlassian.net/rest/api/3/issue/ENG-${num}`,
            fields: {
              summary: `Sample Jira Issue ENG-${num}: Harden API Rate Limiter`,
              description: 'Synced cleanly via Nxt Work Suite Jira Event Mesh simulator.',
              status: { name: 'In Progress' },
              priority: { name: 'High' },
              assignee: actorEmail ? { emailAddress: actorEmail } : undefined,
            },
          },
        };
        break;
      case 'LINEAR':
        eventType = 'Issue.create';
        samplePayload = {
          data: {
            identifier: `LIN-${num}`,
            title: `Sample Linear LIN-${num}: Zero-latency Sync Check`,
            description: 'Synced cleanly via Nxt Work Suite Linear Event Mesh simulator.',
            url: `https://linear.app/acme/issue/LIN-${num}`,
            priority: 2,
            state: { name: 'In Progress', type: 'started' },
            assignee: actorEmail ? { email: actorEmail } : undefined,
          },
        };
        break;
      case 'SLACK':
        eventType = 'slack.command';
        samplePayload = {
          text: `Follow up on release readiness checklist (#${num})`,
          user_name: 'lead_tester',
          user_email: actorEmail,
        };
        break;
      case 'TEAMS':
        eventType = 'teams.message';
        samplePayload = {
          text: `Prepare architecture review agenda (#${num})`,
        };
        break;
      case 'GENERIC_REST':
        eventType = 'intake.item';
        samplePayload = {
          id: `sim-${num}`,
          key: `FB-${num}`,
          title: `Sample feedback FB-${num}: checkout button unresponsive`,
          description: 'Created by the Nxt Work Suite intake simulator.',
          type: 'bug',
          priority: 'high',
          status: 'open',
          reporter: { name: 'Demo Client', email: 'client@example.com' },
          labels: ['simulated'],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        break;
    }

    return this.handleInboundEvent(
      integration.id,
      eventType,
      samplePayload,
      { 'x-request-id': `sim_${crypto.randomBytes(6).toString('hex')}` },
      undefined,
      true
    );
  }

  /**
   * Periodic background SLA scan + automatic pull sync across organizations
   */
  public static async runScheduledSync(): Promise<void> {
    const enabledOrgs = await prisma.integration.findMany({
      where: { isEnabled: true },
      select: { id: true, orgId: true, provider: true, apiKey: true, config: true, lastSyncAt: true },
    });

    const orgIds = Array.from(new Set(enabledOrgs.map((i) => i.orgId)));
    for (const orgId of orgIds) {
      await GithubWatchdogService.scanStalledPrs(orgId).catch(() => { });
    }

    const tenMinsAgo = Date.now() - 10 * 60 * 1000;
    for (const item of enabledOrgs) {
      const cfg = (item.config as any) || {};
      if ((!item.apiKey && item.provider !== 'GENERIC_REST') || cfg.autoSync === false) continue;
      if (!['GITHUB', 'GITLAB', 'BITBUCKET', 'JIRA', 'LINEAR', 'CLICKUP', 'GENERIC_REST'].includes(item.provider)) continue;
      // Generic REST only pulls when a source endpoint is configured (push-only integrations are skipped)
      if (item.provider === 'GENERIC_REST' && !cfg.connector?.source?.url) continue;
      if (item.lastSyncAt && item.lastSyncAt.getTime() > tenMinsAgo) continue;

      await this.syncIntegration(item.orgId, item.id).catch((err) => {
        console.warn(`[Scheduled Sync Skipped/Failed] ${item.provider} ${item.id}: ${err.message}`);
      });
    }

    // Keep converted tickets' status in step with the target tool (intake links)
    const linkedTargets = await prisma.integration.findMany({
      where: { isEnabled: true, intakeLinks: { some: {} } },
    });
    for (const target of linkedTargets) {
      await IntakeStatusSyncService.refreshOpenLinks(target).catch((err) => {
        console.warn(`[Intake Status Sync Failed] ${target.provider} ${target.id}: ${err.message}`);
      });
    }
  }

  public static async listPullRequests(
    orgId: string,
    filter?: {
      status?: string;
      isStalled?: boolean;
      repository?: string;
      provider?: string;
      author?: string;
      search?: string;
      limit?: number;
      archived?: boolean;
    }
  ) {
    // Archived PRs stay out of the default list; archived=true returns only the archive
    const where: any = { orgId, archivedAt: filter?.archived ? { not: null } : null };

    if (filter?.status) where.status = filter.status;
    if (filter?.isStalled !== undefined) where.isStalled = filter.isStalled;
    if (filter?.repository) where.repository = { contains: filter.repository, mode: 'insensitive' };
    if (filter?.provider) where.provider = filter.provider.toUpperCase();
    if (filter?.author) where.authorUsername = { contains: filter.author, mode: 'insensitive' };
    if (filter?.search) {
      const q = filter.search.trim();
      const numMatch = Number(q.replace(/^#/, ''));
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { repository: { contains: q, mode: 'insensitive' } },
        { authorUsername: { contains: q, mode: 'insensitive' } },
        ...(Number.isInteger(numMatch) && numMatch > 0 ? [{ prNumber: numMatch }] : []),
      ];
    }

    return prisma.pullRequestWatch.findMany({
      where,
      include: {
        aiReviewSession: {
          select: {
            id: true,
            status: true,
            currentIterationNumber: true,
            linkedJiraKeys: true,
            recommendedDecision: true,
            humanDecision: true,
            progressPercent: true,
            currentStage: true,
            updatedAt: true,
            publishedAt: true,
            findings: {
              where: { status: { in: ['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED'] } },
              select: { severity: true },
            },
          },
        },
      },
      orderBy: [{ isStalled: 'desc' }, { openedAt: 'desc' }],
      take: filter?.limit ?? 250,
    });
  }

  /** Moves PRs into the archive (org-wide). Already archived PRs keep their original archive time. */
  public static async archivePullRequests(orgId: string, userId: string | null, ids: string[]) {
    // Resolve the targets inside this org first so another org's PR ids can never be touched
    const targets = await prisma.pullRequestWatch.findMany({
      where: { orgId, id: { in: ids }, archivedAt: null },
      select: { id: true },
    });
    const targetIds = targets.map((t) => t.id);
    if (!targetIds.length) return { archived: 0 };

    // isStalled is cleared so that a restored PR that is still overdue is re-flagged by the next SLA scan
    const result = await prisma.pullRequestWatch.updateMany({
      where: { orgId, id: { in: targetIds }, archivedAt: null },
      data: { archivedAt: new Date(), archivedByUserId: userId, isStalled: false },
    });
    await PrFollowUpLifecycleService.resolveForPrs(targetIds, 'ARCHIVED').catch(() => undefined);
    return { archived: result.count };
  }

  public static async restorePullRequests(orgId: string, ids: string[]) {
    const result = await prisma.pullRequestWatch.updateMany({
      where: { orgId, id: { in: ids }, archivedAt: { not: null } },
      data: { archivedAt: null, archivedByUserId: null },
    });
    return { restored: result.count };
  }

  public static async getPrWatchdogStats(orgId: string): Promise<PrWatchdogStats> {
    return GithubWatchdogService.getWatchdogStats(orgId);
  }

  public static async triggerPrScan(orgId: string) {
    return GithubWatchdogService.scanStalledPrs(orgId);
  }

  public static async listEvents(orgId: string, take = 50) {
    return prisma.integrationEvent.findMany({
      where: { orgId },
      include: {
        integration: {
          select: { name: true, provider: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(take, 200),
    });
  }
}
