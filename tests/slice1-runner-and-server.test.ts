import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import {
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_TIMEOUT_MS,
  MacCommandRunner,
  OSASCRIPT_BIN,
  RunnerError,
  SHORTCUTS_BIN,
  type CommandRunner,
  type ExecFileCallOptions,
} from '../src/runner.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from '../src/server.js';
import {
  errText,
  externalActionAnnotations,
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  RECORD_SEPARATOR,
  splitDelimitedRecords,
} from '../src/tool-helpers.js';

test('MacCommandRunner blocks live OS execution when MCP_MAC_DISABLE_LIVE_OS=1', async () => {
  let invoked = false;
  const runner = new MacCommandRunner({
    env: { MCP_MAC_DISABLE_LIVE_OS: '1' },
    execFileFn: async () => {
      invoked = true;
      return { stdout: '', stderr: '' };
    },
  });

  await assert.rejects(
    () => runner.runAppleScript('return "hi"'),
    (err: unknown) => err instanceof RunnerError && err.code === 'LIVE_OS_DISABLED'
  );
  await assert.rejects(
    () => runner.runShortcuts(['list']),
    (err: unknown) => err instanceof RunnerError && err.code === 'LIVE_OS_DISABLED'
  );
  assert.equal(invoked, false);
});

test('MacCommandRunner defense-in-depth blocks defaultExecFile even if env option is empty during make test', async () => {
  // process.env.MCP_MAC_DISABLE_LIVE_OS is '1' during `make test`, so defaultExecFile must refuse to spawn anything.
  const runner = new MacCommandRunner({ env: {} });
  await assert.rejects(
    () => runner.runAppleScript('return "hi"'),
    (err: unknown) => err instanceof RunnerError && err.code === 'LIVE_OS_DISABLED'
  );
});

test('MacCommandRunner passes shell-injection payloads verbatim to /usr/bin/osascript argv without a shell', async () => {
  const calls: Array<{
    file: string;
    args: readonly string[];
    options: ExecFileCallOptions;
    input?: string;
  }> = [];

  const runner = new MacCommandRunner({
    env: {},
    execFileFn: async (file, args, options, input) => {
      calls.push({ file, args, options, input });
      return { stdout: 'ok\n', stderr: '' };
    },
  });

  const nastyPayloads = [
    '$(whoami)',
    '`rm -rf /`',
    '"quoted" and \'single\'',
    'line1\nline2; echo pwned',
    '--flag-like',
  ];

  const result = await runner.runAppleScript(
    'on run argv\nreturn item 1 of argv\nend run',
    nastyPayloads,
    { appName: 'Notes', timeoutMs: 5_000 }
  );

  assert.equal(result.stdout, 'ok\n');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, OSASCRIPT_BIN);
  assert.deepEqual(calls[0].args, [
    '-e',
    'on run argv\nreturn item 1 of argv\nend run',
    '--',
    ...nastyPayloads,
  ]);
  assert.equal(calls[0].options.timeout, 5_000);
  assert.equal(calls[0].options.maxBuffer, DEFAULT_MAX_BUFFER_BYTES);
});

test('MacCommandRunner passes shortcuts args verbatim to /usr/bin/shortcuts with stdin input', async () => {
  const calls: Array<{ file: string; args: readonly string[]; input?: string }> = [];
  const runner = new MacCommandRunner({
    env: {},
    execFileFn: async (file, args, _options, input) => {
      calls.push({ file, args, input });
      return { stdout: 'Done\n', stderr: '' };
    },
  });

  const res = await runner.runShortcuts(['run', 'Daily Summary; $(id)', '--input-path', '-'], {
    input: 'hello "world"',
  });

  assert.equal(res.stdout, 'Done\n');
  assert.equal(calls[0].file, SHORTCUTS_BIN);
  assert.deepEqual(calls[0].args, ['run', 'Daily Summary; $(id)', '--input-path', '-']);
  assert.equal(calls[0].input, 'hello "world"');
});

test('MacCommandRunner rejects empty scripts, empty shortcuts args, and clamps invalid timeouts', async () => {
  const seenTimeouts: number[] = [];
  const runner = new MacCommandRunner({
    env: {},
    execFileFn: async (_file, _args, options) => {
      seenTimeouts.push(options.timeout);
      return { stdout: '', stderr: '' };
    },
  });

  await assert.rejects(
    () => runner.runAppleScript('   '),
    (err: unknown) => err instanceof RunnerError && err.code === 'INVALID_ARGS'
  );
  await assert.rejects(
    () => runner.runAppleScript('return item 1 of argv', ['bad\0arg']),
    (err: unknown) => err instanceof RunnerError && err.code === 'INVALID_ARGS'
  );
  await assert.rejects(
    () => runner.runShortcuts([]),
    (err: unknown) => err instanceof RunnerError && err.code === 'INVALID_ARGS'
  );
  await assert.rejects(
    () => runner.runShortcuts(['run', 'bad\0name']),
    (err: unknown) => err instanceof RunnerError && err.code === 'INVALID_ARGS'
  );

  await runner.runAppleScript('return 1', [], { timeoutMs: 0 });
  await runner.runAppleScript('return 1', [], { timeoutMs: -500 });
  await runner.runAppleScript('return 1', [], { timeoutMs: Number.NaN });
  assert.deepEqual(seenTimeouts, [DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS]);
});

