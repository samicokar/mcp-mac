import rrulePkg from 'rrule';
import { FIELD_SEPARATOR, RECORD_SEPARATOR } from './tool-helpers.js';

const { RRule } = rrulePkg;

export interface LocalDateTime {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

export interface RawCalendarEvent {
  uid: string;
  calendarName: string;
  summary: string;
  start: LocalDateTime;
  end: LocalDateTime;
  allDay: boolean;
  recurrence: string;
  excludedDates: LocalDateTime[];
}

export interface ExpandedCalendarEvent {
  uid: string;
  calendarName: string;
  summary: string;
  start: LocalDateTime;
  end: LocalDateTime;
  allDay: boolean;
  recurring: boolean;
}

export interface CalendarWindow {
  start: LocalDateTime;
  end: LocalDateTime;
}

const MAX_OCCURRENCES_PER_SERIES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_TIME_REGEX = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

export function parseLocalDateTime(raw: string): LocalDateTime | null {
  const match = DATE_TIME_REGEX.exec(raw.trim());
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const hour = Number.parseInt(match[4], 10);
  const minute = Number.parseInt(match[5], 10);
  const second = Number.parseInt(match[6], 10);

  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  ) {
    return null;
  }
  return { year, month, day, hour, minute, second };
}

export function toFloatingUtcMs(dt: LocalDateTime): number {
  return Date.UTC(dt.year, dt.month - 1, dt.day, dt.hour, dt.minute, dt.second);
}

export function fromFloatingUtcMs(ms: number): LocalDateTime {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateKey(dt: LocalDateTime): string {
  return `${dt.year}-${pad2(dt.month)}-${pad2(dt.day)}`;
}

export function formatDateTimeKey(dt: LocalDateTime): string {
  return `${formatDateKey(dt)} ${pad2(dt.hour)}:${pad2(dt.minute)}`;
}

export function formatDisplayEvent(ev: ExpandedCalendarEvent): string {
  const recurringTag = ev.recurring ? ' [recurring]' : '';
  if (ev.allDay) {
    const startMs = toFloatingUtcMs(ev.start);
    const endMs = toFloatingUtcMs(ev.end);
    // Multi-day all-day events span > 1 day (Calendar stores exclusive midnight end date)
    if (endMs - startMs > DAY_MS) {
      const lastInclusiveDay = fromFloatingUtcMs(endMs - 1000);
      return `${ev.summary} (${ev.calendarName}) - ${formatDateKey(ev.start)} to ${formatDateKey(lastInclusiveDay)} (All day)${recurringTag}`;
    }
    return `${ev.summary} (${ev.calendarName}) - ${formatDateKey(ev.start)} (All day)${recurringTag}`;
  }
  const startDay = formatDateKey(ev.start);
  const endDay = formatDateKey(ev.end);
  const startTime = `${pad2(ev.start.hour)}:${pad2(ev.start.minute)}`;
  const endTime = `${pad2(ev.end.hour)}:${pad2(ev.end.minute)}`;
  const when =
    startDay === endDay
      ? `${startDay} ${startTime}-${endTime}`
      : `${startDay} ${startTime} to ${endDay} ${endTime}`;
  return `${ev.summary} (${ev.calendarName}) - ${when}${recurringTag}`;
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
}

export function parseStructuredCalendarOutput(rawOutput: string): {
  window: CalendarWindow | null;
  events: RawCalendarEvent[];
} {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return { window: null, events: [] };
  }

  const records = trimmed
    .split(RECORD_SEPARATOR)
    .map((r) => r.trim())
    .filter((r) => r.length > 0);

  let window: CalendarWindow | null = null;
  const events: RawCalendarEvent[] = [];

  for (const record of records) {
    const fields = record.split(FIELD_SEPARATOR);
    if (fields[0] === 'WINDOW') {
      const start = parseLocalDateTime(fields[1] ?? '');
      const end = parseLocalDateTime(fields[2] ?? '');
      if (start && end) {
        window = { start, end };
      }
      continue;
    }

    if (fields[0] !== 'EVENT') continue;

    const uid = sanitizeSingleLine(fields[1] ?? '');
    const calendarName = sanitizeSingleLine(fields[2] ?? '') || '(Untitled Calendar)';
    const summary = sanitizeSingleLine(fields[3] ?? '') || '(Untitled Event)';
    const start = parseLocalDateTime(fields[4] ?? '');
    const end = parseLocalDateTime(fields[5] ?? '');
    const allDay = fields[6] === '1';
    const recurrence = sanitizeSingleLine(fields[7] ?? '');
    const rawExcluded = (fields[8] ?? '').trim();

    if (!start || !end) continue;

    const excludedDates: LocalDateTime[] = [];
    if (rawExcluded) {
      for (const token of rawExcluded.split(',')) {
        const parsed = parseLocalDateTime(token);
        if (parsed) excludedDates.push(parsed);
      }
    }

    events.push({
      uid,
      calendarName,
      summary,
      start,
      end,
      allDay,
      recurrence,
      excludedDates,
    });
  }

  return { window, events };
}

