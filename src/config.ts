import { DEFAULT_TIMEOUT_MS } from './runner.js';

export interface ServerConfig {
  allowSendMail: boolean;
  allowRunShortcuts: boolean;
  defaultTimeoutMs: number;
}

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawTimeout = env.MCP_MAC_TIMEOUT_MS;
  let defaultTimeoutMs = DEFAULT_TIMEOUT_MS;

  if (rawTimeout !== undefined && rawTimeout.trim() !== '') {
    const parsed = Number.parseInt(rawTimeout, 10);
    if (Number.isFinite(parsed)) {
      defaultTimeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, parsed));
    }
  }

  return {
    allowSendMail: env.MCP_MAC_ALLOW_SEND_MAIL === 'true',
    allowRunShortcuts: env.MCP_MAC_ALLOW_RUN_SHORTCUTS === 'true',
    defaultTimeoutMs,
  };
}
