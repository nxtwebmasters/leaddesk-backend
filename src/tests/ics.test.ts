// ai_generated_code: iCalendar parsing: recurrence, time zones, exceptions, all-day events and text escaping
import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeIcsText, foldIcsLine, parseIcsEvents, unescapeIcsText } from '../modules/calendar/ics';

const FROM = new Date('2026-03-01T00:00:00Z');
const TO = new Date('2026-04-30T23:59:59Z');

const calendar = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n');
const event = (...lines: string[]) => ['BEGIN:VEVENT', 'SUMMARY:Sync', ...lines, 'END:VEVENT'];
const starts = (raw: string, zone = 'UTC') => parseIcsEvents(raw, FROM, TO, zone).map((e) => e.startAt.toISOString());

test('a weekly event keeps its local time when daylight saving starts', () => {
  const raw = calendar(
    ...event('UID:a', 'DTSTART;TZID="America/New_York":20260225T090000', 'DTEND;TZID=America/New_York:20260225T093000', 'RRULE:FREQ=WEEKLY;UNTIL=20260318T130000Z')
  );
  assert.deepEqual(starts(raw), ['2026-03-04T14:00:00.000Z', '2026-03-11T13:00:00.000Z', '2026-03-18T13:00:00.000Z']);
  assert.equal(parseIcsEvents(raw, FROM, TO, 'UTC')[0].endAt?.toISOString(), '2026-03-04T14:30:00.000Z');
});

test('Outlook time zone names use the rules in the feed', () => {
  const zone = [
    'BEGIN:VTIMEZONE',
    'TZID:Pacific Standard Time',
    'BEGIN:STANDARD',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:-0700',
    'TZOFFSETTO:-0800',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:-0800',
    'TZOFFSETTO:-0700',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
  ];
  const raw = calendar(
    ...zone,
    ...event('UID:b1', 'DTSTART;TZID=Pacific Standard Time:20260302T100000'),
    ...event('UID:b2', 'DTSTART;TZID=Pacific Standard Time:20260309T100000')
  );
  assert.deepEqual(starts(raw), ['2026-03-02T18:00:00.000Z', '2026-03-09T17:00:00.000Z']);
});

test('excluded, moved and cancelled occurrences are respected', () => {
  const raw = calendar(
    ...event('UID:c', 'DTSTART:20260302T100000Z', 'RRULE:FREQ=DAILY;COUNT=5', 'EXDATE:20260303T100000Z'),
    ...event('UID:c', 'RECURRENCE-ID:20260304T100000Z', 'DTSTART:20260304T150000Z'),
    ...event('UID:c', 'RECURRENCE-ID:20260305T100000Z', 'DTSTART:20260305T100000Z', 'STATUS:CANCELLED')
  );
  assert.deepEqual(starts(raw), ['2026-03-02T10:00:00.000Z', '2026-03-04T15:00:00.000Z', '2026-03-06T10:00:00.000Z']);
});

test('monthly and yearly rules', () => {
  const rule = (start: string, value: string) => starts(calendar(...event('UID:d', `DTSTART:${start}`, `RRULE:${value}`)));
  assert.deepEqual(rule('20250113T080000Z', 'FREQ=MONTHLY;BYDAY=2MO'), ['2026-03-09T08:00:00.000Z', '2026-04-13T08:00:00.000Z']);
  assert.deepEqual(rule('20250131T080000Z', 'FREQ=MONTHLY;BYMONTHDAY=-1'), ['2026-03-31T08:00:00.000Z', '2026-04-30T08:00:00.000Z']);
  assert.deepEqual(rule('20250131T080000Z', 'FREQ=MONTHLY'), ['2026-03-31T08:00:00.000Z']);
  assert.deepEqual(rule('20250131T080000Z', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1'), ['2026-03-31T08:00:00.000Z', '2026-04-30T08:00:00.000Z']);
  assert.deepEqual(rule('20200415T080000Z', 'FREQ=YEARLY'), ['2026-04-15T08:00:00.000Z']);
  assert.deepEqual(rule('20260302T080000Z', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=4'), [
    '2026-03-02T08:00:00.000Z', '2026-03-04T08:00:00.000Z', '2026-03-16T08:00:00.000Z', '2026-03-18T08:00:00.000Z',
  ]);
});

test('all-day events, durations, alarms and times without a zone', () => {
  const raw = calendar(
    ...event('UID:e1', 'DTSTART;VALUE=DATE:20260310', 'DTEND;VALUE=DATE:20260312'),
    ...event('UID:e2', 'DTSTART:20260311T090000', 'DURATION:PT45M', 'DESCRIPTION:Agenda', 'BEGIN:VALARM', 'DESCRIPTION:Reminder', 'END:VALARM')
  );
  const [allDay, timed] = parseIcsEvents(raw, FROM, TO, 'Asia/Karachi');
  assert.equal(allDay.allDay, true);
  assert.equal(allDay.startAt.toISOString(), '2026-03-10T00:00:00.000Z');
  assert.equal(allDay.endAt?.toISOString(), '2026-03-12T00:00:00.000Z');
  assert.equal(timed.startAt.toISOString(), '2026-03-11T04:00:00.000Z');
  assert.equal(timed.endAt?.toISOString(), '2026-03-11T04:45:00.000Z');
  assert.equal(timed.description, 'Agenda');
});

test('a feed full of expensive rules stays within its limit', () => {
  const lines = Array.from({ length: 3000 }, (_, i) =>
    event(`UID:f${i}`, 'DTSTART:19000101T000000Z', 'RRULE:FREQ=YEARLY;COUNT=99999999;BYMONTH=2;BYMONTHDAY=30')
  ).flat();
  const started = Date.now();
  parseIcsEvents(calendar(...lines), FROM, TO, 'UTC');
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test('text survives escaping and long lines are folded', () => {
  const text = 'A; B, C\\n path\nnext line';
  assert.equal(unescapeIcsText(escapeIcsText(text)), text);
  const folded = foldIcsLine(`SUMMARY:${'é'.repeat(100)}`);
  assert.ok(folded.split('\r\n').every((line) => Buffer.byteLength(line) <= 75));
  assert.equal(folded.replace(/\r\n /g, ''), `SUMMARY:${'é'.repeat(100)}`);
});
