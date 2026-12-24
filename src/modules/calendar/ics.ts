// ai_generated_code: iCalendar (RFC 5545) reading and writing. Local times are handled as "wall" values: the clock
// reading stored as if it were UTC, in milliseconds. They become real instants only once the time zone is applied.
import crypto from 'crypto';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
// Limits for one feed, so a crafted rule cannot keep the server busy
const MAX_RULE_STEPS = 20_000;
const MAX_FEED_DAYS = 1_000_000;
const MAX_RULE_VALUES = 60;

export interface IcsEvent {
  uid: string;
  title: string;
  description: string | null;
  startAt: Date;
  endAt: Date | null;
  allDay: boolean;
}

interface IcsProperty {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface IcsComponent {
  name: string;
  props: IcsProperty[];
  children: IcsComponent[];
}

interface WallTime {
  wall: number;
  utc: boolean;
  dateOnly: boolean;
}

interface Budget {
  days: number;
}

type ToInstant = (wall: number) => number;

export function unescapeIcsText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c)).trim();
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** Lines may hold at most 75 bytes; longer ones continue on the next line after a space */
export function foldIcsLine(line: string): string {
  const parts: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) {
      parts.push(current);
      current = ' ';
      bytes = 1;
    }
    current += char;
    bytes += size;
  }
  parts.push(current);
  return parts.join('\r\n');
}

