#!/usr/bin/env node

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { MacCommandRunner } from './runner.js';
import { createServer } from './server.js';

const config = loadConfig();
const runner = new MacCommandRunner({
  defaultTimeoutMs: config.defaultTimeoutMs,
});

const handle = serveStdio(() => createServer(runner, config), {
  onerror: (error) => {
    console.error('[mcp-mac] server error:', error);
  },
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  void handle.close().finally(() => {
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
