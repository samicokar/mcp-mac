import type { McpServer } from '@modelcontextprotocol/server';
import type { CommandRunner } from '../runner.js';
import {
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
}
