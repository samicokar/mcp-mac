import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  expandAndSortCalendarEvents,
  formatDisplayEvent,
  parseStructuredCalendarOutput,
} from '../calendar-recurrence.js';
import type { ServerConfig } from '../config.js';
import { parseStrictDateTime, toComparableMinutes } from '../date-utils.js';
import type { CommandRunner } from '../runner.js';
import {
  errText,
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const CALENDAR_QUERY_MIN_TIMEOUT_MS = 30_000;

const CALENDAR_LIST_SCRIPT = `
set calendarInfo to {}
tell application "Calendar"
  repeat with aCal in calendars
    set rawTitle to name of aCal
    if rawTitle is missing value then
      set calName to "(Untitled Calendar)"
    else
      set calName to (rawTitle as text)
    end if
    set eventCount to count of events in aCal
    set end of calendarInfo to (calName & ": " & eventCount & " events")
  end repeat
end tell
set AppleScript's text item delimiters to (character id 30)
set outText to calendarInfo as text
set AppleScript's text item delimiters to ""
return outText
`;

const CALENDAR_WINDOW_EVENTS_SCRIPT = `
on pad2(n)
  if n < 10 then return "0" & (n as text)
  return (n as text)
end pad2

on formatLocalDate(d)
  set y to year of d
  set m to (month of d) as integer
  set dy to day of d
  set t to time of d
  set hh to t div 3600
  set mm to (t mod 3600) div 60
  set ss to t mod 60
  return (y as text) & "-" & my pad2(m) & "-" & my pad2(dy) & " " & my pad2(hh) & ":" & my pad2(mm) & ":" & my pad2(ss)
end formatLocalDate

on cleanField(rawVal)
  set s to (rawVal as text)
  repeat with badChar in {character id 30, character id 31, return, linefeed}
    set AppleScript's text item delimiters to (contents of badChar)
    set parts to text items of s
    set AppleScript's text item delimiters to " "
    set s to parts as text
  end repeat
  set AppleScript's text item delimiters to ""
  return s
end cleanField

on run argv
  set numDays to (item 1 of argv) as integer
  set windowStart to (current date)
  set time of windowStart to 0
  -- Advance by calendar days via midnight + seconds, then normalize time to 0 for DST safety
  set windowEnd to windowStart + (numDays * 24 * 60 * 60) + 43200
  set time of windowEnd to 0

  set rawEvents to {}
  tell application "Calendar"
    repeat with i from 1 to count of calendars
      set aCal to item i of calendars
      set calName to "(Untitled Calendar)"
      try
        set rawName to name of aCal
        if rawName is not missing value then set calName to (rawName as text)
      end try

      set combinedEvents to {}
      try
        set windowMatches to (every event of aCal whose end date >= windowStart and start date < windowEnd)
        set combinedEvents to combinedEvents & windowMatches
      end try
      try
        -- Guard against missing value (Apple Calendar returns missing value, not "", for non-recurring events)
        set recurringMatches to (every event of aCal whose recurrence is not missing value and recurrence is not "" and start date < windowEnd)
        set combinedEvents to combinedEvents & recurringMatches
      end try

      repeat with j from 1 to count of combinedEvents
        try
          set anEvent to item j of combinedEvents
          set evUid to ""
          try
            set rawUid to uid of anEvent
            if rawUid is not missing value then set evUid to (rawUid as text)
          end try
          set evSummary to "(Untitled Event)"
          try
            set rawSummary to summary of anEvent
            if rawSummary is not missing value and (rawSummary as text) is not "" then set evSummary to (rawSummary as text)
          end try
          set evStart to start date of anEvent
          set evEnd to end date of anEvent
          set evAllDay to false
          try
            set evAllDay to (allday event of anEvent)
          end try
          set evRecurrence to ""
          try
            set rawRec to recurrence of anEvent
            if rawRec is not missing value then set evRecurrence to (rawRec as text)
          end try
          set evExcluded to {}
          if evRecurrence is not "" then
            try
              set rawEx to excluded dates of anEvent
              if rawEx is not missing value then set evExcluded to rawEx
            end try
          end if
          set end of rawEvents to {evUid, calName, evSummary, evStart, evEnd, evAllDay, evRecurrence, evExcluded}
        end try
      end repeat
    end repeat
  end tell

  set fieldSep to (character id 31)
  set outRecords to {"WINDOW" & fieldSep & my formatLocalDate(windowStart) & fieldSep & my formatLocalDate(windowEnd)}

  repeat with i from 1 to count of rawEvents
    set ev to item i of rawEvents
    set allDayFlag to "0"
    if (item 6 of ev) is true then set allDayFlag to "1"

    set exFormatted to {}
    set exList to item 8 of ev
    repeat with k from 1 to count of exList
      try
        set end of exFormatted to my formatLocalDate(contents of (item k of exList))
      end try
    end repeat
    set AppleScript's text item delimiters to ","
    set exStr to exFormatted as text
    set AppleScript's text item delimiters to ""

    set rowFields to {"EVENT", my cleanField(item 1 of ev), my cleanField(item 2 of ev), my cleanField(item 3 of ev), my formatLocalDate(item 4 of ev), my formatLocalDate(item 5 of ev), allDayFlag, my cleanField(item 7 of ev), exStr}
    set AppleScript's text item delimiters to fieldSep
    set rowText to rowFields as text
    set AppleScript's text item delimiters to ""
    set end of outRecords to rowText
  end repeat

  set AppleScript's text item delimiters to (character id 30)
  set outText to outRecords as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const CALENDAR_CREATE_EVENT_SCRIPT = `
on run argv
  set calendarName to item 1 of argv
  set eventTitle to item 2 of argv
  set eventNotes to item 3 of argv

  set startYear to (item 4 of argv) as integer
  set startMonth to (item 5 of argv) as integer
  set startDay to (item 6 of argv) as integer
  set startHour to (item 7 of argv) as integer
  set startMinute to (item 8 of argv) as integer

  set endYear to (item 9 of argv) as integer
  set endMonth to (item 10 of argv) as integer
  set endDay to (item 11 of argv) as integer
  set endHour to (item 12 of argv) as integer
  set endMinute to (item 13 of argv) as integer

  -- Construct dates OUTSIDE tell block and set day to 1 first to avoid month-end rollover
  set startDate to (current date)
  set day of startDate to 1
  set year of startDate to startYear
  set month of startDate to startMonth
  set day of startDate to startDay
  set time of startDate to (startHour * 3600 + startMinute * 60)

  set endDate to (current date)
  set day of endDate to 1
  set year of endDate to endYear
  set month of endDate to endMonth
  set day of endDate to endDay
  set time of endDate to (endHour * 3600 + endMinute * 60)

  set statusCode to "CREATED"
  set createdSummary to ""
  set resolvedCalName to ""

  tell application "Calendar"
    set targetCalendar to missing value
    if calendarName is "" then
      repeat with aCal in calendars
        if writable of aCal then
          set targetCalendar to aCal
          exit repeat
        end if
      end repeat
      if targetCalendar is missing value then
        set statusCode to "NO_WRITABLE_CALENDAR"
      end if
    else
      set targetCalendar to calendar calendarName
      if not (writable of targetCalendar) then
        set statusCode to "READ_ONLY_CALENDAR"
        set resolvedCalName to (name of targetCalendar as text)
      end if
    end if

    if statusCode is "CREATED" then
      set newEvent to make new event at end of events of targetCalendar with properties {summary:eventTitle, start date:startDate, end date:endDate}
      if eventNotes is not "" then
        set description of newEvent to eventNotes
      end if
      set rawSummary to summary of newEvent
      if rawSummary is missing value then
        set createdSummary to eventTitle
      else
        set createdSummary to (rawSummary as text)
      end if
      set resolvedCalName to (name of targetCalendar as text)
    end if
  end tell

  if statusCode is "NO_WRITABLE_CALENDAR" then
    return "NO_WRITABLE_CALENDAR"
  end if
  if statusCode is "READ_ONLY_CALENDAR" then
    return "READ_ONLY_CALENDAR:" & resolvedCalName
  end if
  return "Event created: " & createdSummary & " in calendar: " & resolvedCalName
end run
`;

export function registerCalendarReadTools(
  server: McpServer,
  runner: CommandRunner,
  config: ServerConfig
): void {
  const timeoutMs = Math.max(config.defaultTimeoutMs, CALENDAR_QUERY_MIN_TIMEOUT_MS);

  server.registerTool(
    'calendar_get_calendars',
    {
      title: 'List Calendars',
      description: 'Get all calendars with event counts',
      annotations: readOnlyAnnotations('List Calendars'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(CALENDAR_LIST_SCRIPT, [], {
          appName: 'Calendar',
          timeoutMs,
        });
        const calendars = splitDelimitedRecords(stdout);
        if (calendars.length === 0) {
          return okText('No calendars found');
        }
        return okText(`Calendars (${calendars.length}):\n${calendars.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting calendars');
      }
    }
  );

  server.registerTool(
    'calendar_get_today_events',
    {
      title: "Get Today's Calendar Events",
      description:
        "Get today's events across all calendars, including recurring events (with cancelled dates excluded) sorted chronologically",
      annotations: readOnlyAnnotations("Get Today's Calendar Events"),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(CALENDAR_WINDOW_EVENTS_SCRIPT, ['1'], {
          appName: 'Calendar',
          timeoutMs,
        });
        if (!stdout.trim()) {
          return okText('No events scheduled for today');
        }
        const { window, events: rawEvents } = parseStructuredCalendarOutput(stdout);
        if (!window) {
          return errText('Unexpected response from Calendar while reading today\'s events.');
        }
        if (rawEvents.length === 0) {
          return okText('No events scheduled for today');
        }
        const expanded = expandAndSortCalendarEvents(rawEvents, window);
        if (expanded.length === 0) {
          return okText('No events scheduled for today');
        }
        const lines = expanded.map(formatDisplayEvent);
        return okText(`Today's Events (${lines.length}):\n${lines.join('\n')}`);
      } catch (error) {
        return handleToolError(error, "Error getting today's events");
      }
    }
  );

  server.registerTool(
    'calendar_get_upcoming_events',
    {
      title: 'Get Upcoming Calendar Events',
      description:
        'Get upcoming events across all calendars within a number of days, including recurring events (with cancelled dates excluded) sorted chronologically',
      inputSchema: z.object({
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe('Number of days ahead to look (default: 7, max: 365)'),
      }),
      annotations: readOnlyAnnotations('Get Upcoming Calendar Events'),
    },
    async ({ days = 7 }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          CALENDAR_WINDOW_EVENTS_SCRIPT,
          [String(days)],
          { appName: 'Calendar', timeoutMs }
        );
        if (!stdout.trim()) {
          return okText(`No events scheduled in the next ${days} days`);
        }
        const { window, events: rawEvents } = parseStructuredCalendarOutput(stdout);
        if (!window) {
          return errText(`Unexpected response from Calendar while reading upcoming events (next ${days} days).`);
        }
        if (rawEvents.length === 0) {
          return okText(`No events scheduled in the next ${days} days`);
        }
        const expanded = expandAndSortCalendarEvents(rawEvents, window);
        if (expanded.length === 0) {
          return okText(`No events scheduled in the next ${days} days`);
        }
        const lines = expanded.map(formatDisplayEvent);
        return okText(`Upcoming Events (next ${days} days, ${lines.length}):\n${lines.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting upcoming events');
      }
    }
  );
}

export function registerCalendarWriteTools(
  server: McpServer,
  runner: CommandRunner,
  config: ServerConfig
): void {
  const timeoutMs = Math.max(config.defaultTimeoutMs, CALENDAR_QUERY_MIN_TIMEOUT_MS);

  server.registerTool(
    'calendar_create_event',
    {
      title: 'Create Calendar Event',
      description: 'Create a new event in Apple Calendar',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(500).describe('Event title/summary'),
        start_datetime: z
          .string()
          .trim()
          .describe('Start date and time in YYYY-MM-DD HH:MM (24-hour) format'),
        end_datetime: z
          .string()
          .trim()
          .describe('End date and time in YYYY-MM-DD HH:MM (24-hour) format'),
        calendar: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Target calendar name (optional; uses your first writable calendar when omitted)'),
        notes: z.string().max(10_000).optional().describe('Optional event notes/description'),
      }),
      annotations: localWriteAnnotations('Create Calendar Event'),
    },
    async ({ title, start_datetime, end_datetime, calendar = '', notes = '' }) => {
      const start = parseStrictDateTime(start_datetime);
      if (!start) {
        return errText(
          `Invalid start_datetime "${start_datetime}". Expected a real date/time in YYYY-MM-DD HH:MM format.`
        );
      }

      const end = parseStrictDateTime(end_datetime);
      if (!end) {
        return errText(
          `Invalid end_datetime "${end_datetime}". Expected a real date/time in YYYY-MM-DD HH:MM format.`
        );
      }

      if (toComparableMinutes(end) <= toComparableMinutes(start)) {
        return errText('Invalid event times: end_datetime must be after start_datetime.');
      }

      try {
        const { stdout } = await runner.runAppleScript(
          CALENDAR_CREATE_EVENT_SCRIPT,
          [
            calendar,
            title,
            notes,
            String(start.year),
            String(start.month),
            String(start.day),
            String(start.hour),
            String(start.minute),
            String(end.year),
            String(end.month),
            String(end.day),
            String(end.hour),
            String(end.minute),
          ],
          { appName: 'Calendar', timeoutMs }
        );
        const output = stdout.trim();
        if (output === 'NO_WRITABLE_CALENDAR') {
          return errText('No writable calendar found in Apple Calendar.');
        }
        if (output.startsWith('READ_ONLY_CALENDAR:')) {
          const calName = output.slice('READ_ONLY_CALENDAR:'.length);
          return errText(
            `Calendar "${calName}" is read-only (such as a holiday or subscribed calendar). Choose a writable calendar instead.`
          );
        }
        return okText(output || `Event created: ${title}`);
      } catch (error) {
        return handleToolError(error, 'Error creating calendar event');
      }
    }
  );
}
