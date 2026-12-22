// ai_generated_code: Verify Slack/Teams interactive callbacks and map them onto Lead briefing actions
import { prisma } from '../../common/prisma';
import { decryptSensitiveValue } from '../../common/crypto';
import { IntegrationsService } from './integrations.service';
import { LeadBriefingService } from '../lead-automation/lead-briefing.service';
import { safeFetch } from '../../common/security/ssrf';

function revealSecret(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    return decryptSensitiveValue(raw);
  } catch {
    return raw;
  }
}

async function matchIntegration(provider: 'SLACK' | 'TEAMS', headers: any, rawBody: string | Buffer) {
  const integrations = await prisma.integration.findMany({
    where: { provider, isEnabled: true },
  });
  for (const integration of integrations) {
    const secret = revealSecret(integration.webhookSecret);
    try {
      IntegrationsService.verifyInboundWebhookAuth(provider, secret, headers, rawBody);
      return integration;
    } catch {
      continue;
    }
  }
  throw new Error('WEBHOOK_AUTH_FAILED: No matching Slack/Teams integration signature');
}

async function resolveActor(orgId: string, slackUserId?: string, email?: string, botToken?: string | null) {
  if (email) {
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, orgMemberships: { some: { orgId, isActive: true } } },
      select: { id: true },
    });
    if (user) return user.id;
  }
  if (slackUserId && botToken) {
    const res = await safeFetch(`https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`, {
      headers: { Authorization: `Bearer ${botToken}` },
    }).catch(() => null);
    if (res?.ok) {
      const json: any = await res.json().catch(() => null);
      const slackEmail = json?.user?.profile?.email;
      if (slackEmail) return resolveActor(orgId, undefined, slackEmail, null);
    }
  }
  return null;
}

export class InteractiveActionsService {
  public static async handleSlack(headers: any, rawBody: string | Buffer, body: any) {
    const integration = await matchIntegration('SLACK', headers, rawBody);
    const payload = typeof body?.payload === 'string' ? JSON.parse(body.payload) : body;
    const action = payload?.actions?.[0]?.action_id || 'OPEN_DASHBOARD';
    const targetId = payload?.actions?.[0]?.value;
    const userId = await resolveActor(
      integration.orgId,
      payload?.user?.id,
      payload?.user?.email,
      revealSecret(integration.apiKey)
    );
    if (!userId) throw new Error('Unable to resolve Slack actor');
    return LeadBriefingService.handleInteractiveAction({
      userId,
      orgId: integration.orgId,
      action,
      targetId,
    });
  }

  public static async handleTeams(headers: any, rawBody: string | Buffer, body: any) {
    const integration = await matchIntegration('TEAMS', headers, rawBody);
    const userId =
      body?.userId ||
      (await resolveActor(integration.orgId, undefined, body?.email || body?.from?.email, null));
    if (!userId) throw new Error('Unable to resolve Teams actor');
    return LeadBriefingService.handleInteractiveAction({
      userId,
      orgId: integration.orgId,
      action: body?.action || 'OPEN_DASHBOARD',
      targetId: body?.targetId,
    });
  }
}
