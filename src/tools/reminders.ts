import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { parseStrictDate } from '../date-utils.js';
import type { CommandRunner } from '../runner.js';
import {
  errText,
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const REMINDERS_LISTS_SCRIPT = `
set listInfo to {}
tell application "Reminders"
  repeat with aList in lists
    set rawName to name of aList
    if rawName is missing value then
      set listName to "(Untitled List)"
    else
      set listName to (rawName as text)
    end if
    set reminderCount to count of reminders in aList
    set end of listInfo to (listName & ": " & reminderCount & " reminders")
  end repeat
end tell
set AppleScript's text item delimiters to (character id 30)
set outText to listInfo as text
set AppleScript's text item delimiters to ""
return outText
`;

const REMINDERS_INCOMPLETE_SCRIPT = `
on run argv
  set numLimit to (item 1 of argv) as integer
  set incompleteReminders to {}
  set reminderCount to 0
  tell application "Reminders"
    repeat with aList in lists
      if reminderCount >= numLimit then exit repeat
      set rawListName to name of aList
      if rawListName is missing value then
        set listName to "(Untitled List)"
      else
        set listName to (rawListName as text)
      end if
      set openNames to name of (every reminder of aList whose completed is false)
      repeat with rawName in openNames
        if reminderCount >= numLimit then exit repeat
        if rawName is missing value then
          set reminderName to "(Untitled Reminder)"
        else
          set reminderName to (rawName as text)
        end if
        set end of incompleteReminders to (reminderName & " (List: " & listName & ")")
        set reminderCount to reminderCount + 1
      end repeat
    end repeat
  end tell
  set AppleScript's text item delimiters to (character id 30)
  set outText to incompleteReminders as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const REMINDERS_CREATE_SCRIPT = `
on run argv
  set listName to item 1 of argv
  set reminderTitle to item 2 of argv
  set reminderNotes to item 3 of argv
  set hasDate to ((item 4 of argv) is "1")
  set dueDateObj to missing value

  if hasDate then
    set y to (item 5 of argv) as integer
    set m to (item 6 of argv) as integer
    set d to (item 7 of argv) as integer
    set dueDateObj to (current date)
    set day of dueDateObj to 1
    set year of dueDateObj to y
    set month of dueDateObj to m
    set day of dueDateObj to d
    set time of dueDateObj to 0
  end if

  set createdName to ""
  set resolvedListName to ""
  tell application "Reminders"
    if listName is "" then
      set targetList to default list
    else
      set targetList to list listName
    end if
    set newReminder to make new reminder at end of reminders of targetList with properties {name:reminderTitle}
    if reminderNotes is not "" then
      set body of newReminder to reminderNotes
    end if
    if hasDate then
      -- allday due date sets a date without a 12:00 AM midnight alarm (Reminders.sdef)
      set allday due date of newReminder to dueDateObj
    end if
    set rawName to name of newReminder
    if rawName is missing value then
      set createdName to reminderTitle
    else
      set createdName to (rawName as text)
    end if
    set resolvedListName to (name of targetList as text)
  end tell
  return "Reminder created: " & createdName & " in list: " & resolvedListName
end run
`;

const REMINDERS_COMPLETE_SCRIPT = `
on run argv
  set targetTitle to item 1 of argv
  set targetListName to item 2 of argv
  set listNotFound to false
  set matchCount to 0
  set matchedLists to {}
  set matchedReminder to missing value
  set matchedListName to ""
  set completedOk to false

  tell application "Reminders"
    if targetListName is not "" then
      set listsToSearch to (every list whose name is targetListName)
      if (count of listsToSearch) is 0 then
        set listNotFound to true
      end if
    else
      set listsToSearch to lists
    end if

    if not listNotFound then
      repeat with i from 1 to count of listsToSearch
        set aList to item i of listsToSearch
        set listLabel to "(Untitled List)"
        try
          set rawListName to name of aList
          if rawListName is not missing value then set listLabel to (rawListName as text)
        end try

        set candidates to {}
        try
          set candidates to (every reminder of aList whose completed is false and name is targetTitle)
        end try
        repeat with j from 1 to count of candidates
          set aRem to item j of candidates
          set remName to ""
          try
            set rawRemName to name of aRem
            if rawRemName is not missing value then set remName to (rawRemName as text)
          end try

          set exactMatch to false
          considering case
            if remName is targetTitle then set exactMatch to true
          end considering

          if exactMatch then
            set matchCount to matchCount + 1
            set end of matchedLists to listLabel
            if matchCount is 1 then
              set matchedReminder to aRem
              set matchedListName to listLabel
            end if
          end if
        end repeat
      end repeat

      if matchCount is 1 and matchedReminder is not missing value then
        set completed of matchedReminder to true
        try
          set completedOk to (completed of matchedReminder)
        end try
      end if
    end if
  end tell

  if listNotFound then
    return "LIST_NOT_FOUND"
  end if
  if matchCount is 0 then
    return "NOT_FOUND"
  end if
  if matchCount > 1 then
    set AppleScript's text item delimiters to (character id 30)
    set listSummary to matchedLists as text
    set AppleScript's text item delimiters to ""
    return "AMBIGUOUS:" & matchCount & ":" & listSummary
  end if
  if completedOk is not true then
    return "UPDATE_FAILED:" & matchedListName
  end if
  return "COMPLETED:" & matchedListName
end run
`;

export function registerRemindersReadTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'reminders_get_lists',
    {
      title: 'Get Reminder Lists',
      description: 'Get all reminder lists with reminder counts',
      annotations: readOnlyAnnotations('Get Reminder Lists'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(REMINDERS_LISTS_SCRIPT, [], {
          appName: 'Reminders',
        });
        const lists = splitDelimitedRecords(stdout);
        if (lists.length === 0) {
          return okText('No reminder lists found');
        }
        return okText(`Reminder Lists (${lists.length}):\n${lists.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting reminder lists');
      }
    }
  );

  server.registerTool(
    'reminders_get_incomplete_reminders',
    {
      title: 'Get Incomplete Reminders',
      description: 'Get incomplete reminders across all lists',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum number of reminders to return (default: 10, max: 200)'),
      }),
      annotations: readOnlyAnnotations('Get Incomplete Reminders'),
    },
    async ({ limit = 10 }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          REMINDERS_INCOMPLETE_SCRIPT,
          [String(limit)],
          { appName: 'Reminders' }
        );
        const items = splitDelimitedRecords(stdout);
        if (items.length === 0) {
          return okText('No incomplete reminders found');
        }
        return okText(`Incomplete Reminders (limit: ${limit}):\n${items.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting incomplete reminders');
      }
    }
  );
}

export function registerRemindersWriteTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'reminders_create_reminder',
    {
      title: 'Create Reminder',
      description: 'Create a new reminder with a title and optional all-day due date, list, and notes',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(500).describe('Reminder title'),
        due_date: z
          .string()
          .trim()
          .optional()
          .describe('Optional all-day due date in YYYY-MM-DD format'),
        list: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Target reminder list name (optional; uses your default Reminders list when omitted)'),
        notes: z.string().max(10_000).optional().describe('Optional reminder notes/body'),
      }),
      annotations: localWriteAnnotations('Create Reminder'),
    },
    async ({ title, due_date, list = '', notes = '' }) => {
      let hasDate = '0';
      let year = '0';
      let month = '0';
      let day = '0';

      if (due_date !== undefined && due_date !== '') {
        const parsed = parseStrictDate(due_date);
        if (!parsed) {
          return errText(`Invalid due_date "${due_date}". Expected a real calendar date in YYYY-MM-DD format.`);
        }
        hasDate = '1';
        year = String(parsed.year);
        month = String(parsed.month);
        day = String(parsed.day);
      }

      try {
        const { stdout } = await runner.runAppleScript(
          REMINDERS_CREATE_SCRIPT,
          [list, title, notes, hasDate, year, month, day],
          { appName: 'Reminders' }
        );
        return okText(stdout.trim() || `Reminder created: ${title}`);
      } catch (error) {
        return handleToolError(error, 'Error creating reminder');
      }
    }
  );

  server.registerTool(
    'reminders_complete_reminder',
    {
      title: 'Complete Reminder',
      description:
        'Mark a single matching incomplete reminder as completed (refuses if multiple incomplete reminders share the exact title)',
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('Exact case-sensitive title of the incomplete reminder to mark done'),
        list: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional reminder list name to narrow the match'),
      }),
      annotations: localWriteAnnotations('Complete Reminder'),
    },
    async ({ title, list = '' }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          REMINDERS_COMPLETE_SCRIPT,
          [title, list],
          { appName: 'Reminders' }
        );
        const output = stdout.trim();
        if (output === 'LIST_NOT_FOUND') {
          return errText(`Reminder list "${list}" was not found in Apple Reminders.`);
        }
        if (output === 'NOT_FOUND') {
          return errText(
            list
              ? `No incomplete reminder titled "${title}" found in list "${list}".`
              : `No incomplete reminder titled "${title}" found.`
          );
        }
        if (output.startsWith('AMBIGUOUS:')) {
          const rest = output.slice('AMBIGUOUS:'.length);
          const sepIdx = rest.indexOf(':');
          const count = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
          const lists = splitDelimitedRecords(sepIdx >= 0 ? rest.slice(sepIdx + 1) : '');
          const uniqueLists = new Set(lists);
          const listsDisplay = lists.length > 0 ? lists.join(', ') : 'unknown';
          const hint =
            list || uniqueLists.size <= 1
              ? 'Multiple incomplete reminders in the same list share this exact title — complete or rename one in the Reminders app.'
              : 'Specify the "list" parameter to choose which one to complete.';
          return errText(
            `Refused to complete: found ${count} incomplete reminders titled "${title}" (lists: ${listsDisplay}). ${hint}`
          );
        }
        if (output.startsWith('UPDATE_FAILED:')) {
          const listName = output.slice('UPDATE_FAILED:'.length) || list || 'Reminders';
          return errText(
            `Reminders did not confirm completion of "${title}" in list "${listName}".`
          );
        }
        if (output.startsWith('COMPLETED:')) {
          const listName = output.slice('COMPLETED:'.length) || list || 'Reminders';
          return okText(`Marked reminder completed: "${title}" (List: ${listName})`);
        }
        return errText(`Unexpected response from Reminders when completing "${title}": "${output}"`);
      } catch (error) {
        return handleToolError(error, `Error completing reminder "${title}"`);
      }
    }
  );
}
