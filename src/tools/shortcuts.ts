import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import type { CommandRunner } from '../runner.js';
import {
  errText,
  externalActionAnnotations,
  handleToolError,
  okText,
  readOnlyAnnotations,
} from '../tool-helpers.js';

const SHORTCUTS_RUN_MIN_TIMEOUT_MS = 30_000;

export function isSafeCliValue(value: string): boolean {
  if (/[\0\r\n]/.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    return false;
  }
  return true;
}

export function looksLikeBinaryOutput(text: string): boolean {
  if (text.includes('\0')) {
    return true;
  }
  let replacementCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) {
      replacementCount++;
      if (replacementCount >= 3) {
        return true;
      }
    }
  }
  return false;
}

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function registerShortcutsTools(
  server: McpServer,
  runner: CommandRunner,
  config: ServerConfig
): void {
  server.registerTool(
    'shortcuts_list',
    {
      title: 'List Apple Shortcuts',
      description:
        'List available Apple Shortcuts on this Mac (or list shortcut folders). Read-only and requires no Full Disk Access.',
      inputSchema: z.object({
        folder: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional folder name to filter by (use "none" for unfiled shortcuts)'),
        folders_only: z
          .boolean()
          .optional()
          .describe('If true, list shortcut folders instead of individual shortcuts'),
      }),
      annotations: readOnlyAnnotations('List Apple Shortcuts'),
    },
    async ({ folder, folders_only = false }) => {
      if (folder !== undefined && folders_only) {
        return errText('Specify either "folder" or "folders_only: true", not both.');
      }
      if (folder !== undefined && !isSafeCliValue(folder)) {
        return errText(
          `Invalid folder name "${folder}". Folder names cannot start with "-" or contain line breaks.`
        );
      }

      const args = folders_only
        ? ['list', '--folders']
        : folder !== undefined
          ? ['list', '--folder-name', folder]
          : ['list'];

      try {
        const { stdout } = await runner.runShortcuts(args, { appName: 'Shortcuts' });
        const items = parseLines(stdout);
        if (items.length === 0) {
          if (folders_only) {
            return okText('No Shortcuts folders found');
          }
          return okText(
            folder !== undefined
              ? `No shortcuts found in folder "${folder}"`
              : 'No shortcuts found'
          );
        }

        const header = folders_only
          ? `Shortcut Folders (${items.length}):`
          : folder !== undefined
            ? `Shortcuts in "${folder}" (${items.length}):`
            : `Shortcuts (${items.length}):`;
        return okText(`${header}\n${items.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error listing Apple Shortcuts');
      }
    }
  );

  server.registerTool(
    'shortcuts_run',
    {
      title: 'Run Apple Shortcut',
      description:
        'Run a named Apple Shortcut on this Mac ONLY when MCP_MAC_ALLOW_RUN_SHORTCUTS=true. Accepts optional plain-text input.',
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .describe('Exact name or identifier of the Apple Shortcut to run'),
        input: z
          .string()
          .max(100_000)
          .optional()
          .describe('Optional plain-text input passed to the shortcut via stdin'),
      }),
      annotations: externalActionAnnotations('Run Apple Shortcut'),
    },
    async ({ name, input }) => {
      if (!config.allowRunShortcuts) {
        return errText(
          'Running Apple Shortcuts is disabled by safety lock. To enable it, set MCP_MAC_ALLOW_RUN_SHORTCUTS=true in your MCP server configuration and restart your AI client. You can still use shortcuts_list safely.'
        );
      }

      if (!isSafeCliValue(name)) {
        return errText(
          `Invalid shortcut name "${name}". Shortcut names cannot start with "-" or contain line breaks.`
        );
      }

      // Per `man shortcuts`, <shortcut-name-or-identifier> MUST precede variadic `--input-path <path> ...`
      const args = input !== undefined ? ['run', name, '--input-path', '-'] : ['run', name];
      const timeoutMs = Math.max(config.defaultTimeoutMs, SHORTCUTS_RUN_MIN_TIMEOUT_MS);

      try {
        const { stdout } = await runner.runShortcuts(args, {
          appName: 'Shortcuts',
          timeoutMs,
          input,
        });
        if (looksLikeBinaryOutput(stdout)) {
          return okText(`Shortcut "${name}" completed and returned non-text binary output (omitted).`);
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          return okText(`Shortcut "${name}" completed (no text output).`);
        }
        return okText(`Shortcut "${name}" output:\n${trimmed}`);
      } catch (error) {
        return handleToolError(error, `Error running shortcut "${name}"`);
      }
    }
  );
}
