import { assertSafeExternalUrl, createGuardedHttpsAgent, safeFetch } from '../../common/security/ssrf';
import crypto from 'crypto';
import webpush from 'web-push';
import QRCode from 'qrcode';
import { prisma } from '../../common/prisma';
import { env } from '../../config/env';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import { EmailService } from '../email/email.service';
import { notificationSseHub } from './notifications.sse';
import {
  SubscribePushBody,
  AppNotificationDto,
  SendNotificationPayload,
  UpdateNotificationPreferencesInput,
  NOTIFICATION_EVENT_TYPES,
  NotificationTestChannel,
} from './notifications.types';

if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    env.VAPID_SUBJECT,
    env.VAPID_PUBLIC_KEY,
    env.VAPID_PRIVATE_KEY
  );
}

// ai_generated_code: push endpoints come from the browser, so they get the same address checks as other outbound URLs
async function sendWebPush(subscription: webpush.PushSubscription, payload: string) {
  await assertSafeExternalUrl(subscription.endpoint);
  return webpush.sendNotification(subscription, payload, { agent: createGuardedHttpsAgent(), timeout: 15000 });
}

function parseUserAgentDetails(ua?: string | null): {
  browser: string;
  os: string;
  deviceName: string;
} {
  if (!ua) {
    return { browser: 'Browser', os: 'Unknown OS', deviceName: 'Web Browser' };
  }
  let browser = 'Browser';
  if (ua.includes('Edg/')) browser = 'Microsoft Edge';
  else if (ua.includes('OPR/') || ua.includes('Opera')) browser = 'Opera';
  else if (ua.includes('Chrome/') && !ua.includes('Edg/')) browser = 'Google Chrome';
  else if (ua.includes('Firefox/')) browser = 'Mozilla Firefox';
  else if (ua.includes('Safari/') && !ua.includes('Chrome/')) browser = 'Safari';

  let os = 'Desktop';
  if (ua.includes('iPhone')) os = 'iPhone';
  else if (ua.includes('iPad')) os = 'iPad';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('Windows')) os = 'Windows';
  else if (ua.includes('Mac OS X')) os = 'macOS';
  else if (ua.includes('Linux')) os = 'Linux';

  return { browser, os, deviceName: `${browser} on ${os}` };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isWithinQuietHours(
  timezone: string,
  startHHMM: string,
  endHHMM: string
): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());

    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    const currentMins = hour * 60 + minute;

    const [sH, sM] = startHHMM.split(':').map(Number);
    const [eH, eM] = endHHMM.split(':').map(Number);
    const startMins = sH * 60 + sM;
    const endMins = eH * 60 + eM;

    if (startMins === endMins) return false;
    if (startMins < endMins) {
      return currentMins >= startMins && currentMins < endMins;
    }
    return currentMins >= startMins || currentMins < endMins;
  } catch {
    return false;
  }
}

