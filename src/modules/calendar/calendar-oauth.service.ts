// ai_generated_code: 2-way Google Calendar and Microsoft 365 Graph OAuth sync with encrypted token storage
import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { env } from '../../config/env';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import { safeFetch } from '../../common/security/ssrf';
import { getTimezoneOffsetMinutes } from '../../common/timezone';

type Provider = 'GOOGLE' | 'MICROSOFT';

type TenantOAuthApp = {
  googleClientId: string | null;
  googleClientSecret: string | null;
  microsoftClientId: string | null;
  microsoftClientSecret: string | null;
  microsoftTenantId: string;
};

type RemoteEvent = {
  id: string;
  uid: string;
  title: string;
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  location: string | null;
  notes: string;
  localKey: string | null;
};

type PushItem = { localKey: string; title: string; startAt: Date; endAt: Date; description: string };

const PUSH_NOTE = 'Synced from Nxt Work Suite';
const FOCUS_NOTE = 'Nxt Work Suite focus-time shield';
const FOCUS_PREFIX = 'focus-';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PAGES = 40;
const MICROSOFT_PREFER = 'IdType="ImmutableId", outlook.timezone="UTC"';

class ReconnectRequiredError extends Error {}

const RECONNECT_MESSAGE = 'The calendar provider no longer accepts this connection. Connect the calendar again.';

export class CalendarOAuthService {
  public static redirectUri(provider: Provider): string {
    const base = (env.APP_URL || env.CORS_ORIGIN || 'http://localhost:4200')
      .split(',')[0]
      .trim()
      .replace(/\/$/, '');
    const slug = provider === 'GOOGLE' ? 'google' : 'microsoft';
    return `${base}/api/v1/calendar/oauth/callback/${slug}`;
  }

  public static async getOrgOAuthConfig(orgId: string) {
    const row = await prisma.organizationCalendarOAuthConfig.findUnique({ where: { orgId } });
    const googleClientId = row?.googleClientId || '';
    const microsoftClientId = row?.microsoftClientId || '';
    const hasGoogleClientSecret = !!row?.googleClientSecretEncrypted;
    const hasMicrosoftClientSecret = !!row?.microsoftClientSecretEncrypted;
    return {
      googleClientId,
      hasGoogleClientSecret,
      googleConfigured: Boolean(googleClientId && hasGoogleClientSecret),
      googleRedirectUri: this.redirectUri('GOOGLE'),
      microsoftClientId,
      hasMicrosoftClientSecret,
      microsoftTenantId: row?.microsoftTenantId || 'common',
      microsoftConfigured: Boolean(microsoftClientId && hasMicrosoftClientSecret),
      microsoftRedirectUri: this.redirectUri('MICROSOFT'),
    };
  }

  public static async upsertOrgOAuthConfig(
    orgId: string,
    input: {
      googleClientId?: string | null;
      googleClientSecret?: string | null;
      microsoftClientId?: string | null;
      microsoftClientSecret?: string | null;
      microsoftTenantId?: string | null;
    }
  ) {
    const existing = await prisma.organizationCalendarOAuthConfig.findUnique({ where: { orgId } });
    const data: Record<string, any> = {};

    if (input.googleClientId !== undefined) {
      data.googleClientId = (input.googleClientId || '').trim() || null;
    }
    if (input.microsoftClientId !== undefined) {
      data.microsoftClientId = (input.microsoftClientId || '').trim() || null;
    }
    if (input.microsoftTenantId !== undefined) {
      data.microsoftTenantId = (input.microsoftTenantId || '').trim() || 'common';
    }

    if (input.googleClientSecret !== undefined) {
      if (input.googleClientSecret === null) {
        data.googleClientSecretEncrypted = null;
      } else if (String(input.googleClientSecret).trim() !== '') {
        data.googleClientSecretEncrypted = encryptSensitiveValue(String(input.googleClientSecret).trim());
      }
    }
    if (input.microsoftClientSecret !== undefined) {
      if (input.microsoftClientSecret === null) {
        data.microsoftClientSecretEncrypted = null;
      } else if (String(input.microsoftClientSecret).trim() !== '') {
        data.microsoftClientSecretEncrypted = encryptSensitiveValue(String(input.microsoftClientSecret).trim());
      }
    }

    await prisma.organizationCalendarOAuthConfig.upsert({
      where: { orgId },
      create: {
        orgId,
        googleClientId: data.googleClientId ?? existing?.googleClientId ?? null,
        googleClientSecretEncrypted: data.googleClientSecretEncrypted ?? existing?.googleClientSecretEncrypted ?? null,
        microsoftClientId: data.microsoftClientId ?? existing?.microsoftClientId ?? null,
        microsoftClientSecretEncrypted: data.microsoftClientSecretEncrypted ?? existing?.microsoftClientSecretEncrypted ?? null,
        microsoftTenantId: data.microsoftTenantId ?? existing?.microsoftTenantId ?? 'common',
      },
      update: data,
    });

    return this.getOrgOAuthConfig(orgId);
  }