function parseLine(line: string): IcsProperty | null {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon === -1) return null;
  const [name, ...rawParams] = line.slice(0, colon).match(/(?:[^;"]|"[^"]*")+/g) || [];
  if (!name) return null;
  const params: Record<string, string> = {};
  for (const param of rawParams) {
    const eq = param.indexOf('=');
    if (eq > 0) params[param.slice(0, eq).toUpperCase()] = param.slice(eq + 1).replace(/"/g, '');
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

function parseComponents(raw: string): IcsComponent {
  const root: IcsComponent = { name: 'ROOT', props: [], children: [] };
  const stack = [root];
  for (const line of raw.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    const prop = parseLine(line);
    if (!prop) continue;
    const top = stack[stack.length - 1];
    if (prop.name === 'BEGIN') {
      const child: IcsComponent = { name: prop.value.trim().toUpperCase(), props: [], children: [] };
      top.children.push(child);
      stack.push(child);
    } else if (prop.name === 'END') {
      if (stack.length > 1) stack.pop();
    } else {
      top.props.push(prop);
    }
  }
  return root;
}

const find = (component: IcsComponent, name: string) => component.props.find((p) => p.name === name);

function parseWallTime(raw: string): WallTime | null {
  const match = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss, z] = match;
  const wall = Date.UTC(+y, +m - 1, +d, +(hh || 0), +(mm || 0), +(ss || 0));
  return isNaN(wall) ? null : { wall, utc: z === 'Z', dateOnly: hh === undefined };
}

function parseDuration(raw: string): number | null {
  const match = raw.trim().match(/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) return null;
  const [, w, d, h, m, s] = match.map((v) => Number(v || 0));
  return (w * 7 + d) * DAY_MS + (h * 3600 + m * 60 + s) * 1000;
}

/** Start times of a recurring event, as wall values between `from` and `to` */
function expandRule(
  rawRule: string,
  start: number,
  untilToWall: (until: WallTime) => number,
  from: number,
  to: number,
  budget: Budget
): number[] | null {
  const rule: Record<string, string> = {};
  for (const part of rawRule.toUpperCase().split(';')) {
    const [key, value] = part.split('=');
    if (key && value) rule[key.trim()] = value.trim();
  }
  const freq = rule.FREQ;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return null;
  if (['BYHOUR', 'BYMINUTE', 'BYSECOND', 'BYYEARDAY', 'BYWEEKNO'].some((k) => rule[k])) return null;

  const numbers = (key: string) =>
    [...new Set((rule[key] || '').split(',').map(Number))].filter((n) => Number.isInteger(n) && n !== 0).slice(0, MAX_RULE_VALUES);
  const interval = Math.max(1, parseInt(rule.INTERVAL || '1', 10) || 1);
  const count = rule.COUNT ? parseInt(rule.COUNT, 10) || 1 : Infinity;
  const untilTime = rule.UNTIL ? parseWallTime(rule.UNTIL) : null;
  const until = untilTime ? untilToWall(untilTime) : Infinity;
  const months = numbers('BYMONTH');
  const monthDays = numbers('BYMONTHDAY');
  const positions = numbers('BYSETPOS');
  const weekStart = Math.max(0, WEEKDAYS.indexOf(rule.WKST || 'MO'));
  const byDay = (rule.BYDAY || '')
    .split(',')
    .slice(0, MAX_RULE_VALUES)
    .map((v) => v.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ nth: m[1] ? Number(m[1]) : 0, day: WEEKDAYS.indexOf(m[2]) }));

  const startDate = new Date(start);
  const year0 = startDate.getUTCFullYear();
  const month0 = startDate.getUTCMonth();
  const startDay = Date.UTC(year0, month0, startDate.getUTCDate());
  const timeOfDay = start - startDay;
  const weekday = (day: number) => new Date(day).getUTCDay();
  const inMonth = (day: number) => !months.length || months.includes(new Date(day).getUTCMonth() + 1);
  const isMonthDay = (day: number) => {
    const d = new Date(day);
    const length = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return monthDays.some((n) => (n > 0 ? n : length + n + 1) === d.getUTCDate());
  };

  const daysBetween = (first: number, end: number) => {
    const days: number[] = [];
    for (let day = first; day < end; day += DAY_MS) days.push(day);
    budget.days -= days.length;
    return days;
  };
  // Days that match BYDAY inside a month or year, where "2MO" means the second Monday and "-1FR" the last Friday
  const matchWeekdays = (days: number[]) =>
    days.filter((day) =>
      byDay.some((rule) => {
        if (rule.day !== weekday(day)) return false;
        if (!rule.nth) return true;
        const same = days.filter((d) => weekday(d) === rule.day);
        return same[rule.nth > 0 ? rule.nth - 1 : same.length + rule.nth] === day;
      })
    );
  const monthCandidates = (year: number, month: number) => {
    const days = daysBetween(Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1));
    if (!monthDays.length && !byDay.length) return days.filter((d) => new Date(d).getUTCDate() === startDate.getUTCDate());
    const matching = byDay.length ? matchWeekdays(days) : days;
    return monthDays.length ? matching.filter(isMonthDay) : matching;
  };

  const periodStart = (n: number): number => {
    if (freq === 'DAILY') return startDay + n * interval * DAY_MS;
    if (freq === 'WEEKLY') return startDay - ((weekday(startDay) - weekStart + 7) % 7) * DAY_MS + n * interval * 7 * DAY_MS;
    if (freq === 'MONTHLY') return Date.UTC(year0, month0 + n * interval, 1);
    return Date.UTC(year0 + n * interval, 0, 1);
  };
  const candidates = (n: number): number[] => {
    const first = periodStart(n);
    if (freq === 'DAILY') {
      const matches =
        inMonth(first) && (!monthDays.length || isMonthDay(first)) && (!byDay.length || byDay.some((r) => r.day === weekday(first)));
      return matches ? [first] : [];
    }
    if (freq === 'WEEKLY') {
      const wanted = byDay.length ? byDay.map((r) => r.day) : [weekday(startDay)];
      return daysBetween(first, first + 7 * DAY_MS).filter((d) => wanted.includes(weekday(d)) && inMonth(d));
    }
    const year = new Date(first).getUTCFullYear();
    if (freq === 'MONTHLY') return inMonth(first) ? monthCandidates(year, new Date(first).getUTCMonth()) : [];
    if (months.length) return [...months].sort((a, b) => a - b).flatMap((m) => monthCandidates(year, m - 1));
    if (byDay.length && !monthDays.length) return matchWeekdays(daysBetween(first, Date.UTC(year + 1, 0, 1)));
    if (monthDays.length) return Array.from({ length: 12 }, (_, m) => monthCandidates(year, m)).flat();
    return monthCandidates(year, month0);
  };

  // Without COUNT nothing before the window matters, so skip most of the past
  let n = 0;
  if (count === Infinity && from > start) {
    const unit = { DAILY: 1, WEEKLY: 7, MONTHLY: 31, YEARLY: 366 }[freq as 'DAILY'];
    n = Math.max(0, Math.floor((from - start) / (unit * interval * DAY_MS)) - 1);
  }

  const result: number[] = [];
  let seen = 0;
  for (let step = 0; step < MAX_RULE_STEPS && budget.days > 0; step++, n++) {
    budget.days--;
    const first = periodStart(n);
    if (isNaN(first) || first > to || first > until) return result;
    let days = candidates(n);
    if (positions.length) {
      days = days.filter((_, i) => positions.some((p) => (p > 0 ? p - 1 : days.length + p) === i));
    }
    for (const day of days) {
      const occurrence = day + timeOfDay;
      if (occurrence < start) continue;
      if (occurrence > until || ++seen > count) return result;
      if (occurrence >= from && occurrence <= to) result.push(occurrence);
    }
  }
  return result;
}

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (!formatters.has(timeZone)) {
    let formatter: Intl.DateTimeFormat | null = null;
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      // Not an IANA name, for example "Pacific Standard Time" from Outlook
    }
    if (formatters.size > 500) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  return formatters.get(timeZone) || null;
}

