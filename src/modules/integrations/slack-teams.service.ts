import { safeFetch } from '../../common/security/ssrf';
import { prisma } from '../../common/prisma';
import { InboxService } from '../inbox/inbox.service';
import { MeetingsService } from '../meetings/meetings.service';

export class SlackTeamsService {
  /**
   * Process inbound Slack slash command (e.g. /leaddesk capture [text])
   */
  public static async processSlackCommand(
    integrationId: string,
    orgId: string,
    body: any
  ): Promise<{ response: any; handled: boolean }> {
    const text = (body.text || body.command_text || '').trim();
    const userName = body.user_name || 'slack_user';
    const email = body.user_email || body.email;

    if (!text) {
      return {
        handled: true,
        response: {
          response_type: 'ephemeral',
          text: '⚠️ Please provide content to capture. Example: `/leaddesk 1-on-1 prep: Discuss Q3 promotions with Jane`',
        },
      };
    }

    // Resolve user in organization
    let user = null;
    if (email) {
      user = await prisma.user.findUnique({ where: { email } });
    }

    if (!user) {
      // Find org admin as fallback
      const admin = await prisma.orgMembership.findFirst({
        where: { orgId, role: { in: ['OWNER', 'ORG_ADMIN'] } },
        include: { user: true },
      });
      user = admin?.user || null;
    }

    if (!user) {
      return {
        handled: false,
        response: {
          response_type: 'ephemeral',
          text: '❌ Could not match Slack user to an active Nxt Work Suite account.',
        },
      };
    }

    // Capture into Inbox
    const inboxItem = await InboxService.create(user.id, {
      content: text,
      type: 'NOTE',
      source: 'SLACK',
    });

    return {
      handled: true,
      response: {
        response_type: 'ephemeral',
        text: '⚡️ *Nxt Work Suite Quick-Capture Successful!*',
        attachments: [
          {
            color: '#38bdf8',
            fields: [
              { title: 'Captured By', value: `@${userName}`, short: true },
              { title: 'Inbox Item ID', value: inboxItem.id.substring(0, 8), short: true },
              { title: 'Content', value: text, short: false },
            ],
            footer: 'Nxt Work Suite Enterprise Event Mesh',
            ts: Math.floor(Date.now() / 1000),
          },
        ],
      },
    };
  }

  /**
   * Process inbound Microsoft Teams Bot / Webhook Message
   */
  public static async processTeamsMessage(
    integrationId: string,
    orgId: string,
    body: any
  ): Promise<{ response: any; handled: boolean }> {
    const text = (body.text || body.content || '').replace(/<at>.*?<\/at>/g, '').trim();

    if (!text) {
      return {
        handled: true,
        response: { type: 'message', text: 'Nxt Work Suite: Please include text to capture.' },
      };
    }

    // Find admin user
    const admin = await prisma.orgMembership.findFirst({
      where: { orgId, role: { in: ['OWNER', 'ORG_ADMIN'] } },
    });

    if (!admin) {
      return {
        handled: false,
        response: { type: 'message', text: 'No active Nxt Work Suite user found for this channel.' },
      };
    }

    // Support "@Nxt Work Suite meeting: <Title> | <Transcript/Notes>" directly from Teams chat
    const meetingMatch = text.match(/^meeting:\s*(.+?)\s*\|\s*([\s\S]+)$/i);
    if (meetingMatch) {
      const title = meetingMatch[1].trim();
      const transcript = meetingMatch[2].trim();
      const ingested = await MeetingsService.ingestTranscript(admin.userId, orgId, {
        title,
        transcript,
        sourceSystem: 'TEAMS_BOT',
        autoDecompose: true,
        isLive: false,
      });
      return {
        handled: true,
        response: {
          type: 'message',
          text: `📅 **Nxt Work Suite Meeting Captured**: "${title}" — Extracted ${ingested.extracted.actionsCount} action(s), ${ingested.extracted.decisionsCount} decision(s), ${ingested.extracted.followUpsCount} follow-up(s).`,
        },
      };
    }

    const inboxItem = await InboxService.create(admin.userId, {
      content: text,
      type: 'NOTE',
      source: 'TEAMS',
    });

    return {
      handled: true,
      response: {
        type: 'message',
        text: `⚡️ **Nxt Work Suite Quick-Capture**: Captured item into your inbox! (ID: ${inboxItem.id.substring(0, 8)})`,
      },
    };
  }

  /**
   * Broadcast an alert or stalled PR notification to Slack / Teams channel
   */
  public static async broadcastAlert(
    integrationId: string,
    alert: {
      title: string;
      message: string;
      url?: string;
      level?: 'info' | 'warning' | 'alert';
    }
  ): Promise<boolean> {
    const integration = await prisma.integration.findUnique({
      where: { id: integrationId },
    });

    if (!integration || !integration.isEnabled) return false;

    const config = (integration.config as any) || {};
    const webhookUrl = config.baseApiUrl || config.webhookUrl;

    if (!webhookUrl) return false;

    try {
      const color =
        alert.level === 'alert' ? '#ef4444' : alert.level === 'warning' ? '#f59e0b' : '#3b82f6';

      const payload =
        integration.provider === 'TEAMS'
          ? {
              '@type': 'MessageCard',
              '@context': 'http://schema.org/extensions',
              themeColor: alert.level === 'alert' ? 'EF4444' : alert.level === 'warning' ? 'F59E0B' : '3B82F6',
              summary: alert.title,
              sections: [
                {
                  activityTitle: alert.title,
                  activitySubtitle: 'Nxt Work Suite Toolchain Watchdog',
                  text: alert.message,
                },
              ],
              ...(alert.url
                ? {
                    potentialAction: [
                      {
                        '@type': 'OpenUri',
                        name: 'Open in Nxt Work Suite',
                        targets: [{ os: 'default', uri: alert.url }],
                      },
                    ],
                  }
                : {}),
            }
          : {
              text: `${alert.level === 'alert' ? '🚨' : alert.level === 'warning' ? '⚠️' : 'ℹ️'} *${alert.title}*`,
              attachments: [
                {
                  color,
                  text: alert.message,
                  actions: alert.url ? [{ type: 'button', text: 'Open in Nxt Work Suite', url: alert.url }] : [],
                },
              ],
            };

      const res = await safeFetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      return res.ok;
    } catch (err) {
      console.error('[Integration Broadcast Error]', err);
      return false;
    }
  }

  public static async broadcastToOrgChannels(
    orgId: string,
    alert: {
      title: string;
      message: string;
      url?: string;
      level?: 'info' | 'warning' | 'alert';
    }
  ): Promise<number> {
    const integrations = await prisma.integration.findMany({
      where: { orgId, isEnabled: true, provider: { in: ['SLACK', 'TEAMS'] } },
      select: { id: true, config: true },
    });

    let delivered = 0;
    for (const item of integrations) {
      const cfg = (item.config as any) || {};
      if (!cfg.webhookUrl && !cfg.baseApiUrl) continue;
      const ok = await this.broadcastAlert(item.id, alert);
      if (ok) delivered++;
    }
    return delivered;
  }
}