test('MacCommandRunner translates macOS -1743, timeout, maxBuffer, ENOENT, and generic errors cleanly', async () => {
  const makeRunner = (errToThrow: unknown) =>
    new MacCommandRunner({
      env: {},
      execFileFn: async () => {
        throw errToThrow;
      },
    });

  // -1743 Automation denied
  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Command failed'), {
          stderr: 'execution error: Not authorized to send Apple events to Mail. (-1743)',
        })
      ).runAppleScript('tell application "Mail" to get name', [], { appName: 'Mail' }),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'PERMISSION_DENIED');
      assert.match(err.userMessage, /Privacy & Security -> Automation/);
      assert.match(err.userMessage, /Mail/);
      assert.match(err.userMessage, /Full Disk Access is not required/);
      return true;
    }
  );

  // -1744 Automation consent required
  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Command failed'), {
          stderr: 'execution error: User consent required (-1744)',
        })
      ).runAppleScript('tell application "Calendar" to get name', [], { appName: 'Calendar' }),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'PERMISSION_DENIED');
      assert.match(err.userMessage, /Privacy & Security -> Automation/);
      assert.match(err.userMessage, /Calendar/);
      return true;
    }
  );

  // Timeout
  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Timed out'), { killed: true, signal: 'SIGTERM' })
      ).runAppleScript('tell application "Contacts" to get name', [], {
        appName: 'Contacts',
        timeoutMs: 8_000,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'TIMEOUT');
      assert.match(err.userMessage, /8s/);
      assert.match(err.userMessage, /Contacts/);
      assert.match(err.userMessage, /permission popup/i);
      return true;
    }
  );

  // maxBuffer overflow
  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('stdout maxBuffer length exceeded'), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        })
      ).runAppleScript('return "big"', [], { appName: 'Notes' }),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'BUFFER_OVERFLOW');
      assert.match(err.userMessage, /too much data/i);
      return true;
    }
  );

  // ENOENT binary missing
  await assert.rejects(
    () =>
      makeRunner(Object.assign(new Error('spawn osascript ENOENT'), { code: 'ENOENT' })).runAppleScript(
        'return 1'
      ),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'BINARY_NOT_FOUND');
      assert.match(err.userMessage, /requires macOS/);
      return true;
    }
  );

  // Generic stderr failure
  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Command failed'), { stderr: 'Can’t get calendar "Work".' })
      ).runAppleScript('return 1', [], { appName: 'Calendar' }),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'EXECUTION_FAILED');
      assert.match(err.userMessage, /Calendar command failed: Can’t get calendar "Work"\./);
      return true;
    }
  );
});

test('loadConfig keeps high-risk actions disabled by default and clamps timeouts', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.allowSendMail, false);
  assert.equal(defaults.allowRunShortcuts, false);
  assert.equal(defaults.defaultTimeoutMs, 15_000);

  const nonTrue = loadConfig({
    MCP_MAC_ALLOW_SEND_MAIL: '1',
    MCP_MAC_ALLOW_RUN_SHORTCUTS: 'yes',
    MCP_MAC_TIMEOUT_MS: '50',
  });
  assert.equal(nonTrue.allowSendMail, false);
  assert.equal(nonTrue.allowRunShortcuts, false);
  assert.equal(nonTrue.defaultTimeoutMs, 1_000);

  const zeroTimeout = loadConfig({ MCP_MAC_TIMEOUT_MS: '0' });
  assert.equal(zeroTimeout.defaultTimeoutMs, 15_000);

  const enabled = loadConfig({
    MCP_MAC_ALLOW_SEND_MAIL: 'true',
    MCP_MAC_ALLOW_RUN_SHORTCUTS: 'true',
    MCP_MAC_TIMEOUT_MS: '999999',
  });
  assert.equal(enabled.allowSendMail, true);
  assert.equal(enabled.allowRunShortcuts, true);
  assert.equal(enabled.defaultTimeoutMs, 120_000);
});

test('tool helpers produce proper MCP annotations, isError flags, and record splitting', () => {
  assert.deepEqual(readOnlyAnnotations('Read'), {
    title: 'Read',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(localWriteAnnotations('Draft'), {
    title: 'Draft',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
  assert.deepEqual(externalActionAnnotations('Send'), {
    title: 'Send',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });

  assert.equal(okText('hello').isError, undefined);
  assert.equal(errText('nope').isError, true);

  const wrapped = handleToolError(new RunnerError('TIMEOUT', 'Timed out cleanly'), 'Fallback');
  assert.equal(wrapped.isError, true);
  assert.deepEqual(wrapped.content, [{ type: 'text', text: 'Timed out cleanly' }]);

  assert.deepEqual(
    splitDelimitedRecords(`First${RECORD_SEPARATOR}Second${RECORD_SEPARATOR}Third`),
    ['First', 'Second', 'Third']
  );
  assert.deepEqual(splitDelimitedRecords('   '), []);
});

test('createServer completes MCP v2 handshake over InMemoryTransport without touching OS', async () => {
  const fakeRunner: CommandRunner = {
    async runAppleScript() {
      throw new Error('Should not run AppleScript during handshake');
    },
    async runShortcuts() {
      throw new Error('Should not run Shortcuts during handshake');
    },
  };

  const server = createServer(fakeRunner, loadConfig({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mcp-mac-test-client', version: '0.1.0' });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const serverInfo = client.getServerVersion();
  assert.equal(serverInfo?.name, SERVER_NAME);
  assert.equal(serverInfo?.version, SERVER_VERSION);

  const listed = await client.listTools();
  assert.ok(Array.isArray(listed.tools));

  await client.close();
  await server.close();
});