function convertUtcInstantToLocalFloating(utcDate: Date): Date {
  return new Date(
    Date.UTC(
      utcDate.getFullYear(),
      utcDate.getMonth(),
      utcDate.getDate(),
      utcDate.getHours(),
      utcDate.getMinutes(),
      utcDate.getSeconds()
    )
  );
}

function endOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));
}

function expandRecurringSeries(
  event: RawCalendarEvent,
  windowStartMs: number,
  windowEndMs: number
): ExpandedCalendarEvent[] {
  const ruleText = event.recurrence.replace(/^RRULE:/i, '').trim();
  if (!ruleText) return [];

  let parsedOptions;
  try {
    parsedOptions = RRule.parseString(ruleText);
  } catch {
    return [];
  }

  if (parsedOptions.freq === undefined) {
    return [];
  }

  // Block high-frequency rules (SECONDLY/MINUTELY) that could stall expansion
  if (parsedOptions.freq === RRule.SECONDLY || parsedOptions.freq === RRule.MINUTELY) {
    return [];
  }

  // Validate interval and count to prevent rrule infinite loops (e.g. INTERVAL=-1) or bogus results (COUNT=-5)
  if (
    parsedOptions.interval !== undefined &&
    parsedOptions.interval !== null &&
    (!Number.isInteger(parsedOptions.interval) || parsedOptions.interval < 1)
  ) {
    return [];
  }
  if (
    parsedOptions.count !== undefined &&
    parsedOptions.count !== null &&
    (!Number.isInteger(parsedOptions.count) || parsedOptions.count < 1)
  ) {
    return [];
  }

  const startMs = toFloatingUtcMs(event.start);
  const endMs = toFloatingUtcMs(event.end);
  const durationMs = Math.max(0, endMs - startMs);

  // Normalize UNTIL for floating-local-time expansion:
  // - Date-only UNTIL=YYYYMMDD: inclusive through 23:59:59.999 of that date
  // - All-day event with UTC midnight UNTIL=YYYYMMDDT000000Z: keep UTC date inclusive (avoids negative-TZ shift)
  // - Timed event with UTC UNTIL=...Z: convert UTC instant to local floating wall-clock time
  if (parsedOptions.until) {
    const isDateOnlyUntil = /\bUNTIL=\d{8}(?:;|$)/i.test(ruleText);
    const isUtcMidnightUntil = /\bUNTIL=\d{8}T000000Z\b/i.test(ruleText);
    const isUtcUntil = /\bUNTIL=\d{8}T\d{6}Z\b/i.test(ruleText);

    if (isDateOnlyUntil || (event.allDay && isUtcMidnightUntil)) {
      parsedOptions.until = endOfUtcDay(parsedOptions.until);
    } else if (isUtcUntil) {
      parsedOptions.until = convertUtcInstantToLocalFloating(parsedOptions.until);
    }
  }

  // Look back by durationMs so multi-day recurring events starting before windowStart are caught
  const searchFrom = new Date(Math.max(startMs, windowStartMs - durationMs));
  const searchTo = new Date(windowEndMs);
  if (searchFrom.getTime() > searchTo.getTime()) {
    return [];
  }

  const excludedDateTimes = new Set(event.excludedDates.map(formatDateTimeKey));
  const excludedDays = new Set(event.excludedDates.map(formatDateKey));

  const results: ExpandedCalendarEvent[] = [];
  let yielded = 0;

  try {
    const rule = new RRule({
      ...parsedOptions,
      dtstart: new Date(startMs),
    });

    rule.between(searchFrom, searchTo, true, (occurrenceDate) => {
      yielded++;
      if (yielded > MAX_OCCURRENCES_PER_SERIES) {
        return false;
      }

      const occStartMs = occurrenceDate.getTime();
      const occEndMs = occStartMs + durationMs;

      // Strict overlap: [occStart, occEnd) overlaps [windowStart, windowEnd)
      const overlaps =
        durationMs === 0
          ? occStartMs >= windowStartMs && occStartMs < windowEndMs
          : occEndMs > windowStartMs && occStartMs < windowEndMs;
      if (!overlaps) {
        return true;
      }

      const occStart = fromFloatingUtcMs(occStartMs);
      if (excludedDateTimes.has(formatDateTimeKey(occStart))) {
        return true;
      }
      if (event.allDay && excludedDays.has(formatDateKey(occStart))) {
        return true;
      }

      results.push({
        uid: event.uid,
        calendarName: event.calendarName,
        summary: event.summary,
        start: occStart,
        end: fromFloatingUtcMs(occEndMs),
        allDay: event.allDay,
        recurring: true,
      });
      return true;
    });
  } catch {
    // Gracefully skip any single event with a corrupted or unsupported RRULE (e.g. BYDAY=XX, BYSETPOS=0)
    return [];
  }

  return results;
}

