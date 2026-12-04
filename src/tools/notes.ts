import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import type { CommandRunner } from '../runner.js';
import {
  errText,
  FIELD_SEPARATOR,
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const NOTES_SEARCH_MIN_TIMEOUT_MS = 30_000;
const DEFAULT_NOTE_MAX_CHARS = 10_000;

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

const NOTES_GET_NOTE_SCRIPT = `
on run argv
  set targetTitle to item 1 of argv
  set targetFolderName to item 2 of argv
  set maxChars to (item 3 of argv) as integer
  set matchCount to 0
  set matchedFolders to {}
  set noteName to ""
  set noteFolder to ""
  set noteModDate to ""
  set noteBody to ""
  set wasTruncated to false
  set isLocked to false
  set readFailed to false

  tell application "Notes"
    -- Single Apple Event filter by name avoids O(N) IPC storm across large libraries
    if targetFolderName is not "" then
      try
        set searchFolder to folder targetFolderName of default account
      on error
        set searchFolder to folder targetFolderName
      end try
      set candidateNotes to (every note of searchFolder whose name is targetTitle)
    else
      set candidateNotes to (every note whose name is targetTitle)
    end if

    set totalCandidates to count of candidateNotes
    repeat with i from 1 to totalCandidates
      set aNote to item i of candidateNotes
      set curFolder to ""
      set folderKnown to false
      try
        set rawFolder to name of container of aNote
        if rawFolder is not missing value then
          set curFolder to (rawFolder as text)
          set folderKnown to true
        end if
      end try

      -- Fail closed: skip Recently Deleted or notes whose folder cannot be verified
      if folderKnown and curFolder is not "Recently Deleted" then
        set curName to ""
        try
          set rawName to name of aNote
          if rawName is not missing value then set curName to (rawName as text)
        end try

        set exactMatch to false
        considering case
          if curName is targetTitle then set exactMatch to true
        end considering

        if exactMatch then
          set matchCount to matchCount + 1
          set end of matchedFolders to curFolder
          if matchCount is 1 then
            set noteName to curName
            set noteFolder to curFolder
            try
              set modDate to modification date of aNote
              if modDate is not missing value then set noteModDate to (modDate as string)
            end try
            try
              set isLocked to (password protected of aNote)
            on error
              set readFailed to true
            end try
            if (not readFailed) and (not isLocked) then
              try
                set rawBody to plaintext of aNote
                if rawBody is missing value then
                  set noteBody to ""
                else
                  set fullBody to (rawBody as text)
                  if (count of fullBody) > maxChars then
                    set noteBody to text 1 thru maxChars of fullBody
                    set wasTruncated to true
                  else
                    set noteBody to fullBody
                  end if
                end if
              on error
                set readFailed to true
              end try
            end if
          end if
        end if
      end if
    end repeat
  end tell

  if matchCount is 0 then
    return "NOT_FOUND"
  end if
  if matchCount > 1 then
    set AppleScript's text item delimiters to ", "
    set folderSummary to matchedFolders as text
    set AppleScript's text item delimiters to ""
    return "MULTIPLE_MATCHES:" & matchCount & ":" & folderSummary
  end if
  if isLocked then
    return "LOCKED:" & noteFolder
  end if
  if readFailed then
    return "READ_ERROR:" & noteFolder
  end if

  set truncFlag to "0"
  if wasTruncated then set truncFlag to "1"
  set fieldSep to (character id 31)
  return "OK" & fieldSep & noteName & fieldSep & noteFolder & fieldSep & noteModDate & fieldSep & truncFlag & fieldSep & noteBody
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

  server.registerTool(
    'notes_get_note',
    {
      title: 'Read Note Content',
      description:
        'Read the plain-text content of a specific Apple Note by exact title (skips Recently Deleted and locked notes)',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(300).describe('Exact title of the note to read'),
        folder: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional folder name to narrow the lookup'),
        max_chars: z
          .number()
          .int()
          .min(100)
          .max(50_000)
          .optional()
          .describe('Maximum body characters to return (default: 10000, max: 50000)'),
      }),
      annotations: readOnlyAnnotations('Read Note Content'),
    },
    async ({ title, folder = '', max_chars = DEFAULT_NOTE_MAX_CHARS }) => {
      if (folder.toLowerCase() === 'recently deleted') {
        return errText('Refused to read from "Recently Deleted". Move the note out of Recently Deleted first.');
      }

      try {
        const { stdout } = await runner.runAppleScript(
          NOTES_GET_NOTE_SCRIPT,
          [title, folder, String(max_chars)],
          {
            appName: 'Notes',
            timeoutMs: Math.max(config.defaultTimeoutMs, NOTES_SEARCH_MIN_TIMEOUT_MS),
          }
        );

        const stripped = stdout.replace(/\r?\n$/, '');
        const trimmed = stripped.trim();
        if (trimmed === 'NOT_FOUND') {
          return okText(
            folder
              ? `No note titled "${title}" found in folder "${folder}"`
              : `No note titled "${title}" found`
          );
        }
        if (trimmed.startsWith('MULTIPLE_MATCHES:')) {
          const rest = trimmed.slice('MULTIPLE_MATCHES:'.length);
          const sepIdx = rest.indexOf(':');
          const count = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
          const folderList = (sepIdx >= 0 ? rest.slice(sepIdx + 1) : '')
            .split(', ')
            .map((f) => f.trim())
            .filter((f) => f.length > 0);
          const uniqueFolders = new Set(folderList);
          const foldersDisplay = folderList.length > 0 ? folderList.join(', ') : 'unknown';
          const hint =
            folder || uniqueFolders.size <= 1
              ? 'Multiple notes in the same folder share this exact title — rename one in Apple Notes to disambiguate.'
              : 'Specify the "folder" parameter to choose one.';
          return errText(`Found ${count} notes titled "${title}" (folders: ${foldersDisplay}). ${hint}`);
        }
        if (trimmed.startsWith('LOCKED:')) {
          const lockedFolder = trimmed.slice('LOCKED:'.length) || folder || 'Notes';
          return errText(
            `Note "${title}" in folder "${lockedFolder}" is password-protected (locked) in Apple Notes and cannot be read.`
          );
        }
        if (trimmed.startsWith('READ_ERROR:')) {
          const errFolder = trimmed.slice('READ_ERROR:'.length) || folder || 'Notes';
          return errText(
            `Apple Notes could not read the body of "${title}" in folder "${errFolder}" (it may be locked or not yet downloaded from iCloud).`
          );
        }
        if (!stripped.startsWith(`OK${FIELD_SEPARATOR}`)) {
          return errText(`Unexpected response from Notes when reading "${title}".`);
        }

        const payload = stripped.slice(`OK${FIELD_SEPARATOR}`.length);
        const parts = payload.split(FIELD_SEPARATOR);
        const noteName = parts[0] ?? title;
        const noteFolder = parts[1] || 'Notes';
        const noteModDate = parts[2] || 'unknown';
        const scriptTruncated = parts[3] === '1';
        const rawBody = parts.slice(4).join(FIELD_SEPARATOR);
        const needsNodeTruncate = rawBody.length > max_chars;
        const bodyContent = needsNodeTruncate ? rawBody.slice(0, max_chars) : rawBody;
        const body =
          scriptTruncated || needsNodeTruncate
            ? `${bodyContent}\n...[truncated at ${max_chars} chars]`
            : bodyContent;

        return okText(
          `Title: ${noteName}\nFolder: ${noteFolder}\nModified: ${noteModDate}\n---\n${body.length > 0 ? body : '(empty note)'}`
        );
      } catch (error) {
        return handleToolError(error, `Error reading note "${title}"`);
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
