import { execFile as nodeExecFile } from 'node:child_process';

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024; // 10 MB
export const MIN_MAX_BUFFER_BYTES = 64 * 1024; // 64 KB

export const OSASCRIPT_BIN = '/usr/bin/osascript';
export const SHORTCUTS_BIN = '/usr/bin/shortcuts';

export interface RunOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  input?: string;
  appName?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  runAppleScript(
    script: string,
    args?: readonly string[],
    options?: RunOptions
  ): Promise<RunResult>;
  runShortcuts(
    args: readonly string[],
    options?: RunOptions
  ): Promise<RunResult>;
}

export type RunnerErrorCode =
  | 'LIVE_OS_DISABLED'
  | 'INVALID_ARGS'
  | 'PERMISSION_DENIED'
  | 'TIMEOUT'
  | 'BUFFER_OVERFLOW'
  | 'BINARY_NOT_FOUND'
  | 'EXECUTION_FAILED';

export class RunnerError extends Error {
  readonly code: RunnerErrorCode;
  readonly userMessage: string;

  constructor(code: RunnerErrorCode, userMessage: string, cause?: unknown) {
    super(userMessage, cause !== undefined ? { cause } : undefined);
    this.name = 'RunnerError';
    this.code = code;
    this.userMessage = userMessage;
  }
}

export interface ExecFileCallOptions {
  timeout: number;
  maxBuffer: number;
  encoding: 'utf8';
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: ExecFileCallOptions,
  input?: string
) => Promise<RunResult>;

export interface MacCommandRunnerOptions {
  execFileFn?: ExecFileLike;
  defaultTimeoutMs?: number;
  defaultMaxBufferBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export function normalizeTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(value)));
}

export function normalizeMaxBufferBytes(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(MIN_MAX_BUFFER_BYTES, Math.trunc(value));
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileCallOptions,
  input?: string
): Promise<RunResult> {
  // Defense-in-depth kill-switch: never spawn real macOS binaries during automated tests.
  if (process.env.MCP_MAC_DISABLE_LIVE_OS === '1') {
    return Promise.reject(
      new RunnerError(
        'LIVE_OS_DISABLED',
        'Live macOS execution is disabled (MCP_MAC_DISABLE_LIVE_OS=1). Tests must use injected fixtures.'
      )
    );
  }

  return new Promise((resolve, reject) => {
    const child = nodeExecFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        encoding: options.encoding,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = Object.assign(error, {
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          });
          reject(enriched);
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      }
    );

    if (child.stdin) {
      // Prevent uncaught EPIPE if the child exits early before reading stdin.
      child.stdin.on('error', () => {});
      if (input !== undefined) {
        child.stdin.end(input, 'utf8');
      } else {
        child.stdin.end();
      }
    }
  });
}

export function classifyRunnerError(
  error: unknown,
  binary: 'osascript' | 'shortcuts',
  timeoutMs: number,
  appName?: string
): RunnerError {
  if (error instanceof RunnerError) {
    return error;
  }

  const errObj = (error ?? {}) as {
    code?: string | number;
    killed?: boolean;
    signal?: string;
    message?: string;
    stderr?: string;
  };

  const stderr = typeof errObj.stderr === 'string' ? errObj.stderr.trim() : '';
  const rawMessage = typeof errObj.message === 'string' ? errObj.message : String(error);
  const combined = `${stderr}\n${rawMessage}`;
  const targetLabel = appName ?? (binary === 'shortcuts' ? 'Shortcuts' : 'macOS app');

  if (errObj.code === 'ENOENT') {
    return new RunnerError(
      'BINARY_NOT_FOUND',
      `Could not find macOS command "${binary}". mcp-mac requires macOS.`,
      error
    );
  }

  if (errObj.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new RunnerError(
      'BUFFER_OVERFLOW',
      `${targetLabel} returned too much data (exceeded output size limit). Try narrowing your query or lowering the limit.`,
      error
    );
  }

  if (
    combined.includes('-1743') ||
    combined.includes('-1744') ||
    combined.includes('-5000') ||
    /not authorized to send apple events/i.test(combined) ||
    /would require user consent/i.test(combined) ||
    /operation not permitted/i.test(combined)
  ) {
    if (binary === 'shortcuts') {
      return new RunnerError(
        'PERMISSION_DENIED',
        `macOS blocked running this Shortcut (permission denied). Open the Shortcuts app -> select the shortcut -> Info (i) -> Privacy to review its permissions, or click Allow on any macOS prompt, then try again.`,
        error
      );
    }
    return new RunnerError(
      'PERMISSION_DENIED',
      `macOS blocked access to ${targetLabel} (Automation permission denied). Open System Settings -> Privacy & Security -> Automation, allow your AI client or Terminal to control ${targetLabel}, and try again. Full Disk Access is not required.`,
      error
    );
  }

  if (
    errObj.code === 'ETIMEDOUT' ||
    (errObj.killed === true && (errObj.signal === 'SIGTERM' || errObj.signal === 'SIGKILL'))
  ) {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    if (binary === 'shortcuts') {
      return new RunnerError(
        'TIMEOUT',
        `Timed out waiting for Shortcuts after ${seconds}s. Check if the shortcut is waiting on an interactive prompt (like Ask for Input) or a per-shortcut Allow dialog.`,
        error
      );
    }
    return new RunnerError(
      'TIMEOUT',
      `Timed out waiting for ${targetLabel} after ${seconds}s. Check if macOS is showing a Privacy & Security permission popup waiting for you to click Allow.`,
      error
    );
  }

  const detail = stderr || rawMessage;
  return new RunnerError(
    'EXECUTION_FAILED',
    `${targetLabel} command failed: ${detail}`,
    error
  );
}

