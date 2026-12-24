/**
 * Shared IANA timezone helpers so day boundaries and "Due Today / Overdue"
 * reflect the user's configured timezone rather than container UTC time.
 */

export function getTimezoneOffsetMinutes(timezone: string, date: Date): number {
  try {
    const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
    const tzDate = new Date(date.toLocaleString('en-US', { timeZone: timezone || 'UTC' }));
    return Math.round((tzDate.getTime() - utcDate.getTime()) / 60000);
  } catch {
    return 0;
  }
}

/** The calendar date ("YYYY-MM-DD") in the given timezone */
export function localDateKey(timezone: string | null | undefined, date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** Start and end of a "YYYY-MM-DD" date in the given timezone */
export function dayBoundsForDateKey(timezone: string | null | undefined, dateKey: string): { start: Date; end: Date } {
  const utcMidnight = new Date(`${dateKey}T00:00:00.000Z`);
  const start = new Date(utcMidnight.getTime() - getTimezoneOffsetMinutes(timezone || 'UTC', utcMidnight) * 60000);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1) };
}

/** The current quarter, for example "2027-Q1" */
export function currentQuarter(date = new Date()): string {
  return `${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
}

export function getTimezoneDayBounds(
  timezone: string,
  referenceDate?: Date
): { startOfDay: Date; endOfDay: Date; now: Date } {
  const now = new Date();
  const base = referenceDate ? new Date(referenceDate) : now;
  const tz = timezone || 'UTC';

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(base);

    const year = Number(parts.find((p) => p.type === 'year')?.value ?? base.getUTCFullYear());
    const month = Number(parts.find((p) => p.type === 'month')?.value ?? base.getUTCMonth() + 1);
    const day = Number(parts.find((p) => p.type === 'day')?.value ?? base.getUTCDate());

    const utcMidnight = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    const offsetMinutes = getTimezoneOffsetMinutes(tz, utcMidnight);

    const startOfDay = new Date(utcMidnight.getTime() - offsetMinutes * 60000);
    const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000 - 1);

    return { startOfDay, endOfDay, now };
  } catch {
    const startOfDay = new Date(base);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(base);
    endOfDay.setHours(23, 59, 59, 999);
    return { startOfDay, endOfDay, now };
  }
}
