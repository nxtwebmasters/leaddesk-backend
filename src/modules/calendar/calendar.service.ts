import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { orgFilter } from '../../common/utils/org-scope';
import { safeFetch } from '../../common/security/ssrf';
import {
  CalendarEventsQuery,
  CreateCalendarEventInput,
  RescheduleEventInput,
  UnifiedCalendarEvent,
} from './calendar.types';

function parseIcsTimestamp(rawVal: string): { date: Date; allDay: boolean } | null {
  const val = rawVal.trim();
  // Format YYYYMMDD
  if (/^\d{8}$/.test(val)) {
    const y = Number(val.slice(0, 4));
    const m = Number(val.slice(4, 6)) - 1;
    const d = Number(val.slice(6, 8));
    return { date: new Date(Date.UTC(y, m, d, 0, 0, 0)), allDay: true };
  }
  // Format YYYYMMDDTHHMMSSZ?
  const match = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (match) {
    const [, yy, mm, dd, hh, min, ss, zFlag] = match;
    if (zFlag === 'Z') {
      return {
        date: new Date(Date.UTC(Number(yy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss))),
        allDay: false,
      };
    }
    return {
      date: new Date(Number(yy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss)),
      allDay: false,
    };
  }
  const parsed = new Date(val);
  return isNaN(parsed.getTime()) ? null : { date: parsed, allDay: false };
}