export function expandAndSortCalendarEvents(
  rawEvents: readonly RawCalendarEvent[],
  window: CalendarWindow
): ExpandedCalendarEvent[] {
  const windowStartMs = toFloatingUtcMs(window.start);
  const windowEndMs = toFloatingUtcMs(window.end);

  const expanded: ExpandedCalendarEvent[] = [];
  const seen = new Set<string>();

  const addUnique = (item: ExpandedCalendarEvent) => {
    // Dedup by calendar + uid (or summary when uid missing) + start time so detached overrides win
    const identity = item.uid || item.summary;
    const key = `${item.calendarName}|${identity}|${formatDateTimeKey(item.start)}`;
    if (seen.has(key)) return;
    seen.add(key);
    expanded.push(item);
  };

  // Process non-recurring events (including detached edited occurrences) first so overrides take precedence
  for (const ev of rawEvents) {
    if (ev.recurrence) continue;

    const startMs = toFloatingUtcMs(ev.start);
    const endMs = toFloatingUtcMs(ev.end);
    const overlaps =
      endMs <= startMs
        ? startMs >= windowStartMs && startMs < windowEndMs
        : endMs > windowStartMs && startMs < windowEndMs;
    if (!overlaps) continue;

    addUnique({
      uid: ev.uid,
      calendarName: ev.calendarName,
      summary: ev.summary,
      start: ev.start,
      end: ev.end,
      allDay: ev.allDay,
      recurring: false,
    });
  }

  for (const ev of rawEvents) {
    if (!ev.recurrence) continue;
    for (const occ of expandRecurringSeries(ev, windowStartMs, windowEndMs)) {
      addUnique(occ);
    }
  }

  expanded.sort((a, b) => {
    const diff = toFloatingUtcMs(a.start) - toFloatingUtcMs(b.start);
    if (diff !== 0) return diff;
    const calDiff = a.calendarName.localeCompare(b.calendarName);
    if (calDiff !== 0) return calDiff;
    return a.summary.localeCompare(b.summary);
  });

  return expanded;
}
