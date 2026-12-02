import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig, type ServerConfig } from '../src/config.js';
import {
  MacCommandRunner,
  RunnerError,
  type CommandRunner,
  type RunOptions,
  type RunResult,
} from '../src/runner.js';
import { createServer } from '../src/server.js';
import { isSafeCliValue, looksLikeBinaryOutput } from '../src/tools/shortcuts.js';

interface RecordedShortcutCall {
  args: readonly string[];
  options: RunOptions;
}

type ShortcutsResponder = (
  args: readonly string[],
  options: RunOptions
) => Promise<RunResult> | RunResult;

async function withMockShortcutsServer(
  responder: ShortcutsResponder,
  fn: (client: Client, calls: RecordedShortcutCall[]) => Promise<void>,
  configOverrides?: Partial<ServerConfig>
): Promise<void> {
  const calls: RecordedShortcutCall[] = [];
  const runner: CommandRunner = {
    async runAppleScript() {
      throw new Error('Unexpected runAppleScript call in Slice 4 Shortcuts tests');
    },
    async runShortcuts(args, options = {}) {
      calls.push({ args, options });
      return await responder(args, options);
    },
  };

  const config: ServerConfig = configOverrides
    ? { ...loadConfig({}), ...configOverrides }
    : loadConfig({});
  const server = createServer(runner, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'slice4-test-client', version: '0.1.0' });

  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await fn(client, calls);
  } finally {
    await client.close();
    await server.close();
  }
}

function getText(result: Awaited<ReturnType<Client['callTool']>>): string {
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  const first = result.content[0];
  assert.equal(first.type, 'text');
  return first.text;
}

test('Slice 4 brings server to exact 25 v1 tools with strict Shortcuts annotations', async () => {
  await withMockShortcutsServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.equal(tools.length, 25);
      assert.equal(byName.has('discover_apps'), false);

      const listTool = byName.get('shortcuts_list');
      assert.ok(listTool);
      assert.equal(listTool.annotations?.readOnlyHint, true);
      assert.equal(listTool.annotations?.destructiveHint, false);
      assert.equal(listTool.annotations?.idempotentHint, true);
      assert.equal(listTool.annotations?.openWorldHint, false);

      const runTool = byName.get('shortcuts_run');
      assert.ok(runTool);
      assert.equal(runTool.annotations?.readOnlyHint, false);
      assert.equal(runTool.annotations?.destructiveHint, true);
      assert.equal(runTool.annotations?.idempotentHint, false);
      assert.equal(runTool.annotations?.openWorldHint, true);
    }
  );
});

test('isSafeCliValue blocks leading-dash flags, whitespace-padded flags, newlines, and null bytes', () => {
  assert.equal(isSafeCliValue('Morning Briefing'), true);
  assert.equal(isSafeCliValue('Daily Summary; $(whoami)'), true);
  assert.equal(isSafeCliValue('--output-path'), false);
  assert.equal(isSafeCliValue('  --flag'), false);
  assert.equal(isSafeCliValue('   '), false);
  assert.equal(isSafeCliValue('-f'), false);
  assert.equal(isSafeCliValue('Bad\nName'), false);
  assert.equal(isSafeCliValue('Bad\rName'), false);
  assert.equal(isSafeCliValue('Bad\0Name'), false);
  assert.equal(isSafeCliValue(''), false);

  assert.equal(looksLikeBinaryOutput('Hello world\n'), false);
  assert.equal(looksLikeBinaryOutput('PNG\0binary'), true);
  assert.equal(looksLikeBinaryOutput('\uFFFD\uFFFD\uFFFDgarbage'), true);
});

