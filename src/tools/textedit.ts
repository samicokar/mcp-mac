import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CommandRunner } from '../runner.js';
import {
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const TEXTEDIT_DOCUMENTS_SCRIPT = `
if application "TextEdit" is not running then
  return ""
end if
set docInfo to {}
tell application "TextEdit"
  repeat with aDoc in documents
    set rawName to name of aDoc
    if rawName is missing value then
      set docName to "(Untitled)"
    else
      set docName to (rawName as text)
    end if
    set docModified to false
    try
      set docModified to (modified of aDoc)
    end try
    set modifiedText to ""
    if docModified then set modifiedText to " (modified)"
    set end of docInfo to (docName & modifiedText)
  end repeat
end tell
set AppleScript's text item delimiters to (character id 30)
set outText to docInfo as text
set AppleScript's text item delimiters to ""
return outText
`;

const TEXTEDIT_CREATE_SCRIPT = `
on run argv
  set docContent to item 1 of argv
  set docName to ""
  tell application "TextEdit"
    set newDoc to make new document
    if docContent is not "" then
      set text of newDoc to docContent
    end if
    set rawName to name of newDoc
    if rawName is missing value then
      set docName to "Untitled"
    else
      set docName to (rawName as text)
    end if
  end tell
  return "Created document: " & docName
end run
`;

export async function createTextEditDocument(
  runner: CommandRunner,
  content: string
): Promise<string> {
  const { stdout } = await runner.runAppleScript(TEXTEDIT_CREATE_SCRIPT, [content], {
    appName: 'TextEdit',
  });
  return stdout.trim() || 'Created document: Untitled';
}

export function registerTextEditReadTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'textedit_get_documents',
    {
      title: 'List Open TextEdit Documents',
      description: 'Get list of currently open TextEdit documents (does not launch TextEdit if closed)',
      annotations: readOnlyAnnotations('List Open TextEdit Documents'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(TEXTEDIT_DOCUMENTS_SCRIPT, [], {
          appName: 'TextEdit',
        });
        const docs = splitDelimitedRecords(stdout);
        if (docs.length === 0) {
          return okText('No TextEdit documents are currently open');
        }
        return okText(`Open TextEdit Documents (${docs.length}):\n${docs.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting TextEdit documents');
      }
    }
  );
}

export function registerTextEditWriteTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'textedit_create_document',
    {
      title: 'Create TextEdit Document',
      description: 'Create a new TextEdit document with optional initial text content',
      inputSchema: z.object({
        content: z
          .string()
          .max(100_000)
          .optional()
          .describe('Optional initial text content for the document'),
      }),
      annotations: localWriteAnnotations('Create TextEdit Document'),
    },
    async ({ content = '' }) => {
      try {
        const message = await createTextEditDocument(runner, content);
        return okText(message);
      } catch (error) {
        return handleToolError(error, 'Error creating TextEdit document');
      }
    }
  );
}
