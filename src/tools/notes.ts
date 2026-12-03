import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import type { CommandRunner } from '../runner.js';
import {
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const NOTES_SEARCH_MIN_TIMEOUT_MS = 30_000;

const NOTES_FOLDERS_SCRIPT = `
set folderInfo to {}
tell application "Notes"
  repeat with aFolder in folders
    set rawName to name of aFolder
    if rawName is missing value then
      set folderName to "(Untitled Folder)"
    else
      set folderName to (rawName as text)
    end if
    set noteCount to count of notes in aFolder
    set end of folderInfo to (folderName & ": " & noteCount & " notes")
  end repeat
end tell
set AppleScript's text item delimiters to (character id 30)
set outText to folderInfo as text
set AppleScript's text item delimiters to ""
return outText
`;

const NOTES_RECENT_SCRIPT = `
on run argv
  set numLimit to (item 1 of argv) as integer
  set recentNotes to {}
  set noteCount to 0
  tell application "Notes"
    repeat with aNote in notes
      if noteCount >= numLimit then exit repeat
      set folderName to ""
      try
        set rawFolderName to name of container of aNote
        if rawFolderName is not missing value then set folderName to (rawFolderName as text)
      end try
      if folderName is not "Recently Deleted" then
        set rawNoteName to name of aNote
        if rawNoteName is missing value then
          set noteName to "(Untitled Note)"
        else
          set noteName to (rawNoteName as text)
        end if
        set modDateText to ""
        try
          set modDate to modification date of aNote
          if modDate is not missing value then set modDateText to (modDate as string)
        end try
        set end of recentNotes to (noteName & " (Modified: " & modDateText & ")")
        set noteCount to noteCount + 1
      end if
    end repeat
  end tell
  set AppleScript's text item delimiters to (character id 30)
  set outText to recentNotes as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const NOTES_SEARCH_SCRIPT = `
on run argv
  set queryString to item 1 of argv
  set numLimit to (item 2 of argv) as integer
  set matchingNotes to {}
  set matchCount to 0
  tell application "Notes"
    repeat with aFolder in folders
      if matchCount >= numLimit then exit repeat
      set folderName to ""
      try
        set rawFolderName to name of aFolder
        if rawFolderName is not missing value then set folderName to (rawFolderName as text)
      end try
      if folderName is not "Recently Deleted" then
        repeat with aNote in notes of aFolder
          if matchCount >= numLimit then exit repeat
          set noteName to ""
          try
            set rawName to name of aNote
            if rawName is not missing value then set noteName to (rawName as text)
          end try
          set isMatch to (noteName contains queryString)
          if not isMatch then
            set isLocked to false
            try
              set isLocked to (password protected of aNote)
            end try
            if not isLocked then
              try
                set rawBody to plaintext of aNote
                if rawBody is not missing value then
                  if ((rawBody as text) contains queryString) then
                    set isMatch to true
                  end if
                end if
              end try
            end if
          end if
          if isMatch then
            set modDateText to ""
            try
              set modDate to modification date of aNote
              if modDate is not missing value then set modDateText to (modDate as string)
            end try
            set displayName to noteName
            if displayName is "" then set displayName to "(Untitled Note)"
            set end of matchingNotes to (displayName & " (Modified: " & modDateText & ")")
            set matchCount to matchCount + 1
          end if
        end repeat
      end if
    end repeat
  end tell
  set AppleScript's text item delimiters to (character id 30)
  set outText to matchingNotes as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const NOTES_CREATE_SCRIPT = `
on run argv
  set noteTitle to item 1 of argv
  set noteBodyHtml to item 2 of argv
  set targetFolderName to item 3 of argv
  set createdName to ""
  set resolvedFolderName to ""
  tell application "Notes"
    if targetFolderName is "" then
      set targetFolder to default folder of default account
    else
      try
        set targetFolder to folder targetFolderName of default account
      on error
        set targetFolder to folder targetFolderName
      end try
    end if
    -- Notes derives name from the first line (<h1>) of body; passing both name and body can error or duplicate titles
    set newNote to make new note at targetFolder with properties {body:noteBodyHtml}
    set rawName to name of newNote
    if rawName is missing value then
      set createdName to noteTitle
    else
      set createdName to (rawName as text)
    end if
    set resolvedFolderName to (name of targetFolder as text)
  end tell
  return "Note created: " & createdName & " in folder: " & resolvedFolderName
end run
`;

export function buildNoteHtml(title: string, content: string): string {
  const escapeHtml = (value: string) =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');

  const titleHtml = escapeHtml(title);
  const bodyHtml = escapeHtml(content).replace(/\r?\n/g, '<br>');
  return `<div><h1>${titleHtml}</h1></div><div>${bodyHtml}</div>`;
}

export function registerNotesReadTools(
  server: McpServer,
  runner: CommandRunner,
  config: ServerConfig
): void {
  server.registerTool(
    'notes_get_folders',
    {
      title: 'Get Note Folders',
      description: 'Get all Notes folders with note counts',
      annotations: readOnlyAnnotations('Get Note Folders'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(NOTES_FOLDERS_SCRIPT, [], {
          appName: 'Notes',
        });
        const folders = splitDelimitedRecords(stdout);
        if (folders.length === 0) {
          return okText('No note folders found');
        }
        return okText(`Note Folders (${folders.length}):\n${folders.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting note folders');
      }
    }
  );

  server.registerTool(
    'notes_get_recent_notes',
    {
      title: 'Get Recent Notes',
      description: 'Get recently modified notes (excluding Recently Deleted)',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum number of notes to return (default: 10, max: 100)'),
      }),
      annotations: readOnlyAnnotations('Get Recent Notes'),
    },
    async ({ limit = 10 }) => {
      try {
        const { stdout } = await runner.runAppleScript(NOTES_RECENT_SCRIPT, [String(limit)], {
          appName: 'Notes',
        });
        const notes = splitDelimitedRecords(stdout);
        if (notes.length === 0) {
          return okText('No notes found');
        }
        return okText(`Recent Notes (limit: ${limit}):\n${notes.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting recent notes');
      }
    }
  );

  server.registerTool(
    'notes_search_notes',
    {
      title: 'Search Notes',
      description: 'Search notes by title or body content (skips Recently Deleted and locked note bodies)',
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('Search query for note title or body content'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum number of matching notes to return (default: 10, max: 100)'),
      }),
      annotations: readOnlyAnnotations('Search Notes'),
    },
    async ({ query, limit = 10 }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          NOTES_SEARCH_SCRIPT,
          [query, String(limit)],
          {
            appName: 'Notes',
            timeoutMs: Math.max(config.defaultTimeoutMs, NOTES_SEARCH_MIN_TIMEOUT_MS),
          }
        );
        const notes = splitDelimitedRecords(stdout);
        if (notes.length === 0) {
          return okText(`No notes found matching "${query}"`);
        }
        return okText(`Notes matching "${query}" (${notes.length}):\n${notes.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error searching notes');
      }
    }
  );
}

export function registerNotesWriteTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'notes_create_note',
    {
      title: 'Create Note',
      description: 'Create a new note in Apple Notes with a title, plain-text content, and optional folder',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(300).describe('Note title'),
        content: z.string().min(1).max(50_000).describe('Note body content (plain text)'),
        folder: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Target folder name (optional; uses your default Notes folder when omitted)'),
      }),
      annotations: localWriteAnnotations('Create Note'),
    },
    async ({ title, content, folder = '' }) => {
      try {
        const htmlBody = buildNoteHtml(title, content);
        const { stdout } = await runner.runAppleScript(
          NOTES_CREATE_SCRIPT,
          [title, htmlBody, folder],
          { appName: 'Notes' }
        );
        return okText(stdout.trim() || `Note created: ${title}`);
      } catch (error) {
        return handleToolError(error, 'Error creating note');
      }
    }
  );
}