test('shortcuts_list supports all, folder filter, "none", folders_only, CRLF, empty states, and rejects bad inputs', async () => {
  await withMockShortcutsServer(
    (args) => {
      if (args.includes('--folders')) {
        return { stdout: 'Work\r\nPersonal\r\n', stderr: '' };
      }
      if (args.includes('--folder-name') && args.includes('none')) {
        return { stdout: 'Loose Shortcut\n', stderr: '' };
      }
      if (args.includes('--folder-name')) {
        return { stdout: 'Daily Standup\n', stderr: '' };
      }
      return { stdout: 'Morning Briefing\nQuick Capture\n', stderr: '' };
    },
    async (client, calls) => {
      const all = await client.callTool({ name: 'shortcuts_list', arguments: {} });
      assert.equal(all.isError, undefined);
      assert.equal(getText(all), 'Shortcuts (2):\nMorning Briefing\nQuick Capture');
      assert.deepEqual(calls[0].args, ['list']);
      assert.equal(calls[0].options.appName, 'Shortcuts');

      const byFolder = await client.callTool({
        name: 'shortcuts_list',
        arguments: { folder: 'Work' },
      });
      assert.equal(getText(byFolder), 'Shortcuts in "Work" (1):\nDaily Standup');
      assert.deepEqual(calls[1].args, ['list', '--folder-name', 'Work']);

      const unfiled = await client.callTool({
        name: 'shortcuts_list',
        arguments: { folder: 'none' },
      });
      assert.equal(getText(unfiled), 'Shortcuts in "none" (1):\nLoose Shortcut');
      assert.deepEqual(calls[2].args, ['list', '--folder-name', 'none']);

      const foldersOnly = await client.callTool({
        name: 'shortcuts_list',
        arguments: { folders_only: true },
      });
      assert.equal(getText(foldersOnly), 'Shortcut Folders (2):\nWork\nPersonal');
      assert.deepEqual(calls[3].args, ['list', '--folders']);

      const callsBefore = calls.length;
      const badCalls = await Promise.all([
        client.callTool({ name: 'shortcuts_list', arguments: { folder: 'Work', folders_only: true } }),
        client.callTool({ name: 'shortcuts_list', arguments: { folder: '--folders' } }),
        client.callTool({ name: 'shortcuts_list', arguments: { folder: 'Work\nEvil' } }),
        client.callTool({ name: 'shortcuts_list', arguments: { folder: '   ' } }),
        client.callTool({ name: 'shortcuts_list', arguments: { folder: 'a'.repeat(201) } }),
      ]);
      for (const res of badCalls) {
        assert.equal(res.isError, true);
      }
      assert.equal(calls.length, callsBefore);
    }
  );

  await withMockShortcutsServer(
    () => ({ stdout: '\n', stderr: '' }),
    async (client) => {
      assert.equal(
        getText(await client.callTool({ name: 'shortcuts_list', arguments: {} })),
        'No shortcuts found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'shortcuts_list', arguments: { folder: 'Empty' } })),
        'No shortcuts found in folder "Empty"'
      );
      assert.equal(
        getText(await client.callTool({ name: 'shortcuts_list', arguments: { folders_only: true } })),
        'No Shortcuts folders found'
      );
    }
  );
});