function maskUrl(url?: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.slice(0, 18)}${u.pathname.length > 18 ? '...' : ''}`;
  } catch {
    return 'configured';
  }
}

export class NotificationsService {
  public static getVapidPublicKey(): string {
    return env.VAPID_PUBLIC_KEY;
  }

  public static async saveSubscription(
    userId: string,
    data: SubscribePushBody
  ) {
    const parsed = parseUserAgentDetails(data.userAgent);
    const deviceName = data.deviceName?.trim() || parsed.deviceName;

    await assertSafeExternalUrl(data.endpoint);
    return prisma.pushSubscription.upsert({
      where: { endpoint: data.endpoint },
      create: {
        endpoint: data.endpoint,
        p256dh: data.keys.p256dh,
        auth: data.keys.auth,
        userAgent: data.userAgent || null,
        deviceName,
        browser: parsed.browser,
        os: parsed.os,
        userId,
      },
      update: {
        p256dh: data.keys.p256dh,
        auth: data.keys.auth,
        userAgent: data.userAgent || null,
        browser: parsed.browser,
        os: parsed.os,
        ...(data.deviceName?.trim() ? { deviceName: data.deviceName.trim() } : {}),
        lastError: null,
        userId,
        updatedAt: new Date(),
      },
    });
  }

  public static async removeSubscription(
    userId: string,
    endpoint: string
  ): Promise<void> {
    await prisma.pushSubscription.deleteMany({
      where: { endpoint, userId },
    });
  }

  public static async listDevices(userId: string) {
    const devices = await prisma.pushSubscription.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
    });

    return devices.map((d) => {
      let endpointHost = 'push-service';
      try {
        endpointHost = new URL(d.endpoint).hostname;
      } catch {}
      return {
        id: d.id,
        deviceName: d.deviceName || 'Registered Browser',
        browser: d.browser || 'Browser',
        os: d.os || 'Unknown OS',
        endpoint: d.endpoint,
        endpointHost,
        lastSuccessAt: d.lastSuccessAt,
        lastError: d.lastError,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      };
    });
  }

  public static async renameDevice(userId: string, deviceId: string, deviceName: string) {
    const existing = await prisma.pushSubscription.findFirst({
      where: { id: deviceId, userId },
    });
    if (!existing) {
      throw new Error('Registered push device not found');
    }
    return prisma.pushSubscription.update({
      where: { id: deviceId },
      data: { deviceName },
    });
  }

  public static async deleteDevice(userId: string, deviceId: string) {
    const existing = await prisma.pushSubscription.findFirst({
      where: { id: deviceId, userId },
    });
    if (!existing) {
      throw new Error('Registered push device not found');
    }
    await prisma.pushSubscription.delete({ where: { id: deviceId } });
  }

  public static async sendTestToDevice(userId: string, deviceId: string) {
    const sub = await prisma.pushSubscription.findFirst({
      where: { id: deviceId, userId },
    });
    if (!sub) {
      throw new Error('Registered push device not found');
    }

    const pushPayload = JSON.stringify({
      notification: {
        title: '🔔 Nxt Work Suite Device Test',
        body: `Targeted push alert delivered to ${sub.deviceName || 'this device'}!`,
        icon: '/icons/icon-192.svg',
        badge: '/icons/badge-72.svg',
        tag: `leaddesk-device-test-${Date.now()}`,
        renotify: true,
        data: {
          url: '/settings',
          type: 'GENERAL',
        },
      },
    });

    try {
      await sendWebPush(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        pushPayload
      );
      await prisma.pushSubscription.update({
        where: { id: sub.id },
        data: { lastSuccessAt: new Date(), lastError: null },
      });
      await this.logDelivery(userId, null, 'WEB_PUSH', sub.deviceName || sub.id, 'DELIVERED');
      return { delivered: true, deviceName: sub.deviceName };
    } catch (err: any) {
      if (err.statusCode === 410 || err.statusCode === 404) {
        await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
      } else {
        await prisma.pushSubscription
          .update({
            where: { id: sub.id },
            data: { lastError: err.message || 'Delivery error' },
          })
          .catch(() => {});
      }
      await this.logDelivery(
        userId,
        null,
        'WEB_PUSH',
        sub.deviceName || sub.id,
        'FAILED',
        err.message || 'Push delivery failed'
      );
      throw new Error(err.message || 'Failed to deliver push notification to device');
    }
  }

  public static async getDevicePairingQr(baseUrl: string) {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const pairUrl = `${cleanBase}/settings?pairPush=1`;
    const qrCodeDataUrl = await QRCode.toDataURL(pairUrl, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
    });
    return { pairUrl, qrCodeDataUrl };
  }

  public static async getPreferences(userId: string) {
    const [user, pref, deviceCount, central] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { email: true, timezone: true } }),
      prisma.notificationPreference.findUnique({ where: { userId } }),
      prisma.pushSubscription.count({ where: { userId } }),
      EmailService.getEmailAvailabilityForUser(userId),
    ]);

    return {
      inAppEnabled: pref?.inAppEnabled ?? true,
      webPushEnabled: pref?.webPushEnabled ?? true,
      emailEnabled: pref?.emailEnabled ?? false,
      ntfyEnabled: pref?.ntfyEnabled ?? false,
      slackEnabled: pref?.slackEnabled ?? false,
      discordEnabled: pref?.discordEnabled ?? false,
      teamsEnabled: pref?.teamsEnabled ?? false,
      telegramEnabled: pref?.telegramEnabled ?? false,
      webhookEnabled: pref?.webhookEnabled ?? false,

      emailAddress: pref?.emailAddress || user?.email || '',
      smtpHost: pref?.smtpHost || '',
      smtpPort: pref?.smtpPort ?? 587,
      smtpSecure: pref?.smtpSecure ?? false,
      smtpUser: pref?.smtpUser || '',
      hasSmtpPass: !!pref?.smtpPassEncrypted,
      hasEnvSmtp: false,
      hasCentralSmtp: central.hasCentralSmtp,
      centralSmtpSource: central.centralSmtpSource,
      smtpFrom: pref?.smtpFrom || '',

      ntfyTopicUrl: pref?.ntfyTopicUrl || '',
      hasNtfyToken: !!pref?.ntfyTokenEncrypted,
      slackWebhookUrl: pref?.slackWebhookUrl || '',
      discordWebhookUrl: pref?.discordWebhookUrl || '',
      teamsWebhookUrl: pref?.teamsWebhookUrl || '',
      hasTelegramBotToken: !!pref?.telegramBotTokenEncrypted,
      telegramChatId: pref?.telegramChatId || '',
      webhookUrl: pref?.webhookUrl || '',
      hasWebhookSecret: !!pref?.webhookSecretEncrypted,

      enabledTypes: pref?.enabledTypes ?? [...NOTIFICATION_EVENT_TYPES],
      quietHoursEnabled: pref?.quietHoursEnabled ?? false,
      quietHoursStart: pref?.quietHoursStart ?? '22:00',
      quietHoursEnd: pref?.quietHoursEnd ?? '08:00',
      bypassQuietForUrgent: pref?.bypassQuietForUrgent ?? true,
      morningBriefTime: (pref as any)?.morningBriefTime || '09:00',
      eodSweepTime: (pref as any)?.eodSweepTime || '17:00',
      workDays: (pref as any)?.workDays?.length ? (pref as any).workDays : [1, 2, 3, 4, 5],
      weeklyDigestEnabled: Boolean((pref as any)?.weeklyDigestEnabled),
      weeklyDigestDay: (pref as any)?.weeklyDigestDay ?? 5,
      weeklyDigestTime: (pref as any)?.weeklyDigestTime || '16:00',
      weeklyDigestAudience: (pref as any)?.weeklyDigestAudience || 'CTO',
      timezone: user?.timezone || 'UTC',
      registeredDeviceCount: deviceCount,
    };
  }

  public static async updatePreferences(
    userId: string,
    input: UpdateNotificationPreferencesInput
  ) {
    const data: Record<string, any> = {};

    const directFields = [
      'inAppEnabled',
      'webPushEnabled',
      'emailEnabled',
      'ntfyEnabled',
      'slackEnabled',
      'discordEnabled',
      'teamsEnabled',
      'telegramEnabled',
      'webhookEnabled',
      'smtpPort',
      'smtpSecure',
      'enabledTypes',
      'quietHoursEnabled',
      'quietHoursStart',
      'quietHoursEnd',
      'bypassQuietForUrgent',
      'morningBriefTime',
      'eodSweepTime',
      'workDays',
      'weeklyDigestEnabled',
      'weeklyDigestDay',
      'weeklyDigestTime',
      'weeklyDigestAudience',
    ] as const;

    for (const field of directFields) {
      if (input[field] !== undefined) {
        data[field] = input[field];
      }
    }

    const nullableStringFields = [
      'emailAddress',
      'smtpHost',
      'smtpUser',
      'smtpFrom',
      'ntfyTopicUrl',
      'slackWebhookUrl',
      'discordWebhookUrl',
      'teamsWebhookUrl',
      'telegramChatId',
      'webhookUrl',
    ] as const;

    for (const field of nullableStringFields) {
      if (input[field] !== undefined) {
        data[field] = input[field] ? String(input[field]).trim() : null;
      }
    }

    if (input.smtpPass !== undefined) {
      data.smtpPassEncrypted = input.smtpPass ? encryptSensitiveValue(input.smtpPass) : null;
    }
    if (input.ntfyToken !== undefined) {
      data.ntfyTokenEncrypted = input.ntfyToken ? encryptSensitiveValue(input.ntfyToken) : null;
    }
    if (input.telegramBotToken !== undefined) {
      data.telegramBotTokenEncrypted = input.telegramBotToken
        ? encryptSensitiveValue(input.telegramBotToken)
        : null;
    }
    if (input.webhookSecret !== undefined) {
      data.webhookSecretEncrypted = input.webhookSecret
        ? encryptSensitiveValue(input.webhookSecret)
        : null;
    }

    await prisma.notificationPreference.upsert({
      where: { userId },
      create: {
        userId,
        ...data,
      },
      update: data,
    });

    return this.getPreferences(userId);
  }

  public static async getDeliveryLogs(userId: string, limit = 40) {
    return prisma.notificationDeliveryLog.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 100),
    });
  }

  private static async logDelivery(
    userId: string,
    notificationId: string | null,
    channel: string,
    target: string | null,
    status: 'DELIVERED' | 'FAILED' | 'SKIPPED_QUIET_HOURS' | 'SKIPPED_DISABLED',
    errorMessage?: string
  ) {
    await prisma.notificationDeliveryLog
      .create({
        data: {
          userId,
          notificationId,
          channel,
          target,
          status,
          errorMessage: errorMessage ? errorMessage.slice(0, 500) : null,
        },
      })
      .catch(() => {});
  }

  public static async getUserNotifications(
    userId: string,
    options: { unreadOnly?: boolean; limit?: number; offset?: number } = {}
  ): Promise<{ items: AppNotificationDto[]; total: number; unreadCount: number; hasMore: boolean }> {
    const unreadOnly = options.unreadOnly === true;
    const limit = options.limit ?? 10;
    const offset = options.offset ?? 0;
    const where: { userId: string; isRead?: boolean } = { userId };
    if (unreadOnly) {
      where.isRead = false;
    }

    const [list, total, unreadCount] = await Promise.all([
      prisma.appNotification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.appNotification.count({ where }),
      prisma.appNotification.count({ where: { userId, isRead: false } }),
    ]);

    return {
      items: list.map((n) => ({
        id: n.id,
        title: n.title,
        body: n.body,
        type: n.type,
        isRead: n.isRead,
        actionUrl: n.actionUrl,
        createdAt: n.createdAt,
      })),
      total,
      unreadCount,
      hasMore: offset + list.length < total,
    };
  }

  public static async markAsRead(userId: string, notificationId: string): Promise<void> {
    await prisma.appNotification.updateMany({
      where: { id: notificationId, userId },
      data: { isRead: true },
    });
  }

  public static async markAllAsRead(userId: string): Promise<void> {
    await prisma.appNotification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
  }

  private static async dispatchEmail(
    userId: string,
    userEmail: string,
    pref: any,
    notification: AppNotificationDto
  ) {
    const to = pref?.emailAddress || userEmail;
    const personalOverride = pref?.smtpHost
      ? {
          smtpHost: pref.smtpHost,
          smtpPort: pref.smtpPort,
          smtpSecure: pref.smtpSecure,
          smtpUser: pref.smtpUser,
          smtpPass: pref?.smtpPassEncrypted
            ? decryptSensitiveValue(pref.smtpPassEncrypted)
            : undefined,
          smtpFrom: pref.smtpFrom,
        }
      : null;

    const result = await EmailService.sendNotificationEmail({
      toEmail: to,
      title: notification.title,
      body: notification.body,
      type: notification.type,
      actionUrl: notification.actionUrl,
      userId,
      personalOverride,
    });

    await this.logDelivery(
      userId,
      notification.id,
      'EMAIL',
      to,
      result.sent ? 'DELIVERED' : 'FAILED',
      result.sent ? undefined : result.error || 'SMTP send failed'
    );
  }

  private static async dispatchExternalChannels(
    userId: string,
    pref: any,
    notification: AppNotificationDto,
    urgent: boolean,
    forceChannels?: NotificationTestChannel[],
    slackActions?: SendNotificationPayload['slackActions']
  ) {
    const isSingleChannelForce = forceChannels && !forceChannels.includes('ALL');
    const shouldSend = (channel: NotificationTestChannel, enabledFlag?: boolean) =>
      isSingleChannelForce ? forceChannels.includes(channel) : !!enabledFlag;

    const appBase = (env.APP_URL || env.CORS_ORIGIN || 'http://localhost:4200')
      .split(',')[0]
      .trim()
      .replace(/\/$/, '');
    const actionLink = notification.actionUrl?.startsWith('http')
      ? notification.actionUrl
      : `${appBase}${notification.actionUrl || '/dashboard'}`;

    const jobs: Promise<void>[] = [];

    // 1. ntfy.sh / Mobile & Desktop Push Relay
    if (shouldSend('NTFY', pref?.ntfyEnabled)) {
      jobs.push(
        (async () => {
          if (!pref?.ntfyTopicUrl) {
            await this.logDelivery(userId, notification.id, 'NTFY', null, 'FAILED', 'ntfy topic URL not configured');
            return;
          }
          try {
            const headers: Record<string, string> = {
              Title: notification.title.replace(/[^\x20-\x7E]/g, '').trim() || 'Nxt Work Suite Alert',
              Priority: urgent ? 'high' : 'default',
              Click: actionLink,
              Tags: 'bell,leaddesk',
            };
            if (pref.ntfyTokenEncrypted) {
              headers['Authorization'] = `Bearer ${decryptSensitiveValue(pref.ntfyTokenEncrypted)}`;
            }
            const res = await safeFetch(pref.ntfyTopicUrl, {
              method: 'POST',
              headers,
              body: `${notification.body}\n\nOpen: ${actionLink}`,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await this.logDelivery(userId, notification.id, 'NTFY', maskUrl(pref.ntfyTopicUrl), 'DELIVERED');
          } catch (err: any) {
            await this.logDelivery(userId, notification.id, 'NTFY', maskUrl(pref.ntfyTopicUrl), 'FAILED', err.message);
          }
        })()
      );
    }

    // 2. Slack Incoming Webhook
    if (shouldSend('SLACK', pref?.slackEnabled)) {
      jobs.push(
        (async () => {
          if (!pref?.slackWebhookUrl) {
            await this.logDelivery(userId, notification.id, 'SLACK', null, 'FAILED', 'Slack webhook URL not configured');
            return;
          }
          try {
            const slackText = `*${notification.title}*\n${notification.body}\n<${actionLink}|Open in Nxt Work Suite>`;
            const res = await safeFetch(pref.slackWebhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: slackText,
                ...(slackActions?.length
                  ? {
                      blocks: [
                        { type: 'section', text: { type: 'mrkdwn', text: slackText.slice(0, 3000) } },
                        {
                          type: 'actions',
                          elements: slackActions.map((action) => ({
                            type: 'button',
                            action_id: action.actionId,
                            value: action.value,
                            text: { type: 'plain_text', text: action.label.slice(0, 75) },
                          })),
                        },
                      ],
                    }
                  : {}),
              }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await this.logDelivery(userId, notification.id, 'SLACK', maskUrl(pref.slackWebhookUrl), 'DELIVERED');
          } catch (err: any) {
            await this.logDelivery(userId, notification.id, 'SLACK', maskUrl(pref.slackWebhookUrl), 'FAILED', err.message);
          }
        })()
      );
    }

    // 3. Discord Webhook
    if (shouldSend('DISCORD', pref?.discordEnabled)) {
      jobs.push(
        (async () => {
          if (!pref?.discordWebhookUrl) {
            await this.logDelivery(userId, notification.id, 'DISCORD', null, 'FAILED', 'Discord webhook URL not configured');
            return;
          }
          try {
            const res = await safeFetch(pref.discordWebhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                embeds: [
                  {
                    title: notification.title,
                    description: notification.body,
                    url: actionLink,
                    color: urgent ? 15158332 : 3447003,
                    footer: { text: `Nxt Work Suite • ${notification.type}` },
                    timestamp: new Date().toISOString(),
                  },
                ],
              }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await this.logDelivery(userId, notification.id, 'DISCORD', maskUrl(pref.discordWebhookUrl), 'DELIVERED');
          } catch (err: any) {
            await this.logDelivery(userId, notification.id, 'DISCORD', maskUrl(pref.discordWebhookUrl), 'FAILED', err.message);
          }
        })()
      );
    }

    // 4. Microsoft Teams Webhook
    if (shouldSend('TEAMS', pref?.teamsEnabled)) {
      jobs.push(
        (async () => {
          if (!pref?.teamsWebhookUrl) {
            await this.logDelivery(userId, notification.id, 'TEAMS', null, 'FAILED', 'Microsoft Teams webhook URL not configured');
            return;
          }
          try {
            const res = await safeFetch(pref.teamsWebhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                '@type': 'MessageCard',
                '@context': 'http://schema.org/extensions',
                themeColor: urgent ? 'DC2626' : '2563EB',
                summary: notification.title,
                sections: [
                  {
                    activityTitle: notification.title,
                    activitySubtitle: `Nxt Work Suite • ${notification.type}`,
                    text: notification.body,
                  },
                ],
                potentialAction: [
                  {
                    '@type': 'OpenUri',
                    name: 'Open in Nxt Work Suite',
                    targets: [{ os: 'default', uri: actionLink }],
                  },
                ],
              }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await this.logDelivery(userId, notification.id, 'TEAMS', maskUrl(pref.teamsWebhookUrl), 'DELIVERED');
          } catch (err: any) {
            await this.logDelivery(userId, notification.id, 'TEAMS', maskUrl(pref.teamsWebhookUrl), 'FAILED', err.message);
          }
        })()
      );
    }

    // 5. Telegram Bot API
    if (shouldSend('TELEGRAM', pref?.telegramEnabled)) {
      jobs.push(
        (async () => {
          if (!pref?.telegramBotTokenEncrypted || !pref?.telegramChatId) {
            await this.logDelivery(userId, notification.id, 'TELEGRAM', pref?.telegramChatId || null, 'FAILED', 'Telegram bot token or chat ID not configured');
            return;
          }
          try {
            const botToken = decryptSensitiveValue(pref.telegramBotTokenEncrypted);
            const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: pref.telegramChatId,
                parse_mode: 'HTML',
                text: `<b>${escapeHtml(notification.title)}</b>\n${escapeHtml(notification.body)}\n\n<a href="${escapeHtml(actionLink)}">Open in Nxt Work Suite</a>`,
              }),
            });
            if (!res.ok) {
              const errBody = await res.text();
              throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 120)}`);
            }
            await this.logDelivery(userId, notification.id, 'TELEGRAM', pref.telegramChatId, 'DELIVERED');
          } catch (err: any) {
            await this.logDelivery(userId, notification.id, 'TELEGRAM', pref?.telegramChatId || null, 'FAILED', err.message);
          }
        })()
      );
    }

    // 6. Custom JSON Webhook (with optional HMAC SHA-256 signature)
    if (shouldSend('WEBHOOK', pref?.webhookEnabled)) {
      jobs.push(
        (async () => {
          if (!pref?.webhookUrl) {
            await this.logDelivery(userId, notification.id, 'WEBHOOK', null, 'FAILED', 'Custom webhook URL not configured');
            return;
          }
          try {
            const payloadJson = JSON.stringify({
              id: notification.id,
              title: notification.title,
              body: notification.body,
              type: notification.type,
              actionUrl: actionLink,
              urgent,
              timestamp: new Date().toISOString(),
            });
            const headers: Record<string, string> = {
              'Content-Type': 'application/json',
            };
            if (pref.webhookSecretEncrypted) {
              const secret = decryptSensitiveValue(pref.webhookSecretEncrypted);
              const sig = crypto.createHmac('sha256', secret).update(payloadJson).digest('hex');
              headers['X-LeadDesk-Signature'] = `sha256=${sig}`;
            }
            const res = await safeFetch(pref.webhookUrl, {
              method: 'POST',
              headers,
              body: payloadJson,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await this.logDelivery(userId, notification.id, 'WEBHOOK', maskUrl(pref.webhookUrl), 'DELIVERED');
          } catch (err: any) {
            await this.logDelivery(userId, notification.id, 'WEBHOOK', maskUrl(pref.webhookUrl), 'FAILED', err.message);
          }
        })()
      );
    }

    await Promise.allSettled(jobs);
  }

  public static async sendToUser(
    userId: string,
    payload: SendNotificationPayload
  ): Promise<AppNotificationDto> {
    const eventType = payload.type || 'GENERAL';
    const isTestOverride = !!payload.forceChannels && payload.forceChannels.length > 0;

    const [user, pref] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { email: true, timezone: true } }),
      prisma.notificationPreference.findUnique({ where: { userId } }),
    ]);

    // 1. Always persist In-App notification & emit live SSE event (unless disabled & not a manual test)
    const notification = await prisma.appNotification.create({
      data: {
        title: payload.title,
        body: payload.body,
        type: eventType,
        actionUrl: payload.actionUrl || null,
        pullRequestWatchId: payload.pullRequestWatchId || null,
        userId,
      },
    });

    const dto: AppNotificationDto = {
      id: notification.id,
      title: notification.title,
      body: notification.body,
      type: notification.type,
      isRead: notification.isRead,
      actionUrl: notification.actionUrl,
      createdAt: notification.createdAt,
    };

    const inAppEnabled = pref?.inAppEnabled ?? true;
    if (inAppEnabled || isTestOverride) {
      notificationSseHub.emit(userId, 'notification', dto);
      await this.logDelivery(userId, dto.id, 'IN_APP', 'In-App & SSE Stream', 'DELIVERED');
    }

    // Check event filter & quiet hours for outbound/push channels (skipped on explicit test)
    if (!isTestOverride && pref) {
      if (pref.enabledTypes.length > 0 && !pref.enabledTypes.includes(eventType)) {
        return dto;
      }

      const inQuiet =
        pref.quietHoursEnabled &&
        isWithinQuietHours(user?.timezone || 'UTC', pref.quietHoursStart, pref.quietHoursEnd);
      if (inQuiet && !(payload.urgent && pref.bypassQuietForUrgent)) {
        await this.logDelivery(userId, dto.id, 'WEB_PUSH', 'Quiet Hours', 'SKIPPED_QUIET_HOURS');
        return dto;
      }
    }

    const force = payload.forceChannels;
    const isSingleForce = force && !force.includes('ALL');
    const webPushAllowed = isSingleForce
      ? force.includes('WEB_PUSH')
      : (pref?.webPushEnabled ?? true);
    const emailAllowed = isSingleForce
      ? force.includes('EMAIL')
      : !!pref?.emailEnabled;

    // 2. Dispatch Background Web Push across ALL subscribed browsers/devices
    if (webPushAllowed) {
      const subscriptions = await prisma.pushSubscription.findMany({ where: { userId } });

      if (subscriptions.length === 0 && force?.includes('WEB_PUSH')) {
        await this.logDelivery(
          userId,
          dto.id,
          'WEB_PUSH',
          null,
          'FAILED',
          'No browser or device push subscriptions registered yet'
        );
      } else if (subscriptions.length > 0) {
        const pushPayload = JSON.stringify({
          notification: {
            title: payload.title,
            body: payload.body,
            icon: '/icons/icon-192.svg',
            badge: '/icons/badge-72.svg',
            tag: `leaddesk-${eventType.toLowerCase()}-${dto.id}`,
            renotify: true,
            requireInteraction: !!payload.urgent,
            data: {
              url: payload.actionUrl || '/dashboard',
              id: dto.id,
              type: eventType,
              ...(payload.data || {}),
            },
          },
        });

        await Promise.allSettled(
          subscriptions.map(async (sub) => {
            try {
              await sendWebPush(
                {
                  endpoint: sub.endpoint,
                  keys: { p256dh: sub.p256dh, auth: sub.auth },
                },
                pushPayload
              );
              await prisma.pushSubscription
                .update({
                  where: { id: sub.id },
                  data: { lastSuccessAt: new Date(), lastError: null },
                })
                .catch(() => {});
              await this.logDelivery(
                userId,
                dto.id,
                'WEB_PUSH',
                sub.deviceName || sub.browser || 'Browser',
                'DELIVERED'
              );
            } catch (err: any) {
              if (err.statusCode === 410 || err.statusCode === 404) {
                await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
              } else {
                await prisma.pushSubscription
                  .update({
                    where: { id: sub.id },
                    data: { lastError: err.message || 'Push delivery error' },
                  })
                  .catch(() => {});
              }
              await this.logDelivery(
                userId,
                dto.id,
                'WEB_PUSH',
                sub.deviceName || 'Browser',
                'FAILED',
                err.message || 'Push delivery error'
              );
            }
          })
        );
      }
    }

    // 3. Dispatch Email
    if (emailAllowed && user?.email) {
      await this.dispatchEmail(userId, user.email, pref, payload.emailBody ? { ...dto, body: payload.emailBody } : dto);
    }

    // 4. Dispatch Cross-Device / Team Webhooks (ntfy, Slack, Discord, Teams, Telegram, Custom Webhook)
    await this.dispatchExternalChannels(userId, pref, dto, !!payload.urgent, force, payload.slackActions);

    return dto;
  }
}
