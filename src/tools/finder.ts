import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CommandRunner } from '../runner.js';
import {
  errText,
  handleToolError,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const NON_FILESYSTEM_SENTINEL = '__MCP_MAC_NON_FILESYSTEM_WINDOW__';

const FINDER_SELECTION_SCRIPT = `
set aliasList to {}
set fallbackNames to {}
tell application "Finder"
  set selItems to selection
  repeat with anItem in selItems
    set itemRef to contents of anItem
    try
      set itemAlias to itemRef as alias
      set end of aliasList to itemAlias
    on error
      try
        set itemName to name of itemRef
        if itemName is not missing value then
          set end of fallbackNames to (itemName as text)
        end if
      end try
    end try
  end repeat
end tell
set outList to {}
repeat with anAlias in aliasList
  try
    set end of outList to (POSIX path of (contents of anAlias))
  end try
end repeat
repeat with aName in fallbackNames
  set end of outList to (contents of aName)
end repeat
set AppleScript's text item delimiters to (character id 30)
set outText to outList as text
set AppleScript's text item delimiters to ""
return outText
`;

const FINDER_CURRENT_FOLDER_SCRIPT = `
set targetAlias to missing value
set hasWindow to false
tell application "Finder"
  if (count of Finder windows) > 0 then
    set hasWindow to true
    try
      set targetAlias to (target of front Finder window as alias)
    on error
      set targetAlias to missing value
    end try
  end if
end tell
if not hasWindow then
  return ""
end if
if targetAlias is missing value then
  return "${NON_FILESYSTEM_SENTINEL}"
end if
return POSIX path of targetAlias
`;

const FINDER_REVEAL_SCRIPT = `
on run argv
  set targetPosixPath to item 1 of argv
  set targetAlias to missing value
  try
    set targetAlias to (POSIX file targetPosixPath) as alias
  on error errMsg number errNum
    -- Only treat genuine missing-file codes (-43 fnfErr, -1728 errAENoSuchObject, -35 nsvErr) as NOT_FOUND;
    -- propagate TCC / permission errors (-5000, -54, Operation not permitted) to runner error classifier
    if errNum is -43 or errNum is -1728 or errNum is -35 then
      return "NOT_FOUND"
    end if
    error errMsg number errNum
  end try

  tell application "Finder"
    reveal targetAlias
    activate
  end tell
  return "REVEALED:" & (POSIX path of targetAlias)
end run
`;

export function validateAbsolutePosixPath(rawPath: string): string | null {
  if (/[\0\r\n]/.test(rawPath)) {
    return 'Path cannot contain NUL characters or line breaks.';
  }
  if (!rawPath.startsWith('/')) {
    return 'Path must be an absolute POSIX path starting with "/".';
  }
  if (rawPath === '/') {
    return 'Specify a file or folder path rather than root "/".';
  }
  const segments = rawPath.split('/');
  if (segments.includes('..')) {
    return 'Path cannot contain parent-directory traversal ("..").';
  }
  return null;
}

export function normalizeFinderPath(rawEntry: string): string {
  const cleaned = rawEntry.trim();
  if (!cleaned) return '';

  // POSIX paths returned by `POSIX path of alias` start with `/`
  if (cleaned.startsWith('/')) {
    const isDirectory = cleaned.length > 1 && cleaned.endsWith('/');
    const parts = cleaned.split('/').filter((part) => part.length > 0);
    if (parts.length === 0) return '/';

    let name = parts[parts.length - 1];
    if (name.endsWith('.localized')) {
      name = name.slice(0, -'.localized'.length);
    }
    return isDirectory ? `${name}/` : name;
  }

  // Fallback for non-filesystem virtual items (e.g. AirDrop, Network)
  return cleaned;
}

export function registerFinderReadTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'finder_get_selection',
    {
      title: 'Get Finder Selection',
      description: 'Get currently selected files and folders in Finder',
      annotations: readOnlyAnnotations('Get Finder Selection'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(FINDER_SELECTION_SCRIPT, [], {
          appName: 'Finder',
        });
        const items = splitDelimitedRecords(stdout)
          .map(normalizeFinderPath)
          .filter((name) => name.length > 0);

        if (items.length === 0) {
          return okText('No files selected in Finder');
        }
        return okText(`Selected items (${items.length}):\n${items.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting Finder selection');
      }
    }
  );

  server.registerTool(
    'finder_get_current_folder',
    {
      title: 'Get Current Finder Folder',
      description: 'Get the POSIX path of the currently viewed folder in the frontmost Finder window',
      annotations: readOnlyAnnotations('Get Current Finder Folder'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(FINDER_CURRENT_FOLDER_SCRIPT, [], {
          appName: 'Finder',
        });
        const folderPath = stdout.trim();
        if (!folderPath) {
          return okText('No Finder window is currently open');
        }
        if (folderPath === NON_FILESYSTEM_SENTINEL) {
          return okText(
            'Front Finder window is not a filesystem folder (for example: Recents, Search, AirDrop, or Network)'
          );
        }
        return okText(`Current folder: ${folderPath}`);
      } catch (error) {
        return handleToolError(error, 'Error getting current Finder folder');
      }
    }
  );

  server.registerTool(
    'finder_reveal_file',
    {
      title: 'Reveal File in Finder',
      description:
        'Highlight and reveal an existing file or folder in Finder without modifying or opening it (activates Finder, updates Finder selection, and follows symlinks)',
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .max(2000)
          .describe('Absolute POSIX path of an existing file or folder to reveal (e.g. "/Users/example/Documents/file.txt")'),
      }),
      annotations: {
        title: 'Reveal File in Finder',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: targetPath }) => {
      const validationError = validateAbsolutePosixPath(targetPath);
      if (validationError) {
        return errText(`Invalid path "${targetPath}": ${validationError}`);
      }

      try {
        const { stdout } = await runner.runAppleScript(FINDER_REVEAL_SCRIPT, [targetPath], {
          appName: 'Finder',
        });
        const output = stdout.replace(/\r?\n$/, '');
        if (output === 'NOT_FOUND') {
          return errText(`File or folder not found at "${targetPath}".`);
        }
        if (output.startsWith('REVEALED:')) {
          const resolved = output.slice('REVEALED:'.length) || targetPath;
          return okText(`Revealed in Finder: ${resolved}`);
        }
        return errText(`Unexpected response from Finder when revealing "${targetPath}": "${output}"`);
      } catch (error) {
        return handleToolError(error, `Error revealing "${targetPath}" in Finder`);
      }
    }
  );
}