  // ai_generated_code: browserNonce is also kept in a cookie, so a sign-in link opened by someone else cannot attach their calendar
  public static async buildAuthUrl(
    provider: Provider,
    userId: string,
    orgId: string,
    browserNonce: string
  ): Promise<string> {
    const app = await this.requireTenantApp(orgId, provider);
    const state = this.signState({ userId, orgId, provider, nonce: browserNonce, exp: String(Date.now() + STATE_TTL_MS) });
    const redirectUri = this.redirectUri(provider);
    if (provider === 'GOOGLE') {
      const params = new URLSearchParams({
        client_id: app.googleClientId || '',
        redirect_uri: redirectUri,
        response_type: 'code',
        access_type: 'offline',
        prompt: 'consent',
        scope: 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.email',
        state,
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
    const params = new URLSearchParams({
      client_id: app.microsoftClientId || '',
      redirect_uri: redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: 'offline_access Calendars.ReadWrite User.Read',
      state,
    });
    return `https://login.microsoftonline.com/${encodeURIComponent(app.microsoftTenantId)}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  public static async handleCallback(provider: Provider, code: string, state: string, browserNonce?: string) {
    const parsed = this.verifyState(state);
    if (!browserNonce || browserNonce !== parsed.nonce) {
      throw new Error('This sign-in was started in another browser. Connect the calendar again.');
    }
    if (parsed.provider !== provider) throw new Error('OAuth state provider mismatch.');
    const tokens = provider === 'GOOGLE'
      ? await this.exchangeGoogle(parsed.orgId, code)
      : await this.exchangeMicrosoft(parsed.orgId, code);
    const email = provider === 'GOOGLE' ? await this.googleEmail(tokens.accessToken) : await this.microsoftEmail(tokens.accessToken);
    const existing = await prisma.calendarConnection.findUnique({
      where: { userId_orgId_provider: { userId: parsed.userId, orgId: parsed.orgId, provider } },
    });
    const data = {
      orgId: parsed.orgId,
      userId: parsed.userId,
      provider,
      accountEmail: email,
      accessTokenEncrypted: encryptSensitiveValue(tokens.accessToken),
      refreshTokenEncrypted: tokens.refreshToken ? encryptSensitiveValue(tokens.refreshToken) : existing?.refreshTokenEncrypted || null,
      tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn || 3600) * 1000),
      needsReconnect: false,
      lastSyncError: null,
    };
    // Imported events belong to the previous account when a different one is connected
    if (existing && existing.accountEmail !== email) {
      await prisma.calendarEvent.deleteMany({
        where: { userId: parsed.userId, orgId: parsed.orgId, sourceSystem: provider },
      });
    }
    if (existing) {
      await prisma.calendarConnection.update({ where: { id: existing.id }, data });
    } else {
      await prisma.calendarConnection.create({ data });
    }
    // The calendar is connected at this point; a failed first sync is shown in settings and tried again later
    await this.syncConnection(parsed.userId, parsed.orgId, provider).catch((err) =>
      console.error(`First ${provider} calendar sync failed:`, err.message)
    );
    return { provider, accountEmail: email };
  }

  public static async listConnections(userId: string, orgId: string) {
    return prisma.calendarConnection.findMany({
      where: { userId, orgId },
      select: {
        id: true,
        provider: true,
        accountEmail: true,
        calendarId: true,
        autoShieldFocusTime: true,
        focusBlockMinutes: true,
        lastSyncedAt: true,
        lastSyncError: true,
        needsReconnect: true,
      },
    });
  }

  // ai_generated_code: remove the saved tokens and imported events; events already added to the provider's calendar stay there
  public static async disconnect(userId: string, orgId: string, provider: Provider): Promise<boolean> {
    const conn = await prisma.calendarConnection.findUnique({
      where: { userId_orgId_provider: { userId, orgId, provider } },
    });
    if (!conn) return false;
    if (provider === 'GOOGLE') {
      const token = decryptSensitiveValue(conn.refreshTokenEncrypted || conn.accessTokenEncrypted);
      await safeFetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      }).catch((err) => console.error('Google token revocation failed:', err.message));
    }
    await prisma.$transaction([
      prisma.calendarEvent.deleteMany({ where: { userId, orgId, sourceSystem: provider } }),
      prisma.calendarConnection.delete({ where: { id: conn.id } }),
    ]);
    return true;
  }

  public static async syncAllDue() {
    const connections = await prisma.calendarConnection.findMany({
      where: { needsReconnect: false, user: { isActive: true }, organization: { status: 'ACTIVE' } },
      take: 50,
      orderBy: { lastAttemptAt: { sort: 'asc', nulls: 'first' } },
      select: { id: true, userId: true, orgId: true, provider: true },
    });
    for (const conn of connections) {
      const membership = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId: conn.orgId, userId: conn.userId } },
        select: { isActive: true },
      });
      if (!membership?.isActive) {
        await prisma.calendarConnection.update({ where: { id: conn.id }, data: { lastAttemptAt: new Date() } });
        continue;
      }
      await this.syncConnection(conn.userId, conn.orgId, conn.provider as Provider).catch((err) =>
        console.error(`Calendar sync failed for connection ${conn.id}:`, err.message)
      );
    }
  }

  public static async syncConnection(userId: string, orgId: string, provider: Provider) {
    const conn = await prisma.calendarConnection.findUnique({
      where: { userId_orgId_provider: { userId, orgId, provider } },
      include: { user: { select: { timezone: true } } },
    });
    if (!conn) throw new Error('Calendar connection not found');
    await prisma.calendarConnection.update({ where: { id: conn.id }, data: { lastAttemptAt: new Date() } });

    try {
      const accessToken = await this.ensureAccessToken(conn);
      const now = new Date();
      const from = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const to = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
      const owner = { userId, orgId, provider, accountEmail: conn.accountEmail || '' };

      const pulled =
        provider === 'GOOGLE'
          ? await this.pullGoogle(accessToken, conn.calendarId, from.toISOString(), to.toISOString())
          : await this.pullMicrosoft(accessToken, from.toISOString(), to.toISOString());

      const pushResult = await this.pushMeetings(owner, accessToken, conn.calendarId, pulled.events, from, to);
      const removed = await this.saveImportedEvents(owner, pulled.events, pulled.complete, from, to);

      if (conn.autoShieldFocusTime) {
        await this.shieldFocusTime(owner, accessToken, conn.calendarId, conn.focusBlockMinutes, conn.user.timezone);
      }

      await prisma.calendarConnection.update({
        where: { id: conn.id },
        data: {
          lastSyncedAt: new Date(),
          needsReconnect: false,
          lastSyncError: pushResult.failed > 0 ? `${pushResult.failed} meeting(s) could not be sent to the calendar.` : null,
        },
      });
      return { imported: pulled.events.length, removed, ...pushResult };
    } catch (err: any) {
      await prisma.calendarConnection.updateMany({
        where: { id: conn.id },
        data: {
          lastSyncError: String(err.message || 'Calendar sync failed').slice(0, 500),
          ...(err instanceof ReconnectRequiredError ? { needsReconnect: true } : {}),
        },
      });
      throw err;
    }
  }

  // Save provider events and drop the ones that were deleted there. Copies of our own meetings are not imported.
  private static async saveImportedEvents(
    owner: { userId: string; orgId: string; provider: Provider; accountEmail: string },
    events: RemoteEvent[],
    complete: boolean,
    from: Date,
    to: Date
  ): Promise<number> {
    const { userId, orgId, provider } = owner;
    const links = await prisma.calendarSyncLink.findMany({
      where: { ...owner, NOT: { localKey: { startsWith: FOCUS_PREFIX } } },
      select: { externalEventId: true },
    });
    const ownIds = new Set(links.map((l) => l.externalEventId));
    const imported = events.filter(
      (e) => !ownIds.has(e.id) && (!e.localKey || e.localKey.startsWith(FOCUS_PREFIX))
    );

    for (const event of imported) {
      const data = {
        title: event.title,
        startAt: event.startAt,
        endAt: event.endAt,
        allDay: event.allDay,
        description: event.location,
      };
      await prisma.calendarEvent.upsert({
        where: { userId_orgId_externalUid: { userId, orgId, externalUid: event.uid } },
        update: data,
        create: { ...data, userId, orgId, eventType: 'OTHER', sourceSystem: provider, externalUid: event.uid },
      });
    }

    if (!complete) return 0;
    const result = await prisma.calendarEvent.deleteMany({
      where: {
        userId,
        orgId,
        sourceSystem: provider,
        startAt: { gte: from, lte: to },
        externalUid: { notIn: imported.map((e) => e.uid) },
      },
    });
    return result.count;
  }

  // ai_generated_code: create, update or remove the provider copy of each local meeting, tracked through CalendarSyncLink
  private static async pushMeetings(
    owner: { userId: string; orgId: string; provider: Provider; accountEmail: string },
    accessToken: string,
    calendarId: string,
    remote: RemoteEvent[],
    from: Date,
    to: Date
  ): Promise<{ pushed: number; failed: number }> {
    const { userId, orgId } = owner;
    const links = await prisma.calendarSyncLink.findMany({
      where: { ...owner, NOT: { localKey: { startsWith: FOCUS_PREFIX } } },
      orderBy: { updatedAt: 'desc' },
      take: 1000,
    });
    const linkByKey = new Map(links.map((l) => [l.localKey, l]));
    const meetings = await prisma.meeting.findMany({
      where: {
        userId,
        orgId,
        status: { not: 'CANCELLED' },
        OR: [
          { status: 'SCHEDULED', startedAt: { gte: from, lte: to } },
          { id: { in: links.map((l) => l.localKey) } },
        ],
      },
      orderBy: { startedAt: 'asc' },
    });
    const activeKeys = new Set(meetings.map((m) => m.id));
    let pushed = 0;
    let failed = 0;

    for (const link of links) {
      if (activeKeys.has(link.localKey)) continue;
      const res = await this.providerRequest(owner.provider, accessToken, calendarId, 'DELETE', link.externalEventId);
      if (res.ok || res.status === 404 || res.status === 410) {
        await prisma.calendarSyncLink.deleteMany({ where: { id: link.id } });
      } else {
        failed++;
      }
    }

    for (const meeting of meetings) {
      const item: PushItem = {
        localKey: meeting.id,
        title: meeting.title,
        startAt: meeting.startedAt,
        endAt:
          meeting.endedAt && meeting.endedAt > meeting.startedAt
            ? meeting.endedAt
            : new Date(meeting.startedAt.getTime() + 30 * 60 * 1000),
        description: meeting.description || PUSH_NOTE,
      };
      let link = linkByKey.get(meeting.id);
      if (!link) {
        // Events sent before links existed are recognised here instead of being added again
        const known = remote.find(
          (e) =>
            e.localKey === meeting.id ||
            (owner.provider === 'MICROSOFT' &&
              e.title === item.title &&
              e.startAt.getTime() === item.startAt.getTime() &&
              e.notes.startsWith(item.description.trim().slice(0, 60)))
        );
        if (known) {
          link = await this.saveLink(owner, item, known.id);
          continue;
        }
      }
      const outcome = await this.pushItem(owner, accessToken, calendarId, item, link);
      if (outcome === 'pushed') pushed++;
      if (outcome === 'failed') failed++;
    }
    return { pushed, failed };
  }

  private static contentHash(item: PushItem): string {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify([item.title, item.startAt, item.endAt, item.description]))
      .digest('hex');
  }

  private static saveLink(
    owner: { userId: string; orgId: string; provider: Provider; accountEmail: string },
    item: PushItem,
    externalEventId: string
  ) {
    const contentHash = this.contentHash(item);
    return prisma.calendarSyncLink.upsert({
      where: { userId_orgId_provider_accountEmail_localKey: { ...owner, localKey: item.localKey } },
      update: { externalEventId, contentHash },
      create: { ...owner, localKey: item.localKey, externalEventId, contentHash },
    });
  }

  private static async pushItem(
    owner: { userId: string; orgId: string; provider: Provider; accountEmail: string },
    accessToken: string,
    calendarId: string,
    item: PushItem,
    link?: { externalEventId: string; contentHash: string }
  ): Promise<'pushed' | 'unchanged' | 'failed'> {
    const { provider } = owner;
    if (link) {
      if (link.contentHash === this.contentHash(item)) return 'unchanged';
      const res = await this.providerRequest(
        provider,
        accessToken,
        calendarId,
        'PATCH',
        link.externalEventId,
        this.eventBody(provider, item)
      );
      // The user deleted this event in their calendar, so it is not added again
      const goneByUser = res.status === 404 || res.status === 410;
      if (!res.ok && !goneByUser) return 'failed';
      await this.saveLink(owner, item, link.externalEventId);
      return goneByUser ? 'unchanged' : 'pushed';
    }

    const body = this.eventBody(provider, item);
    if (provider === 'GOOGLE') {
      // A fixed id makes a repeated or simultaneous request fail with 409 instead of adding a second event
      const id = `ld${crypto.createHash('sha256').update(`${owner.orgId}:${item.localKey}`).digest('hex').slice(0, 40)}`;
      let res = await this.providerRequest(provider, accessToken, calendarId, 'POST', null, { ...body, id });
      if (res.status === 409) {
        res = await this.providerRequest(provider, accessToken, calendarId, 'PATCH', id, body);
      }
      if (!res.ok) return 'failed';
      await this.saveLink(owner, item, id);
      return 'pushed';
    }

    const transactionId = crypto
      .createHash('sha256')
      .update(`${owner.orgId}:${item.localKey}:${Math.floor(Date.now() / 3_600_000)}`)
      .digest('hex')
      .slice(0, 36);
    const res = await this.providerRequest(provider, accessToken, calendarId, 'POST', null, { ...body, transactionId });
    const json: any = res.ok ? await res.json() : null;
    if (!json?.id) return 'failed';
    await this.saveLink(owner, item, json.id);
    return 'pushed';
  }

  private static eventBody(provider: Provider, item: PushItem): Record<string, unknown> {
    if (provider === 'GOOGLE') {
      return {
        summary: item.title,
        description: item.description,
        start: { dateTime: item.startAt.toISOString() },
        end: { dateTime: item.endAt.toISOString() },
        extendedProperties: { private: { nxtMeetingId: item.localKey } },
      };
    }
    return {
      subject: item.title,
      body: { contentType: 'Text', content: item.description },
      start: { dateTime: item.startAt.toISOString().replace('Z', ''), timeZone: 'UTC' },
      end: { dateTime: item.endAt.toISOString().replace('Z', ''), timeZone: 'UTC' },
    };
  }

  private static async providerRequest(
    provider: Provider,
    accessToken: string,
    calendarId: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    eventId: string | null,
    body?: Record<string, unknown>
  ) {
    const base =
      provider === 'GOOGLE'
        ? `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`
        : 'https://graph.microsoft.com/v1.0/me/events';
    const res = await safeFetch(eventId ? `${base}/${encodeURIComponent(eventId)}` : base, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(provider === 'MICROSOFT' ? { Prefer: MICROSOFT_PREFER } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw new ReconnectRequiredError(RECONNECT_MESSAGE);
    return res;
  }

  public static async updateShield(userId: string, orgId: string, provider: Provider, autoShieldFocusTime: boolean, focusBlockMinutes?: number) {
    return prisma.calendarConnection.update({
      where: { userId_orgId_provider: { userId, orgId, provider } },
      data: {
        autoShieldFocusTime,
        ...(focusBlockMinutes ? { focusBlockMinutes } : {}),
      },
    });
  }

  // ai_generated_code: one focus block per working day, in the next free hour between 09:00 and 18:00 of the user's day
  private static async shieldFocusTime(
    owner: { userId: string; orgId: string; provider: Provider; accountEmail: string },
    accessToken: string,
    calendarId: string,
    minutes: number,
    timezone: string
  ) {
    const { userId, orgId } = owner;
    const localNow = new Date(Date.now() + getTimezoneOffsetMinutes(timezone, new Date()) * 60_000);
    const localKey = `${FOCUS_PREFIX}${localNow.toISOString().slice(0, 10)}`;
    if ([0, 6].includes(localNow.getUTCDay())) return;
    const existing = await prisma.calendarSyncLink.findUnique({
      where: { userId_orgId_provider_accountEmail_localKey: { ...owner, localKey } },
    });
    if (existing) return;

    const nextHour = Math.max(9, localNow.getUTCHours() + 1);
    for (let hour = nextHour; hour * 60 + minutes <= 18 * 60; hour++) {
      const startAt = new Date(
        Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), hour) -
          getTimezoneOffsetMinutes(timezone, new Date()) * 60_000
      );
      const endAt = new Date(startAt.getTime() + minutes * 60_000);
      const [event, meeting] = await Promise.all([
        prisma.calendarEvent.findFirst({
          where: { userId, orgId, allDay: false, startAt: { lt: endAt }, endAt: { gt: startAt } },
          select: { id: true },
        }),
        prisma.meeting.findFirst({
          where: {
            userId,
            orgId,
            status: 'SCHEDULED',
            startedAt: { lt: endAt },
            OR: [
              { endedAt: { gt: startAt } },
              { endedAt: null, startedAt: { gt: new Date(startAt.getTime() - 30 * 60_000) } },
            ],
          },
          select: { id: true },
        }),
      ]);
      if (event || meeting) continue;
      await this.pushItem(owner, accessToken, calendarId, {
        localKey,
        title: 'Protected Deep Work',
        startAt,
        endAt,
        description: FOCUS_NOTE,
      });
      return;
    }
  }

  // ai_generated_code: find extra copies added by earlier versions. Google copies carry the meeting id; Microsoft copies are
  // recognised by our own text or a matching local meeting. Used by scripts/remove-duplicate-calendar-events.ts.
  public static async removeDuplicateCopies(userId: string, orgId: string, provider: Provider, apply: boolean) {
    const conn = await prisma.calendarConnection.findUnique({
      where: { userId_orgId_provider: { userId, orgId, provider } },
    });
    if (!conn) return [];
    const accessToken = await this.ensureAccessToken(conn);
    const from = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const to = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    const { events } =
      provider === 'GOOGLE'
        ? await this.pullGoogle(accessToken, conn.calendarId, from.toISOString(), to.toISOString())
        : await this.pullMicrosoft(accessToken, from.toISOString(), to.toISOString());
    const links = await prisma.calendarSyncLink.findMany({
      where: { userId, orgId, provider, accountEmail: conn.accountEmail || '' },
      select: { externalEventId: true },
    });
    const linked = new Set(links.map((l) => l.externalEventId));
    const meetings = await prisma.meeting.findMany({
      where: { userId, orgId, startedAt: { gte: from, lte: to } },
      select: { title: true, startedAt: true, description: true },
    });

    const groups = new Map<string, RemoteEvent[]>();
    for (const event of events) {
      const ours =
        provider === 'GOOGLE'
          ? Boolean(event.localKey)
          : event.notes.startsWith(PUSH_NOTE) ||
            event.notes.startsWith(FOCUS_NOTE) ||
            meetings.some(
              (m) =>
                m.description?.trim() &&
                m.title === event.title &&
                m.startedAt.getTime() === event.startAt.getTime() &&
                event.notes.startsWith(m.description.trim().slice(0, 60))
            );
      if (!ours) continue;
      const key = event.localKey || JSON.stringify([event.title, event.startAt, event.endAt]);
      groups.set(key, [...(groups.get(key) || []), event]);
    }

    const result: Array<{ title: string; startAt: Date; extra: number; removed: number }> = [];
    for (const copies of groups.values()) {
      if (copies.length < 2) continue;
      const keep = copies.find((e) => linked.has(e.id)) || copies[0];
      const extra = copies.filter((e) => e !== keep && !linked.has(e.id));
      if (extra.length === 0) continue;
      let removed = 0;
      for (const event of apply ? extra : []) {
        const res = await this.providerRequest(provider, accessToken, conn.calendarId, 'DELETE', event.id);
        if (res.ok || res.status === 404 || res.status === 410) removed++;
      }
      result.push({ title: keep.title, startAt: keep.startAt, extra: extra.length, removed });
    }
    return result;
  }

  private static async readPage(url: string, accessToken: string, headers: Record<string, string> = {}): Promise<any> {
    const res = await safeFetch(url, { headers: { Authorization: `Bearer ${accessToken}`, ...headers } });
    if (res.status === 401) throw new ReconnectRequiredError(RECONNECT_MESSAGE);
    if (!res.ok) throw new Error(`The calendar could not be read (HTTP ${res.status}).`);
    return res.json();
  }

  private static async pullGoogle(
    accessToken: string,
    calendarId: string,
    from: string,
    to: string
  ): Promise<{ events: RemoteEvent[]; complete: boolean }> {
    const events: RemoteEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
        timeMin: from,
        timeMax: to,
        ...(pageToken ? { pageToken } : {}),
      });
      const json = await this.readPage(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
        accessToken
      );
      for (const item of json.items || []) {
        const startAt = new Date(item.start?.dateTime || item.start?.date);
        const endAt = new Date(item.end?.dateTime || item.end?.date || startAt);
        if (item.status === 'cancelled' || Number.isNaN(startAt.getTime())) continue;
        events.push({
          id: item.id,
          uid: `google:${item.id}`,
          title: item.summary || 'Untitled event',
          startAt,
          endAt,
          allDay: Boolean(item.start?.date && !item.start?.dateTime),
          location: item.location || null,
          notes: item.description || '',
          localKey: item.extendedProperties?.private?.nxtMeetingId || null,
        });
      }
      pageToken = json.nextPageToken;
      if (!pageToken) return { events, complete: true };
    }
    return { events, complete: false };
  }

  private static async pullMicrosoft(
    accessToken: string,
    from: string,
    to: string
  ): Promise<{ events: RemoteEvent[]; complete: boolean }> {
    const events: RemoteEvent[] = [];
    // Graph returns UTC times without a suffix, which would otherwise be read as server time
    const toDate = (value?: string) => new Date(value && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? `${value}Z` : value || '');
    let url: string | undefined = `https://graph.microsoft.com/v1.0/me/calendarView?$top=200&startDateTime=${encodeURIComponent(from)}&endDateTime=${encodeURIComponent(to)}`;
    for (let page = 0; page < MAX_PAGES; page++) {
      const json: any = await this.readPage(url, accessToken, { Prefer: MICROSOFT_PREFER });
      for (const item of json.value || []) {
        const startAt = toDate(item.start?.dateTime);
        if (item.isCancelled || Number.isNaN(startAt.getTime())) continue;
        events.push({
          id: item.id,
          uid: `microsoft:${item.id}`,
          title: item.subject || 'Untitled event',
          startAt,
          endAt: toDate(item.end?.dateTime),
          allDay: Boolean(item.isAllDay),
          location: item.location?.displayName || null,
          notes: item.bodyPreview || '',
          localKey: null,
        });
      }
      url = json['@odata.nextLink'];
      if (!url) return { events, complete: true };
      if (!url.startsWith('https://graph.microsoft.com/')) throw new Error('Unexpected Microsoft Graph page address.');
    }
    return { events, complete: false };
  }

  private static async ensureAccessToken(conn: {
    id: string;
    orgId: string;
    provider: string;
    accessTokenEncrypted: string;
    refreshTokenEncrypted: string | null;
    tokenExpiresAt: Date | null;
  }) {
    if (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() > Date.now() + 60_000) {
      return decryptSensitiveValue(conn.accessTokenEncrypted);
    }
    if (!conn.refreshTokenEncrypted) throw new ReconnectRequiredError(RECONNECT_MESSAGE);
    const refreshToken = decryptSensitiveValue(conn.refreshTokenEncrypted);
    const tokens =
      conn.provider === 'GOOGLE'
        ? await this.refreshGoogle(conn.orgId, refreshToken)
        : await this.refreshMicrosoft(conn.orgId, refreshToken);
    await prisma.calendarConnection.update({
      where: { id: conn.id },
      data: {
        accessTokenEncrypted: encryptSensitiveValue(tokens.accessToken),
        // Microsoft replaces the refresh token on every use
        ...(tokens.refreshToken ? { refreshTokenEncrypted: encryptSensitiveValue(tokens.refreshToken) } : {}),
        tokenExpiresAt: new Date(Date.now() + (tokens.expiresIn || 3600) * 1000),
      },
    });
    return tokens.accessToken;
  }

  private static async loadTenantApp(orgId: string): Promise<TenantOAuthApp> {
    const row = await prisma.organizationCalendarOAuthConfig.findUnique({ where: { orgId } });
    let googleClientSecret: string | null = null;
    let microsoftClientSecret: string | null = null;
    if (row?.googleClientSecretEncrypted) {
      try {
        googleClientSecret = decryptSensitiveValue(row.googleClientSecretEncrypted);
      } catch {
        googleClientSecret = null;
      }
    }
    if (row?.microsoftClientSecretEncrypted) {
      try {
        microsoftClientSecret = decryptSensitiveValue(row.microsoftClientSecretEncrypted);
      } catch {
        microsoftClientSecret = null;
      }
    }
    return {
      googleClientId: row?.googleClientId || null,
      googleClientSecret,
      microsoftClientId: row?.microsoftClientId || null,
      microsoftClientSecret,
      microsoftTenantId: (row?.microsoftTenantId || 'common').trim() || 'common',
    };
  }

  private static async requireTenantApp(orgId: string, provider: Provider): Promise<TenantOAuthApp> {
    const app = await this.loadTenantApp(orgId);
    if (provider === 'GOOGLE') {
      if (!app.googleClientId || !app.googleClientSecret) {
        throw new Error('Google Calendar OAuth is not configured for this organization.');
      }
      return app;
    }
    if (!app.microsoftClientId || !app.microsoftClientSecret) {
      throw new Error('Microsoft 365 OAuth is not configured for this organization.');
    }
    return app;
  }

  private static async exchangeGoogle(orgId: string, code: string) {
    const app = await this.requireTenantApp(orgId, 'GOOGLE');
    const res = await safeFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: app.googleClientId || '',
        client_secret: app.googleClientSecret || '',
        redirect_uri: this.redirectUri('GOOGLE'),
        grant_type: 'authorization_code',
      }).toString(),
    });
    if (!res.ok) throw new Error('Google OAuth token exchange failed');
    const json: any = await res.json();
    return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresIn: json.expires_in };
  }

  private static async exchangeMicrosoft(orgId: string, code: string) {
    const app = await this.requireTenantApp(orgId, 'MICROSOFT');
    const res = await safeFetch(`https://login.microsoftonline.com/${encodeURIComponent(app.microsoftTenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: app.microsoftClientId || '',
        client_secret: app.microsoftClientSecret || '',
        redirect_uri: this.redirectUri('MICROSOFT'),
        grant_type: 'authorization_code',
      }).toString(),
    });
    if (!res.ok) throw new Error('Microsoft OAuth token exchange failed');
    const json: any = await res.json();
    return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresIn: json.expires_in };
  }

  private static async refreshGoogle(orgId: string, refreshToken: string) {
    const app = await this.requireTenantApp(orgId, 'GOOGLE');
    const res = await safeFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: app.googleClientId || '',
        client_secret: app.googleClientSecret || '',
        grant_type: 'refresh_token',
      }).toString(),
    });
    if (res.status === 400 || res.status === 401) throw new ReconnectRequiredError(RECONNECT_MESSAGE);
    if (!res.ok) throw new Error('Google token refresh failed');
    const json: any = await res.json();
    return {
      accessToken: json.access_token as string,
      refreshToken: json.refresh_token as string | undefined,
      expiresIn: json.expires_in as number | undefined,
    };
  }

  private static async refreshMicrosoft(orgId: string, refreshToken: string) {
    const app = await this.requireTenantApp(orgId, 'MICROSOFT');
    const res = await safeFetch(`https://login.microsoftonline.com/${encodeURIComponent(app.microsoftTenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: app.microsoftClientId || '',
        client_secret: app.microsoftClientSecret || '',
        grant_type: 'refresh_token',
      }).toString(),
    });
    if (res.status === 400 || res.status === 401) throw new ReconnectRequiredError(RECONNECT_MESSAGE);
    if (!res.ok) throw new Error('Microsoft token refresh failed');
    const json: any = await res.json();
    return {
      accessToken: json.access_token as string,
      refreshToken: json.refresh_token as string | undefined,
      expiresIn: json.expires_in as number | undefined,
    };
  }

  private static async googleEmail(accessToken: string) {
    const res = await safeFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const json: any = await res.json();
    return json.email || null;
  }

  private static async microsoftEmail(accessToken: string) {
    const res = await safeFetch('https://graph.microsoft.com/v1.0/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const json: any = await res.json();
    return json.mail || json.userPrincipalName || null;
  }

  private static signState(payload: Record<string, string>) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  private static verifyState(state: string) {
    const [body, sig] = String(state || '').split('.');
    const expected = crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(body || '').digest('base64url');
    const valid =
      Boolean(body && sig) &&
      sig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!valid) throw new Error('Invalid OAuth state');
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      userId: string;
      orgId: string;
      provider: Provider;
      nonce: string;
      exp: string;
    };
    if (!(Number(parsed.exp) > Date.now())) {
      throw new Error('The calendar sign-in took too long. Connect the calendar again.');
    }
    return parsed;
  }
}
