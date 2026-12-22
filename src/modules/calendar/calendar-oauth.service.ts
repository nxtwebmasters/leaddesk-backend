// ai_generated_code: 2-way Google Calendar and Microsoft 365 Graph OAuth sync with encrypted token storage
import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { env } from '../../config/env';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import { safeFetch } from '../../common/security/ssrf';

type Provider = 'GOOGLE' | 'MICROSOFT';

type TenantOAuthApp = {
  googleClientId: string | null;
  googleClientSecret: string | null;
  microsoftClientId: string | null;
  microsoftClientSecret: string | null;
  microsoftTenantId: string;
};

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

  public static async buildAuthUrl(provider: Provider, userId: string, orgId: string): Promise<string> {
    const app = await this.requireTenantApp(orgId, provider);
    const state = this.signState({ userId, orgId, provider, nonce: crypto.randomBytes(8).toString('hex') });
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

  public static async handleCallback(provider: Provider, code: string, state: string) {
    const parsed = this.verifyState(state);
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
    };
    if (existing) {
      await prisma.calendarConnection.update({ where: { id: existing.id }, data });
    } else {
      await prisma.calendarConnection.create({ data });
    }
    await this.syncConnection(parsed.userId, parsed.orgId, provider);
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
      },
    });
  }

  public static async syncAllDue() {
    const connections = await prisma.calendarConnection.findMany({ take: 50, orderBy: { lastSyncedAt: 'asc' } });
    for (const conn of connections) {
      await this.syncConnection(conn.userId, conn.orgId, conn.provider as Provider).catch(() => {});
    }
  }

  public static async syncConnection(userId: string, orgId: string, provider: Provider) {
    const conn = await prisma.calendarConnection.findUnique({
      where: { userId_orgId_provider: { userId, orgId, provider } },
    });
    if (!conn) throw new Error('Calendar connection not found');
    const accessToken = await this.ensureAccessToken(conn);
    const now = new Date();
    const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const to = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();

    const events =
      provider === 'GOOGLE'
        ? await this.pullGoogle(accessToken, conn.calendarId, from, to)
        : await this.pullMicrosoft(accessToken, from, to);

    for (const event of events) {
      await prisma.calendarEvent.upsert({
        where: { userId_externalUid: { userId, externalUid: event.uid } },
        update: {
          title: event.title,
          startAt: event.startAt,
          endAt: event.endAt,
          description: event.location || undefined,
          orgId: conn.orgId,
        },
        create: {
          userId,
          orgId: conn.orgId,
          title: event.title,
          startAt: event.startAt,
          endAt: event.endAt,
          description: event.location || null,
          eventType: 'OTHER',
          sourceSystem: provider,
          externalUid: event.uid,
        },
      });
    }

    const localMeetings = await prisma.meeting.findMany({
      where: { userId, orgId: conn.orgId, startedAt: { gte: new Date(from), lte: new Date(to) } },
      take: 40,
    });
    for (const meeting of localMeetings) {
      await this.pushMeeting(provider, accessToken, conn.calendarId, meeting).catch(() => {});
    }

    if (conn.autoShieldFocusTime) {
      await this.shieldFocusTime(userId, conn.orgId, provider, accessToken, conn.calendarId, conn.focusBlockMinutes);
    }

    await prisma.calendarConnection.update({
      where: { id: conn.id },
      data: { lastSyncedAt: new Date() },
    });
    return { imported: events.length, pushed: localMeetings.length };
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

  private static async shieldFocusTime(
    userId: string,
    orgId: string,
    provider: Provider,
    accessToken: string,
    calendarId: string,
    minutes: number
  ) {
    const start = new Date();
    start.setHours(start.getHours() + 1, 0, 0, 0);
    const end = new Date(start.getTime() + minutes * 60 * 1000);
    const clash = await prisma.calendarEvent.findFirst({
      where: { userId, orgId, startAt: { lt: end }, endAt: { gt: start } },
    });
    if (clash) return;
    await this.pushMeeting(provider, accessToken, calendarId, {
      id: `focus-${userId}-${start.toISOString().slice(0, 10)}`,
      title: 'Protected Deep Work',
      startedAt: start,
      endedAt: end,
      description: 'Nxt Work Suite focus-time shield',
    });
  }

  private static async pushMeeting(
    provider: Provider,
    accessToken: string,
    calendarId: string,
    meeting: { id: string; title: string; startedAt: Date; endedAt?: Date | null; description?: string | null }
  ) {
    const end = meeting.endedAt || new Date(meeting.startedAt.getTime() + 30 * 60 * 1000);
    if (provider === 'GOOGLE') {
      await safeFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: meeting.title,
          description: meeting.description || 'Synced from Nxt Work Suite',
          start: { dateTime: meeting.startedAt.toISOString() },
          end: { dateTime: end.toISOString() },
          extendedProperties: { private: { nxtMeetingId: meeting.id } },
        }),
      });
      return;
    }
    await safeFetch('https://graph.microsoft.com/v1.0/me/events', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: meeting.title,
        body: { contentType: 'Text', content: meeting.description || 'Synced from Nxt Work Suite' },
        start: { dateTime: meeting.startedAt.toISOString(), timeZone: 'UTC' },
        end: { dateTime: end.toISOString(), timeZone: 'UTC' },
      }),
    });
  }

  private static async pullGoogle(accessToken: string, calendarId: string, from: string, to: string) {
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(from)}&timeMax=${encodeURIComponent(to)}`;
    const res = await safeFetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`Google Calendar pull failed (${res.status})`);
    const json: any = await res.json();
    return (json.items || []).map((item: any) => ({
      uid: `google:${item.id}`,
      title: item.summary || 'Untitled event',
      startAt: new Date(item.start?.dateTime || item.start?.date),
      endAt: new Date(item.end?.dateTime || item.end?.date || item.start?.dateTime || item.start?.date),
      location: item.location || null,
    }));
  }

  private static async pullMicrosoft(accessToken: string, from: string, to: string) {
    const url = `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${encodeURIComponent(from)}&endDateTime=${encodeURIComponent(to)}`;
    const res = await safeFetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`Microsoft Graph calendar pull failed (${res.status})`);
    const json: any = await res.json();
    return (json.value || []).map((item: any) => ({
      uid: `microsoft:${item.id}`,
      title: item.subject || 'Untitled event',
      startAt: new Date(item.start?.dateTime),
      endAt: new Date(item.end?.dateTime),
      location: item.location?.displayName || null,
    }));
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
    if (!conn.refreshTokenEncrypted) return decryptSensitiveValue(conn.accessTokenEncrypted);
    const refreshToken = decryptSensitiveValue(conn.refreshTokenEncrypted);
    const tokens =
      conn.provider === 'GOOGLE'
        ? await this.refreshGoogle(conn.orgId, refreshToken)
        : await this.refreshMicrosoft(conn.orgId, refreshToken);
    await prisma.calendarConnection.update({
      where: { id: conn.id },
      data: {
        accessTokenEncrypted: encryptSensitiveValue(tokens.accessToken),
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
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: app.googleClientId || '',
        client_secret: app.googleClientSecret || '',
        redirect_uri: this.redirectUri('GOOGLE'),
        grant_type: 'authorization_code',
      }),
    });
    if (!res.ok) throw new Error('Google OAuth token exchange failed');
    const json: any = await res.json();
    return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresIn: json.expires_in };
  }

  private static async exchangeMicrosoft(orgId: string, code: string) {
    const app = await this.requireTenantApp(orgId, 'MICROSOFT');
    const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(app.microsoftTenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: app.microsoftClientId || '',
        client_secret: app.microsoftClientSecret || '',
        redirect_uri: this.redirectUri('MICROSOFT'),
        grant_type: 'authorization_code',
      }),
    });
    if (!res.ok) throw new Error('Microsoft OAuth token exchange failed');
    const json: any = await res.json();
    return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresIn: json.expires_in };
  }

  private static async refreshGoogle(orgId: string, refreshToken: string) {
    const app = await this.requireTenantApp(orgId, 'GOOGLE');
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: app.googleClientId || '',
        client_secret: app.googleClientSecret || '',
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) throw new Error('Google token refresh failed');
    const json: any = await res.json();
    return { accessToken: json.access_token, expiresIn: json.expires_in };
  }

  private static async refreshMicrosoft(orgId: string, refreshToken: string) {
    const app = await this.requireTenantApp(orgId, 'MICROSOFT');
    const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(app.microsoftTenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: app.microsoftClientId || '',
        client_secret: app.microsoftClientSecret || '',
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) throw new Error('Microsoft token refresh failed');
    const json: any = await res.json();
    return { accessToken: json.access_token, expiresIn: json.expires_in };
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
    const expected = crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(body).digest('base64url');
    if (!body || !sig || sig !== expected) throw new Error('Invalid OAuth state');
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      userId: string;
      orgId: string;
      provider: Provider;
    };
  }
}