test('shortcuts_run is disabled by default (real default loadConfig), respects arg order, binary guard, and timeout config', async () => {
  // Real default config with zero overrides -> MUST be locked off
  await withMockShortcutsServer(
    () => ({ stdout: 'Should never run', stderr: '' }),
    async (client, calls) => {
      const blocked = await client.callTool({
        name: 'shortcuts_run',
        arguments: { name: 'Morning Briefing' },
      });
      assert.equal(blocked.isError, true);
      assert.match(getText(blocked), /disabled by safety lock/i);
      assert.match(getText(blocked), /MCP_MAC_ALLOW_RUN_SHORTCUTS=true/);
      assert.equal(calls.length, 0);
    }
  );

  // Enabled with custom 60s timeout -> verifies exact arg order (`run <name> --input-path -`), binary guard, and timeout
  await withMockShortcutsServer(
    (args) => {
      if (args[1] === 'Silent Shortcut') return { stdout: '', stderr: '' };
      if (args[1] === 'Photo Shortcut') return { stdout: '\x89PNG\0binary', stderr: '' };
      return { stdout: 'Weather: 72F Sunny\n', stderr: '' };
    },
    async (client, calls) => {
      const noInput = await client.callTool({
        name: 'shortcuts_run',
        arguments: { name: 'Morning Briefing' },
      });
      assert.equal(noInput.isError, undefined);
      assert.equal(getText(noInput), 'Shortcut "Morning Briefing" output:\nWeather: 72F Sunny');
      assert.deepEqual(calls[0].args, ['run', 'Morning Briefing']);
      assert.equal(calls[0].options.input, undefined);
      assert.equal(calls[0].options.timeoutMs, 60_000);

      const withInput = await client.callTool({
        name: 'shortcuts_run',
        arguments: { name: 'Summarize; $(id)', input: 'Hello "world"\nLine 2' },
      });
      assert.equal(withInput.isError, undefined);
      // Critical: <name> MUST precede variadic `--input-path -`
      assert.deepEqual(calls[1].args, ['run', 'Summarize; $(id)', '--input-path', '-']);
      assert.equal(calls[1].options.input, 'Hello "world"\nLine 2');

      const emptyInput = await client.callTool({
        name: 'shortcuts_run',
        arguments: { name: 'Silent Shortcut', input: '' },
      });
      assert.equal(emptyInput.isError, undefined);
      assert.deepEqual(calls[2].args, ['run', 'Silent Shortcut', '--input-path', '-']);
      assert.equal(calls[2].options.input, '');
      assert.equal(getText(emptyInput), 'Shortcut "Silent Shortcut" completed (no text output).');

      const binaryOut = await client.callTool({
        name: 'shortcuts_run',
        arguments: { name: 'Photo Shortcut' },
      });
      assert.equal(binaryOut.isError, undefined);
      assert.match(getText(binaryOut), /non-text binary output/i);

      const callsBefore = calls.length;
      const badCalls = await Promise.all([
        client.callTool({ name: 'shortcuts_run', arguments: { name: '--output-path' } }),
        client.callTool({ name: 'shortcuts_run', arguments: { name: 'Bad\nName' } }),
        client.callTool({ name: 'shortcuts_run', arguments: { name: 'Bad\0Name' } }),
        client.callTool({ name: 'shortcuts_run', arguments: { name: '   ' } }),
      ]);
      for (const res of badCalls) {
        assert.equal(res.isError, true);
      }
      assert.equal(calls.length, callsBefore);
    },
    { allowRunShortcuts: true, defaultTimeoutMs: 60_000 }
  );
});

test('MacCommandRunner translates Shortcuts permission, timeout, and missing-shortcut errors accurately', async () => {
  const makeRunner = (errToThrow: unknown) =>
    new MacCommandRunner({
      env: {},
      execFileFn: async () => {
        throw errToThrow;
      },
    });

  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Failed'), { stderr: 'Error: Operation not permitted' })
      ).runShortcuts(['run', 'Secret']),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'PERMISSION_DENIED');
      assert.match(err.userMessage, /Shortcuts app -> select the shortcut -> Info \(i\) -> Privacy/);
      return true;
    }
  );

  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Timed out'), { killed: true, signal: 'SIGTERM' })
      ).runShortcuts(['run', 'Interactive'], { timeoutMs: 30_000 }),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'TIMEOUT');
      assert.match(err.userMessage, /Ask for Input/);
      return true;
    }
  );

  await assert.rejects(
    () =>
      makeRunner(
        Object.assign(new Error('Failed'), { stderr: "Error: Couldn't find shortcut \"Nope\"." })
      ).runShortcuts(['run', 'Nope']),
    (err: unknown) => {
      assert.ok(err instanceof RunnerError);
      assert.equal(err.code, 'EXECUTION_FAILED');
      assert.match(err.userMessage, /Couldn't find shortcut/);
      return true;
    }
  );
});