export class MacCommandRunner implements CommandRunner {
  private readonly execFileFn: ExecFileLike;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxBufferBytes: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: MacCommandRunnerOptions = {}) {
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.defaultTimeoutMs = normalizeTimeoutMs(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.defaultMaxBufferBytes = normalizeMaxBufferBytes(
      options.defaultMaxBufferBytes,
      DEFAULT_MAX_BUFFER_BYTES
    );
    this.env = options.env ?? process.env;
  }

  private assertLiveOsAllowed(): void {
    if (this.env.MCP_MAC_DISABLE_LIVE_OS === '1') {
      throw new RunnerError(
        'LIVE_OS_DISABLED',
        'Live macOS execution is disabled (MCP_MAC_DISABLE_LIVE_OS=1). Tests must use injected fixtures.'
      );
    }
  }

  async runAppleScript(
    script: string,
    args: readonly string[] = [],
    options: RunOptions = {}
  ): Promise<RunResult> {
    this.assertLiveOsAllowed();
    if (!script.trim()) {
      throw new RunnerError('INVALID_ARGS', 'AppleScript source cannot be empty.');
    }
    if (script.includes('\0') || args.some((arg) => arg.includes('\0'))) {
      throw new RunnerError('INVALID_ARGS', 'Arguments cannot contain NUL characters.');
    }

    const timeout = normalizeTimeoutMs(options.timeoutMs, this.defaultTimeoutMs);
    const maxBuffer = normalizeMaxBufferBytes(options.maxBufferBytes, this.defaultMaxBufferBytes);
    const argv = args.length > 0 ? ['-e', script, '--', ...args] : ['-e', script];

    try {
      return await this.execFileFn(
        OSASCRIPT_BIN,
        argv,
        { timeout, maxBuffer, encoding: 'utf8' },
        options.input
      );
    } catch (error) {
      throw classifyRunnerError(error, 'osascript', timeout, options.appName);
    }
  }

  async runShortcuts(
    args: readonly string[],
    options: RunOptions = {}
  ): Promise<RunResult> {
    this.assertLiveOsAllowed();
    if (args.length === 0 || !args[0]?.trim()) {
      throw new RunnerError('INVALID_ARGS', 'Shortcuts command requires at least one argument.');
    }
    if (args.some((arg) => arg.includes('\0'))) {
      throw new RunnerError('INVALID_ARGS', 'Arguments cannot contain NUL characters.');
    }

    const timeout = normalizeTimeoutMs(options.timeoutMs, this.defaultTimeoutMs);
    const maxBuffer = normalizeMaxBufferBytes(options.maxBufferBytes, this.defaultMaxBufferBytes);

    try {
      return await this.execFileFn(
        SHORTCUTS_BIN,
        [...args],
        { timeout, maxBuffer, encoding: 'utf8' },
        options.input
      );
    } catch (error) {
      throw classifyRunnerError(error, 'shortcuts', timeout, options.appName ?? 'Shortcuts');
    }
  }
}