function unescapeIcsText(val: string): string {
  return val
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

export class CalendarService {
  public static async getEvents(userId: string, query: CalendarEventsQuery, orgId?: string): Promise<UnifiedCalendarEvent[]> {
    const now = new Date();
    const from = query.from || new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const to = query.to || new Date(now.getFullYear(), now.getMonth() + 2, 0, 23, 59, 59, 999);

    const typeFilter = query.types ? query.types.split(',').map((t) => t.trim().toUpperCase()) : null;

    const includeMeetings = !typeFilter || typeFilter.includes('MEETING');
    const includeTasks = !typeFilter || typeFilter.includes('TASK');
    const includeFollowUps = !typeFilter || typeFilter.includes('FOLLOW_UP');

    const [meetings, tasks, followUps, personalEvents] = await Promise.all([
      includeMeetings
        ? prisma.meeting.findMany({
            where: {
              userId,
              ...orgFilter(orgId),
              startedAt: { gte: from, lte: to },
            },
            orderBy: { startedAt: 'asc' },
          })
        : [],
      includeTasks
        ? prisma.task.findMany({
            where: {
              userId,
              ...orgFilter(orgId),
              dueAt: { gte: from, lte: to },
            },
            orderBy: { dueAt: 'asc' },
          })
        : [],
      includeFollowUps
        ? prisma.followUp.findMany({
            where: {
              userId,
              ...orgFilter(orgId),
              nextFollowUpAt: { gte: from, lte: to },
            },
            orderBy: { nextFollowUpAt: 'asc' },
          })
        : [],
      prisma.calendarEvent.findMany({
        where: {
          userId,
          ...orgFilter(orgId),
          startAt: { gte: from, lte: to },
        },
        orderBy: { startAt: 'asc' },
      }),
    ]);

    const events: UnifiedCalendarEvent[] = [];

    for (const m of meetings) {
      events.push({
        id: m.id,
        type: 'MEETING',
        title: m.title,
        startAt: m.startedAt,
        endAt: m.endedAt,
        status: m.status,
        allDay: false,
        location: m.location,
        meetingUrl: m.meetingUrl,
        description: m.description,
      });
    }

    for (const t of tasks) {
      events.push({
        id: t.id,
        type: 'TASK',
        title: t.title,
        startAt: t.dueAt!,
        status: t.status,
        priority: t.priority,
        assigneeName: t.assigneeName,
        allDay: true,
        description: t.description,
      });
    }

    for (const f of followUps) {
      events.push({
        id: f.id,
        type: 'FOLLOW_UP',
        title: `Follow up: ${f.contactName} - ${f.subject}`,
        startAt: f.nextFollowUpAt,
        status: f.status,
        contactName: f.contactName,
        allDay: true,
        description: f.context,
      });
    }

    for (const p of personalEvents) {
      events.push({
        id: p.id,
        type: 'PERSONAL',
        title: p.title,
        startAt: p.startAt,
        endAt: p.endAt,
        status: p.sourceSystem === 'EXTERNAL_ICS' ? 'SYNCED' : 'CONFIRMED',
        allDay: p.allDay,
        description: p.description,
        sourceSystem: p.sourceSystem,
      });
    }

    events.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
    return events;
  }

  public static async rescheduleEvent(userId: string, input: RescheduleEventInput, orgId?: string) {
    const { entityType, entityId, newDate } = input;

    if (entityType === 'TASK') {
      const task = await prisma.task.findFirst({ where: { id: entityId, userId, ...orgFilter(orgId) } });
      if (!task) return null;
      return prisma.task.update({
        where: { id: entityId },
        data: { dueAt: newDate },
      });
    }

    if (entityType === 'FOLLOW_UP') {
      const followUp = await prisma.followUp.findFirst({ where: { id: entityId, userId, ...orgFilter(orgId) } });
      if (!followUp) return null;
      return prisma.followUp.update({
        where: { id: entityId },
        data: { nextFollowUpAt: newDate },
      });
    }

    if (entityType === 'MEETING') {
      const meeting = await prisma.meeting.findFirst({ where: { id: entityId, userId, ...orgFilter(orgId) } });
      if (!meeting) return null;

      let newEndedAt = meeting.endedAt;
      if (meeting.endedAt && meeting.startedAt) {
        const durationMs = new Date(meeting.endedAt).getTime() - new Date(meeting.startedAt).getTime();
        newEndedAt = new Date(new Date(newDate).getTime() + durationMs);
      }

      return prisma.meeting.update({
        where: { id: entityId },
        data: {
          startedAt: newDate,
          endedAt: newEndedAt,
        },
      });
    }

    if (entityType === 'PERSONAL') {
      const ev = await prisma.calendarEvent.findFirst({ where: { id: entityId, userId, ...orgFilter(orgId) } });
      if (!ev) return null;
      let newEndAt = ev.endAt;
      if (ev.endAt && ev.startAt) {
        const dur = new Date(ev.endAt).getTime() - new Date(ev.startAt).getTime();
        newEndAt = new Date(new Date(newDate).getTime() + dur);
      }
      return prisma.calendarEvent.update({
        where: { id: entityId },
        data: { startAt: newDate, endAt: newEndAt },
      });
    }

    return null;
  }

  public static async createPersonalEvent(userId: string, input: CreateCalendarEventInput, orgId?: string) {
    return prisma.calendarEvent.create({
      data: {
        userId,
        orgId: orgId ?? null,
        title: input.title,
        description: input.description || null,
        eventType: input.eventType,
        startAt: input.startAt,
        endAt: input.endAt || null,
        allDay: input.allDay,
        sourceUrl: input.sourceUrl || null,
        sourceSystem: 'LEADDESK',
      },
    });
  }

  public static async deletePersonalEvent(userId: string, eventId: string, orgId?: string): Promise<boolean> {
    const existing = await prisma.calendarEvent.findFirst({ where: { id: eventId, userId, ...orgFilter(orgId) } });
    if (!existing) return false;
    await prisma.calendarEvent.delete({ where: { id: eventId } });
    return true;
  }

  public static async getOrCreateFeedToken(userId: string): Promise<{ token: string; externalIcsUrl: string | null }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { calendarFeedToken: true, externalIcsUrl: true },
    });
    if (user?.calendarFeedToken) {
      return { token: user.calendarFeedToken, externalIcsUrl: user.externalIcsUrl || null };
    }
    const token = `ldcal_${crypto.randomBytes(24).toString('hex')}`;
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { calendarFeedToken: token },
      select: { calendarFeedToken: true, externalIcsUrl: true },
    });
    return { token: updated.calendarFeedToken!, externalIcsUrl: updated.externalIcsUrl || null };
  }

  public static async rotateFeedToken(userId: string): Promise<string> {
    const token = `ldcal_${crypto.randomBytes(24).toString('hex')}`;
    await prisma.user.update({
      where: { id: userId },
      data: { calendarFeedToken: token },
    });
    return token;
  }

  public static async findUserIdByFeedToken(token: string): Promise<string | null> {
    if (!token) return null;
    const user = await prisma.user.findUnique({
      where: { calendarFeedToken: token },
      select: { id: true, isActive: true },
    });
    if (!user || !user.isActive) return null;
    return user.id;
  }

  public static async importExternalIcsFeed(userId: string, icsUrlInput?: string, orgId?: string): Promise<{
    importedCount: number;
    icsUrl: string;
  }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { externalIcsUrl: true },
    });
    const icsUrl = (icsUrlInput || user?.externalIcsUrl || '').trim();
    if (!icsUrl) {
      throw new Error('Please provide an external iCal (.ics) feed URL to sync.');
    }

    // ai_generated_code: Fetch external ICS feed through SSRF-protected safeFetch with timeout and size limit
    const res = await safeFetch(
      icsUrl,
      { headers: { Accept: 'text/calendar, text/plain' } },
      { timeoutMs: 15000, maxBytes: 5 * 1024 * 1024 }
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch external .ics feed (HTTP ${res.status})`);
    }
    const raw = await res.text();
    if (!raw.includes('BEGIN:VCALENDAR')) {
      throw new Error('The supplied URL did not return a valid iCalendar (.ics) document.');
    }

    await prisma.user.update({
      where: { id: userId },
      data: { externalIcsUrl: icsUrl },
    });

    // Unfold RFC 5545 folded lines
    const unfolded = raw.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split('BEGIN:VEVENT').slice(1);
    let importedCount = 0;

    for (const block of blocks.slice(0, 150)) {
      const body = block.split('END:VEVENT')[0] || '';
      const lines = body.split(/\r?\n/);

      let uid = '';
      let summary = '';
      let description = '';
      let dtStartRaw = '';
      let dtEndRaw = '';

      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const prop = line.slice(0, idx).toUpperCase();
        const val = line.slice(idx + 1);
        const key = prop.split(';')[0];
        if (key === 'UID') uid = val.trim();
        else if (key === 'SUMMARY') summary = unescapeIcsText(val);
        else if (key === 'DESCRIPTION') description = unescapeIcsText(val);
        else if (key === 'DTSTART') dtStartRaw = val.trim();
        else if (key === 'DTEND') dtEndRaw = val.trim();
      }

      if (!summary || !dtStartRaw) continue;
      const startParsed = parseIcsTimestamp(dtStartRaw);
      if (!startParsed) continue;
      const endParsed = dtEndRaw ? parseIcsTimestamp(dtEndRaw) : null;
      const stableUid = uid || crypto.createHash('sha1').update(`${summary}:${dtStartRaw}`).digest('hex');

      await prisma.calendarEvent.upsert({
        where: {
          userId_externalUid: { userId, externalUid: stableUid },
        },
        create: {
          userId,
          orgId: orgId ?? null,
          title: summary.slice(0, 180),
          description: description || null,
          eventType: 'MEETING',
          startAt: startParsed.date,
          endAt: endParsed?.date || null,
          allDay: startParsed.allDay,
          sourceSystem: 'EXTERNAL_ICS',
          externalUid: stableUid,
        },
        update: {
          title: summary.slice(0, 180),
          description: description || null,
          startAt: startParsed.date,
          endAt: endParsed?.date || null,
          allDay: startParsed.allDay,
        },
      });
      importedCount++;
    }

    return { importedCount, icsUrl };
  }

  public static async generateIcalFeed(userId: string, orgId: string): Promise<string> {
    const from = new Date();
    from.setDate(from.getDate() - 14); // 2 weeks in past

    const to = new Date();
    to.setDate(to.getDate() + 90); // 3 months in future

    const events = await this.getEvents(userId, { from, to }, orgId);

    const formatIcalDate = (d: Date): string => {
      return new Date(d)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');
    };

    let ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Nxt Work Suite//Personal Leadership OS//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:Nxt Work Suite Agenda',
      'X-WR-TIMEZONE:UTC',
    ];

    for (const ev of events) {
      const dtstamp = formatIcalDate(new Date());
      const dtstart = formatIcalDate(ev.startAt);
      const dtend = ev.endAt ? formatIcalDate(ev.endAt) : dtstart;

      ics.push(
        'BEGIN:VEVENT',
        `UID:${ev.id}@leaddesk.local`,
        `DTSTAMP:${dtstamp}`,
        `DTSTART:${dtstart}`,
        `DTEND:${dtend}`,
        `SUMMARY:[${ev.type}] ${ev.title.replace(/[\n\r]/g, ' ')}`,
        `STATUS:${ev.status === 'CANCELLED' ? 'CANCELLED' : 'CONFIRMED'}`
      );

      if (ev.location) {
        ics.push(`LOCATION:${ev.location.replace(/[\n\r]/g, ' ')}`);
      }

      if (ev.description) {
        ics.push(`DESCRIPTION:${ev.description.replace(/[\n\r]/g, ' ')}`);
      }

      ics.push('END:VEVENT');
    }

    ics.push('END:VCALENDAR');
    return ics.join('\r\n');
  }
}