function wallInZone(formatter: Intl.DateTimeFormat, instant: number): number {
  const parts: Record<string, number> = {};
  for (const p of formatter.formatToParts(new Date(instant))) parts[p.type] = Number(p.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function zoneConverter(formatter: Intl.DateTimeFormat): ToInstant {
  return (wall) => {
    const guess = wall - (wallInZone(formatter, wall) - wall);
    return wall - (wallInZone(formatter, guess) - guess);
  };
}

function parseOffset(raw: string | undefined): number | null {
  const match = raw?.trim().match(/^([+-])(\d{2})(\d{2})(\d{2})?$/);
  if (!match) return null;
  const ms = (Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] || 0)) * 1000;
  return match[1] === '-' ? -ms : ms;
}

/** Time zone rules that the feed itself defines, used when its zone name is not an IANA name */
function feedZoneConverter(zone: IcsComponent, from: number, to: number, budget: Budget): ToInstant | null {
  const changes: { wall: number; offset: number }[] = [];
  for (const part of zone.children) {
    const start = parseWallTime(find(part, 'DTSTART')?.value || '');
    const offset = parseOffset(find(part, 'TZOFFSETTO')?.value);
    if (!start || offset === null) continue;
    changes.push({ wall: start.wall, offset });
    const rule = find(part, 'RRULE')?.value;
    const repeats = rule ? expandRule(rule, start.wall, (u) => u.wall + DAY_MS, from - 400 * DAY_MS, to, budget) : null;
    for (const wall of repeats || []) changes.push({ wall, offset });
    for (const dates of part.props.filter((p) => p.name === 'RDATE')) {
      for (const value of dates.value.split(',')) {
        const time = parseWallTime(value);
        if (time) changes.push({ wall: time.wall, offset });
      }
    }
  }
  if (!changes.length) return null;
  changes.sort((a, b) => a.wall - b.wall);
  return (wall) => {
    let offset = changes[0].offset;
    for (const change of changes) {
      if (change.wall > wall) break;
      offset = change.offset;
    }
    return wall - offset;
  };
}

