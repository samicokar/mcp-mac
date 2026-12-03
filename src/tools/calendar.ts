import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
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

const CALENDAR_TODAY_EVENTS_SCRIPT = `
set todayStart to (current date)
set time of todayStart to 0
copy todayStart to todayEnd
set time of todayEnd to 86399
set todayEvents to {}
tell application "Calendar"
  repeat with aCal in calendars
    set rawTitle to name of aCal
    if rawTitle is missing value then
      set calName to "(Untitled Calendar)"
    else
      set calName to (rawTitle as text)
    end if
    set matchedEvents to (every event of aCal whose end date > todayStart and start date <= todayEnd)
    repeat with anEvent in matchedEvents
      set rawSummary to summary of anEvent
      if rawSummary is missing value then
        set eventSummary to "(Untitled Event)"
      else
        set eventSummary to (rawSummary as text)
      end if
      set eventTime to (start date of anEvent as string)
      set end of todayEvents to (eventSummary & " (" & calName & ") - " & eventTime)
    end repeat
  end repeat
end tell
set AppleScript's text item delimiters to (character id 30)
set outText to todayEvents as text
set AppleScript's text item delimiters to ""
return outText
`;

const CALENDAR_UPCOMING_EVENTS_SCRIPT = `
on run argv
  set numDays to (item 1 of argv) as integer
  set startDate to (current date)
  set time of startDate to 0
  set endDate to startDate + (numDays * 24 * 60 * 60)
  set upcomingEvents to {}
  tell application "Calendar"
    repeat with aCal in calendars
      set rawTitle to name of aCal
      if rawTitle is missing value then
        set calName to "(Untitled Calendar)"
      else
        set calName to (rawTitle as text)
      end if
      set matchedEvents to (every event of aCal whose end date > startDate and start date < endDate)
      repeat with anEvent in matchedEvents
        set rawSummary to summary of anEvent
        if rawSummary is missing value then
          set eventSummary to "(Untitled Event)"
        else
          set eventSummary to (rawSummary as text)
        end if
        set eventTime to (start date of anEvent as string)
        set end of upcomingEvents to (eventSummary & " (" & calName & ") - " & eventTime)
      end repeat
    end repeat
  end tell
  set AppleScript's text item delimiters to (character id 30)
  set outText to upcomingEvents as text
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
        "Get today's events across all calendars (note: AppleScript Calendar queries do not expand recurring series started before today)",
      annotations: readOnlyAnnotations("Get Today's Calendar Events"),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(CALENDAR_TODAY_EVENTS_SCRIPT, [], {
          appName: 'Calendar',
          timeoutMs,
        });
        const events = splitDelimitedRecords(stdout);
        if (events.length === 0) {
          return okText('No events scheduled for today');
        }
        return okText(`Today's Events (${events.length}):\n${events.join('\n')}`);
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
        'Get upcoming events across all calendars within a number of days (note: AppleScript Calendar queries do not expand recurring series started earlier)',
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
          CALENDAR_UPCOMING_EVENTS_SCRIPT,
          [String(days)],
          { appName: 'Calendar', timeoutMs }
        );
        const events = splitDelimitedRecords(stdout);
        if (events.length === 0) {
          return okText(`No events scheduled in the next ${days} days`);
        }
        return okText(`Upcoming Events (next ${days} days):\n${events.join('\n')}`);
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
