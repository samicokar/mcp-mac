import { DEFAULT_TIMEOUT_MS, normalizeTimeoutMs } from './runner.js';

export interface ServerConfig {
  allowSendMail: boolean;
  allowRunShortcuts: boolean;
  defaultTimeoutMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawTimeout = env.MCP_MAC_TIMEOUT_MS;
  let defaultTimeoutMs = DEFAULT_TIMEOUT_MS;

  if (rawTimeout !== undefined && rawTimeout.trim() !== '') {
    const parsed = Number.parseInt(rawTimeout, 10);
    defaultTimeoutMs = normalizeTimeoutMs(parsed, DEFAULT_TIMEOUT_MS);
  }

  return {
    allowSendMail: env.MCP_MAC_ALLOW_SEND_MAIL === 'true',
    allowRunShortcuts: env.MCP_MAC_ALLOW_RUN_SHORTCUTS === 'true',
    defaultTimeoutMs,
  };
}
