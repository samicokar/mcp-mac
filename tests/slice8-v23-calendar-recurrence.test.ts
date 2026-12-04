import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  expandAndSortCalendarEvents,
  formatDisplayEvent,
  parseLocalDateTime,
  parseStructuredCalendarOutput,
} from '../src/calendar-recurrence.js';
import { loadConfig } from '../src/config.js';
import type { CommandRunner, RunOptions, RunResult } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { FIELD_SEPARATOR, RECORD_SEPARATOR } from '../src/tool-helpers.js';

function makeWindowRecord(start: string, end: string): string {
  return ['WINDOW', start, end].join(FIELD_SEPARATOR);
}

function makeEventRecord(opts: {
  uid: string;
  cal: string;
  summary: string;
  start: string;
  end: string;
  allDay?: boolean;
  recurrence?: string;
  excluded?: string[];
}): string {
  return [
    'EVENT',
    opts.uid,
    opts.cal,
    opts.summary,
    opts.start,
    opts.end,
    opts.allDay ? '1' : '0',
    opts.recurrence ?? '',
    (opts.excluded ?? []).join(','),
  ].join(FIELD_SEPARATOR);
}

async function withMockCalendarServer(
  responder: (script: string, args: readonly string[], options: RunOptions) => RunResult,
  fn: (client: Client) => Promise<void>
): Promise<void> {
  const runner: CommandRunner = {
    async runAppleScript(script, args = [], options = {}) {
      return responder(script, args, options);
    },
    async runShortcuts() {
      throw new Error('Unexpected runShortcuts call in Calendar recurrence tests');
    },
  };

  const server = createServer(runner, loadConfig({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v23-calendar-test-client', version: '0.1.0' });

  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function getText(result: Awaited<ReturnType<Client['callTool']>>): string {
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  const first = result.content[0];
  assert.equal(first.type, 'text');
  return first.text;
}

test('Expands weekly, monthly, and yearly recurring events started years earlier and sorts chronologically', () => {
  const raw = [
    makeWindowRecord('2026-12-04 00:00:00', '2026-12-11 00:00:00'),
    makeEventRecord({
      uid: 'standup-uid',
      cal: 'Work',
      summary: 'Team Standup',
      start: '2024-01-01 09:00:00',
      end: '2024-01-01 09:30:00',
      recurrence: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE,FR',
    }),
    makeEventRecord({
      uid: 'rent-uid',
      cal: 'Home',
      summary: 'Pay Rent',
      start: '2025-01-05 00:00:00',
      end: '2025-01-06 00:00:00',
      allDay: true,
      recurrence: 'FREQ=MONTHLY;BYMONTHDAY=5',
    }),
    makeEventRecord({
      uid: 'anniv-uid',
      cal: 'Personal',
      summary: 'Anniversary',
      start: '2020-12-08 18:00:00',
      end: '2020-12-08 21:00:00',
      recurrence: 'FREQ=YEARLY',
    }),
    makeEventRecord({
      uid: 'lunch-uid',
      cal: 'Work',
      summary: 'Lunch',
      start: '2026-12-04 12:00:00',
      end: '2026-12-04 13:00:00',
    }),
  ].join(RECORD_SEPARATOR);

  const parsed = parseStructuredCalendarOutput(raw);
  assert.ok(parsed.window);
  const formatted = expandAndSortCalendarEvents(parsed.events, parsed.window).map(formatDisplayEvent);

  assert.deepEqual(formatted, [
    'Team Standup (Work) - 2026-12-04 09:00-09:30 [recurring]',
    'Lunch (Work) - 2026-12-04 12:00-13:00',
    'Pay Rent (Home) - 2026-12-05 (All day) [recurring]',
    'Team Standup (Work) - 2026-12-07 09:00-09:30 [recurring]',
    'Anniversary (Personal) - 2026-12-08 18:00-21:00 [recurring]',
    'Team Standup (Work) - 2026-12-09 09:00-09:30 [recurring]',
  ]);
});

test('Skips excluded dates, respects COUNT, date-only UNTIL, all-day UTC-midnight UNTIL, and avoids yesterday all-day leak', () => {
  const raw = [
    makeWindowRecord('2026-12-04 00:00:00', '2026-12-07 00:00:00'),
    // Daily sync where Dec 5 is cancelled
    makeEventRecord({
      uid: 'daily-uid',
      cal: 'Work',
      summary: 'Daily Sync',
      start: '2026-12-01 10:00:00',
      end: '2026-12-01 10:15:00',
      recurrence: 'FREQ=DAILY',
      excluded: ['2026-12-05 10:00:00'],
    }),
    // Timed event with date-only UNTIL=20261204 MUST include Dec 4 09:00 and stop before Dec 5
    makeEventRecord({
      uid: 'until-dateonly',
      cal: 'Work',
      summary: 'Final Day Sprint',
      start: '2026-12-01 09:00:00',
      end: '2026-12-01 09:30:00',
      recurrence: 'FREQ=DAILY;UNTIL=20261204',
    }),
    // All-day event with UTC-midnight UNTIL=20261204T000000Z MUST include Dec 4 even in negative UTC offsets
    makeEventRecord({
      uid: 'until-allday-utc',
      cal: 'Home',
      summary: 'Last All-Day',
      start: '2026-12-02 00:00:00',
      end: '2026-12-03 00:00:00',
      allDay: true,
      recurrence: 'FREQ=DAILY;UNTIL=20261204T000000Z',
    }),
    // Series that ended on Dec 3 via COUNT=3
    makeEventRecord({
      uid: 'ended-count',
      cal: 'Work',
      summary: 'Old Series',
      start: '2026-12-01 08:00:00',
      end: '2026-12-01 08:30:00',
      recurrence: 'FREQ=DAILY;COUNT=3',
    }),
    // Yesterday's all-day event ending at 2026-12-04 00:00:00 (must NOT leak)
    makeEventRecord({
      uid: 'yesterday-allday',
      cal: 'Home',
      summary: 'Yesterday All Day',
      start: '2026-12-03 00:00:00',
      end: '2026-12-04 00:00:00',
      allDay: true,
    }),
    // Multi-day recurring event (2 days long) starting Dec 3 -> overlaps Dec 4
    makeEventRecord({
      uid: 'multiday-rec',
      cal: 'Work',
      summary: 'Two-Day Offsite',
      start: '2026-11-03 09:00:00',
      end: '2026-11-04 17:00:00',
      recurrence: 'FREQ=MONTHLY;BYMONTHDAY=3',
    }),
    // Multi-day all-day event shows date range
    makeEventRecord({
      uid: 'trip-allday',
      cal: 'Personal',
      summary: 'Weekend Trip',
      start: '2026-12-05 00:00:00',
      end: '2026-12-07 00:00:00',
      allDay: true,
    }),
  ].join(RECORD_SEPARATOR);

  const parsed = parseStructuredCalendarOutput(raw);
  assert.ok(parsed.window);
  const formatted = expandAndSortCalendarEvents(parsed.events, parsed.window).map(formatDisplayEvent);

  assert.deepEqual(formatted, [
    'Two-Day Offsite (Work) - 2026-12-03 09:00 to 2026-12-04 17:00 [recurring]',
    'Last All-Day (Home) - 2026-12-04 (All day) [recurring]',
    'Final Day Sprint (Work) - 2026-12-04 09:00-09:30 [recurring]',
    'Daily Sync (Work) - 2026-12-04 10:00-10:15 [recurring]',
    'Weekend Trip (Personal) - 2026-12-05 to 2026-12-06 (All day)',
    'Daily Sync (Work) - 2026-12-06 10:00-10:15 [recurring]',
  ]);
});

test('Safely guards against adversarial/malformed RRULEs (INTERVAL=-1, COUNT=-5, BYDAY=XX, BYSETPOS=0, SECONDLY) and deduplicates overrides', () => {
  const master = makeEventRecord({
    uid: 'same-uid',
    cal: 'Work',
    summary: 'Weekly Review',
    start: '2026-12-04 15:00:00',
    end: '2026-12-04 16:00:00',
    recurrence: 'FREQ=WEEKLY',
  });
  const detachedOverride = makeEventRecord({
    uid: 'same-uid',
    cal: 'Work',
    summary: 'Weekly Review (Special Guest)',
    start: '2026-12-04 15:00:00',
    end: '2026-12-04 16:00:00',
  });

  const raw = [
    makeWindowRecord('2026-12-04 00:00:00', '2026-12-05 00:00:00'),
    master,
    master,
    detachedOverride,
    makeEventRecord({
      uid: 'neg-interval',
      cal: 'Work',
      summary: 'Hang Attempt',
      start: '2026-12-01 09:00:00',
      end: '2026-12-01 10:00:00',
      recurrence: 'FREQ=DAILY;INTERVAL=-1',
    }),
    makeEventRecord({
      uid: 'neg-count',
      cal: 'Work',
      summary: 'Negative Count',
      start: '2026-12-04 09:00:00',
      end: '2026-12-04 10:00:00',
      recurrence: 'FREQ=DAILY;COUNT=-5',
    }),
    makeEventRecord({
      uid: 'bad-byday',
      cal: 'Work',
      summary: 'Invalid ByDay',
      start: '2026-12-01 09:00:00',
      end: '2026-12-01 10:00:00',
      recurrence: 'FREQ=WEEKLY;BYDAY=XX',
    }),
    makeEventRecord({
      uid: 'bad-bysetpos',
      cal: 'Work',
      summary: 'Invalid BySetPos',
      start: '2026-12-01 09:00:00',
      end: '2026-12-01 10:00:00',
      recurrence: 'FREQ=DAILY;BYSETPOS=0',
    }),
    makeEventRecord({
      uid: 'dos-rrule',
      cal: 'Work',
      summary: 'Secondly Bomb',
      start: '2026-12-04 00:00:00',
      end: '2026-12-04 00:00:01',
      recurrence: 'FREQ=SECONDLY',
    }),
  ].join(RECORD_SEPARATOR);

  const parsed = parseStructuredCalendarOutput(raw);
  assert.ok(parsed.window);
  const expanded = expandAndSortCalendarEvents(parsed.events, parsed.window);
  assert.equal(expanded.length, 1);
  // Detached override takes precedence over master at the same uid + start
  assert.equal(formatDisplayEvent(expanded[0]), 'Weekly Review (Special Guest) (Work) - 2026-12-04 15:00-16:00');
  assert.equal(parseLocalDateTime('2026-02-30 10:00:00'), null);
});

test('calendar_get_today_events and calendar_get_upcoming_events expand recurrence over MCP and fail loud on corrupted output', async () => {
  const seenScripts: string[] = [];
  const rawToday = [
    makeWindowRecord('2026-12-04 00:00:00', '2026-12-05 00:00:00'),
    makeEventRecord({
      uid: 'weekly-1',
      cal: 'Work',
      summary: 'Friday Demo',
      start: '2025-01-03 16:00:00',
      end: '2025-01-03 16:45:00',
      recurrence: 'FREQ=WEEKLY;BYDAY=FR',
    }),
  ].join(RECORD_SEPARATOR);

  const rawUpcoming = [
    makeWindowRecord('2026-12-04 00:00:00', '2026-12-12 00:00:00'),
    makeEventRecord({
      uid: 'weekly-1',
      cal: 'Work',
      summary: 'Friday Demo',
      start: '2025-01-03 16:00:00',
      end: '2025-01-03 16:45:00',
      recurrence: 'FREQ=WEEKLY;BYDAY=FR',
    }),
  ].join(RECORD_SEPARATOR);

  await withMockCalendarServer(
    (script, args) => {
      seenScripts.push(script);
      if (args[0] === '1') return { stdout: rawToday, stderr: '' };
      return { stdout: rawUpcoming, stderr: '' };
    },
    async (client) => {
      const today = await client.callTool({ name: 'calendar_get_today_events', arguments: {} });
      assert.equal(today.isError, undefined);
      assert.equal(
        getText(today),
        "Today's Events (1):\nFriday Demo (Work) - 2026-12-04 16:00-16:45 [recurring]"
      );

      const upcoming = await client.callTool({
        name: 'calendar_get_upcoming_events',
        arguments: { days: 8 },
      });
      assert.equal(upcoming.isError, undefined);
      assert.equal(
        getText(upcoming),
        'Upcoming Events (next 8 days, 2):\nFriday Demo (Work) - 2026-12-04 16:00-16:45 [recurring]\nFriday Demo (Work) - 2026-12-11 16:00-16:45 [recurring]'
      );

      // Verify AppleScript guards recurrence against missing value
      assert.match(seenScripts[0], /whose recurrence is not missing value and recurrence is not ""/);
    }
  );

  // Corrupted non-WINDOW stdout must fail loud with isError: true
  await withMockCalendarServer(
    () => ({ stdout: 'GARBAGE_OUTPUT', stderr: '' }),
    async (client) => {
      const badToday = await client.callTool({ name: 'calendar_get_today_events', arguments: {} });
      const badUpcoming = await client.callTool({
        name: 'calendar_get_upcoming_events',
        arguments: { days: 7 },
      });
      assert.equal(badToday.isError, true);
      assert.equal(badUpcoming.isError, true);
      assert.match(getText(badToday), /Unexpected response from Calendar/);
      assert.match(getText(badUpcoming), /Unexpected response from Calendar/);
    }
  );
});