/** Every event and occurrence that starts between `from` and `to`, ordered by start time */
export function parseIcsEvents(raw: string, from: Date, to: Date, fallbackTimeZone: string): IcsEvent[] {
  const calendars = parseComponents(raw).children.filter((c) => c.name === 'VCALENDAR');
  const budget: Budget = { days: MAX_FEED_DAYS };
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const inWindow = (instant: number) => instant >= fromMs && instant <= toMs;
  const events = new Map<string, IcsEvent>();

  for (const calendar of calendars) {
    const utcFormatter = zoneFormatter('UTC')!;
    const calendarZone = find(calendar, 'X-WR-TIMEZONE')?.value.trim() || '';
    const defaultConverter = zoneConverter(zoneFormatter(calendarZone) || zoneFormatter(fallbackTimeZone) || utcFormatter);
    const converters = new Map<string, ToInstant>();
    const converterFor = (tzid: string | undefined): ToInstant => {
      if (!tzid) return defaultConverter;
      let converter = converters.get(tzid);
      if (!converter) {
        const formatter = zoneFormatter(tzid.replace(/^\/+/, ''));
        const zone = calendar.children.find((c) => c.name === 'VTIMEZONE' && find(c, 'TZID')?.value.trim() === tzid);
        converter =
          (formatter ? zoneConverter(formatter) : zone ? feedZoneConverter(zone, fromMs, toMs, budget) : null) || defaultConverter;
        converters.set(tzid, converter);
      }
      return converter;
    };
    const instantOf = (time: WallTime, tzid?: string) =>
      time.utc || time.dateOnly ? time.wall : converterFor(tzid)(time.wall);
    const instantsOf = (component: IcsComponent, name: string) =>
      component.props
        .filter((p) => p.name === name)
        .flatMap((p) =>
          p.value.split(',').flatMap((value) => {
            const time = parseWallTime(value.split('/')[0]);
            return time ? [{ instant: instantOf(time, p.params.TZID), dateOnly: time.dateOnly }] : [];
          })
        );

    const vevents = calendar.children.filter((c) => c.name === 'VEVENT');
    // Changed or cancelled single occurrences replace the generated ones
    const replaced = new Map<string, Set<number>>();
    for (const event of vevents) {
      const uid = find(event, 'UID')?.value.trim();
      const [recurrence] = instantsOf(event, 'RECURRENCE-ID');
      if (!uid || !recurrence) continue;
      if (!replaced.has(uid)) replaced.set(uid, new Set());
      replaced.get(uid)!.add(recurrence.instant);
    }

    for (const event of vevents) {
      if (find(event, 'STATUS')?.value.trim().toUpperCase() === 'CANCELLED') continue;
      const startProp = find(event, 'DTSTART');
      const start = startProp && parseWallTime(startProp.value);
      if (!startProp || !start) continue;

      const title = (unescapeIcsText(find(event, 'SUMMARY')?.value || '') || 'Busy').slice(0, 180);
      const description = unescapeIcsText(find(event, 'DESCRIPTION')?.value || '') || null;
      const uid =
        find(event, 'UID')?.value.trim() || crypto.createHash('sha1').update(`${title}:${startProp.value.trim()}`).digest('hex');
      const tzid = startProp.params.TZID;
      const startInstant = instantOf(start, tzid);
      const endProp = find(event, 'DTEND');
      const end = endProp && parseWallTime(endProp.value);
      const duration = end ? instantOf(end, endProp!.params.TZID) - startInstant : parseDuration(find(event, 'DURATION')?.value || '');

      const add = (key: string, instant: number) => {
        if (!inWindow(instant)) return;
        events.set(key, {
          uid: key,
          title,
          description,
          startAt: new Date(instant),
          endAt: duration !== null && duration > 0 ? new Date(instant + duration) : null,
          allDay: start.dateOnly,
        });
      };

      const [recurrence] = instantsOf(event, 'RECURRENCE-ID');
      if (recurrence) {
        add(`${uid}::${new Date(recurrence.instant).toISOString()}`, startInstant);
        continue;
      }
      const rule = find(event, 'RRULE')?.value;
      const extraDates = instantsOf(event, 'RDATE');
      if (!rule && !extraDates.length) {
        add(uid, startInstant);
        continue;
      }

      const toInstant: ToInstant = start.utc || start.dateOnly ? (wall) => wall : converterFor(tzid);
      const untilToWall = (until: WallTime) => {
        if (until.dateOnly) return until.wall + DAY_MS - 1;
        return until.utc ? until.wall + (until.wall - toInstant(until.wall)) : until.wall;
      };
      // Wall values differ from instants by less than a day, so widen the window and filter afterwards
      const walls = rule ? expandRule(rule, start.wall, untilToWall, fromMs - DAY_MS, toMs + DAY_MS, budget) : null;
      const starts = new Set([...(walls || [start.wall]).map(toInstant), ...extraDates.map((d) => d.instant)]);
      const excluded = instantsOf(event, 'EXDATE');
      for (const instant of starts) {
        const day = new Date(instant).toISOString().slice(0, 10);
        const isExcluded = excluded.some(
          (e) => e.instant === instant || (e.dateOnly && new Date(e.instant).toISOString().slice(0, 10) === day)
        );
        if (isExcluded || replaced.get(uid)?.has(instant)) continue;
        add(`${uid}::${new Date(instant).toISOString()}`, instant);
      }
    }
  }

  return [...events.values()].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}
