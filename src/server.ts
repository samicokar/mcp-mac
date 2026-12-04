import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/server';
import { loadConfig, type ServerConfig } from './config.js';
import type { CommandRunner } from './runner.js';
import { registerCalendarReadTools, registerCalendarWriteTools } from './tools/calendar.js';
import { registerContactsReadTools } from './tools/contacts.js';
import { registerFinderReadTools } from './tools/finder.js';
import { registerMailReadTools, registerMailWriteTools } from './tools/mail.js';
import { registerNotesReadTools, registerNotesWriteTools } from './tools/notes.js';
import { registerRemindersReadTools, registerRemindersWriteTools } from './tools/reminders.js';
import { registerShortcutsTools } from './tools/shortcuts.js';
import { registerTextEditReadTools, registerTextEditWriteTools } from './tools/textedit.js';
import { registerWorkflowTools } from './tools/workflow.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { name: string; version: string };

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;

export interface ServerDependencies {
  runner: CommandRunner;
  config: ServerConfig;
}

export function createServer(
  runner: CommandRunner,
  config: ServerConfig = loadConfig()
): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Slice 2 + v0.0.3 Read-Only Apple App tools
  registerFinderReadTools(server, runner);
  registerMailReadTools(server, runner, config);
  registerContactsReadTools(server, runner);
  registerRemindersReadTools(server, runner);
  registerNotesReadTools(server, runner, config);
  registerTextEditReadTools(server, runner);
  registerCalendarReadTools(server, runner, config);

  // Slice 3 + v2.2: 8 Local Write / Action Apple App tools
  registerNotesWriteTools(server, runner);
  registerRemindersWriteTools(server, runner);
  registerCalendarWriteTools(server, runner, config);
  registerTextEditWriteTools(server, runner);
  registerMailWriteTools(server, runner, config);
  registerWorkflowTools(server, runner);

  // Slice 4: 2 Apple Shortcuts tools
  registerShortcutsTools(server, runner, config);

  return server;
}
