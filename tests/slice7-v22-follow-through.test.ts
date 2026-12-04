import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { RunnerError, type CommandRunner, type RunOptions, type RunResult } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { RECORD_SEPARATOR } from '../src/tool-helpers.js';
import { validateAbsolutePosixPath } from '../src/tools/finder.js';

interface RecordedCall {
  script: string;
  args: readonly string[];
  options: RunOptions;
}

type ScriptResponder = (
  script: string,
  args: readonly string[],
  options: RunOptions
) => Promise<RunResult> | RunResult;

async function withMockServer(
  responder: ScriptResponder,
  fn: (client: Client, calls: RecordedCall[]) => Promise<void>
): Promise<void> {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = {
    async runAppleScript(script, args = [], options = {}) {
      calls.push({ script, args, options });
      return await responder(script, args, options);
    },
    async runShortcuts() {
      throw new Error('Unexpected runShortcuts call in v2.2 tests');
    },
  };

  const server = createServer(runner, loadConfig({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v22-test-client', version: '0.1.0' });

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

function extractTellBlocks(script: string): string[] {
  const blocks: string[] = [];
  const regex = /tell application\s+"[^"]+"([\s\S]*?)end tell/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(script)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

test('v2.2 brings server to exact 30 tools with accurate MCP annotations on both new tools', async () => {
  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.equal(tools.length, 30);
      assert.equal(byName.has('discover_apps'), false);

      const completeTool = byName.get('reminders_complete_reminder');
      assert.ok(completeTool);
      assert.equal(completeTool.annotations?.readOnlyHint, false);
      assert.equal(completeTool.annotations?.destructiveHint, false);
      assert.equal(completeTool.annotations?.idempotentHint, false);
      assert.equal(completeTool.annotations?.openWorldHint, false);

      // finder_reveal_file activates Finder and changes Finder selection -> readOnlyHint: false, idempotentHint: true
      const revealTool = byName.get('finder_reveal_file');
      assert.ok(revealTool);
      assert.equal(revealTool.annotations?.readOnlyHint, false);
      assert.equal(revealTool.annotations?.destructiveHint, false);
      assert.equal(revealTool.annotations?.idempotentHint, true);
      assert.equal(revealTool.annotations?.openWorldHint, false);
    }
  );
});

test('v2.2 AppleScript regression guard: no tell-application block uses POSIX file/path, current date, or character id 30/31', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('reveal targetAlias')) return { stdout: 'REVEALED:/Users/example/file.txt', stderr: '' };
      return { stdout: 'COMPLETED:Personal', stderr: '' };
    },
    async (client, calls) => {
      await client.callTool({ name: 'reminders_complete_reminder', arguments: { title: 'Pay bill' } });
      await client.callTool({ name: 'finder_reveal_file', arguments: { path: '/Users/example/file.txt' } });

      assert.equal(calls.length, 2);
      for (const call of calls) {
        for (const block of extractTellBlocks(call.script)) {
          assert.equal(block.includes('POSIX file'), false);
          assert.equal(block.includes('POSIX path of'), false);
          assert.equal(block.includes('current date'), false);
          assert.equal(block.includes('character id 30'), false);
          assert.equal(block.includes('character id 31'), false);
        }
      }
    }
  );
});

test('validateAbsolutePosixPath rejects relative paths, root "/", traversal, leading spaces, newlines, and NUL bytes', () => {
  assert.equal(validateAbsolutePosixPath('/Users/example/Documents/report.pdf'), null);
  assert.equal(validateAbsolutePosixPath('/Users/example/my..file.txt'), null);
  assert.equal(validateAbsolutePosixPath('/Users/example/file with trailing space '), null);
  assert.notEqual(validateAbsolutePosixPath('/'), null);
  assert.notEqual(validateAbsolutePosixPath('  /Users/example/file.txt'), null);
  assert.notEqual(validateAbsolutePosixPath('relative/path.txt'), null);
  assert.notEqual(validateAbsolutePosixPath('~/Documents/file.txt'), null);
  assert.notEqual(validateAbsolutePosixPath('/Users/example/../etc/passwd'), null);
  assert.notEqual(validateAbsolutePosixPath('/Users/example/..'), null);
  assert.notEqual(validateAbsolutePosixPath('/Users/example/bad\nname.txt'), null);
  assert.notEqual(validateAbsolutePosixPath('/Users/example/bad\0name.txt'), null);
});

test('reminders_complete_reminder handles exact match, missing list/reminder as isError, comma list names, and ambiguity', async () => {
  await withMockServer(
    (_script, args) => {
      const [title, list] = args;
      if (list === 'NoSuchList') return { stdout: 'LIST_NOT_FOUND', stderr: '' };
      if (title === 'Missing') return { stdout: 'NOT_FOUND', stderr: '' };
      if (title === 'CrossListDup') {
        return { stdout: `AMBIGUOUS:2:Personal${RECORD_SEPARATOR}Work`, stderr: '' };
      }
      if (title === 'SameCommaListDup') {
        return { stdout: `AMBIGUOUS:2:Home, Garden${RECORD_SEPARATOR}Home, Garden`, stderr: '' };
      }
      if (title === 'Stuck') return { stdout: 'UPDATE_FAILED:Personal', stderr: '' };
      if (title === 'Weird') return { stdout: 'GARBAGE', stderr: '' };
      return { stdout: `COMPLETED:${list || 'Personal'}`, stderr: '' };
    },
    async (client, calls) => {
      const ok = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'Buy milk', list: 'Groceries' },
      });
      assert.equal(ok.isError, undefined);
      assert.equal(getText(ok), 'Marked reminder completed: "Buy milk" (List: Groceries)');
      assert.deepEqual(calls[0].args, ['Buy milk', 'Groceries']);
      assert.match(calls[0].script, /every list whose name is targetListName/);
      assert.match(calls[0].script, /considering case/);

      const noList = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'Buy milk', list: 'NoSuchList' },
      });
      assert.equal(noList.isError, true);
      assert.match(getText(noList), /Reminder list "NoSuchList" was not found/);

      // Failed completion (not found) MUST return isError: true
      const notFound = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'Missing' },
      });
      assert.equal(notFound.isError, true);
      assert.equal(getText(notFound), 'No incomplete reminder titled "Missing" found.');

      const crossDup = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'CrossListDup' },
      });
      assert.equal(crossDup.isError, true);
      assert.match(getText(crossDup), /Specify the "list" parameter/);

      // Single list containing ", " in its name still correctly triggers the same-list hint
      const sameCommaDup = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'SameCommaListDup' },
      });
      assert.equal(sameCommaDup.isError, true);
      assert.match(getText(sameCommaDup), /complete or rename one in the Reminders app/i);

      const stuck = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'Stuck' },
      });
      assert.equal(stuck.isError, true);
      assert.match(getText(stuck), /did not confirm completion/i);

      const weird = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'Weird' },
      });
      assert.equal(weird.isError, true);

      const callsBefore = calls.length;
      const blank = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: '   ' },
      });
      assert.equal(blank.isError, true);
      assert.equal(calls.length, callsBefore);
    }
  );
});

test('finder_reveal_file reveals existing paths, preserves trailing spaces, propagates TCC errors, and rejects invalid paths', async () => {
  const injectionPath = '/Users/example/Documents/$(whoami) "quote" ';
  await withMockServer(
    (_script, args) => {
      if (args[0] === '/Users/example/does-not-exist.txt') {
        return { stdout: 'NOT_FOUND\n', stderr: '' };
      }
      return { stdout: `REVEALED:${args[0]}\n`, stderr: '' };
    },
    async (client, calls) => {
      const ok = await client.callTool({
        name: 'finder_reveal_file',
        arguments: { path: injectionPath },
      });
      assert.equal(ok.isError, undefined);
      assert.equal(getText(ok), `Revealed in Finder: ${injectionPath}`);
      assert.deepEqual(calls[0].args, [injectionPath]);
      assert.equal(calls[0].options.appName, 'Finder');
      // Verify only missing-file codes map to NOT_FOUND while TCC errors propagate
      assert.match(calls[0].script, /if errNum is -43 or errNum is -1728 or errNum is -35 then/);
      assert.match(calls[0].script, /error errMsg number errNum/);

      const missing = await client.callTool({
        name: 'finder_reveal_file',
        arguments: { path: '/Users/example/does-not-exist.txt' },
      });
      assert.equal(missing.isError, true);
      assert.match(getText(missing), /File or folder not found/);

      const callsBefore = calls.length;
      const badCalls = await Promise.all([
        client.callTool({ name: 'finder_reveal_file', arguments: { path: '/' } }),
        client.callTool({ name: 'finder_reveal_file', arguments: { path: '../secret.txt' } }),
        client.callTool({ name: 'finder_reveal_file', arguments: { path: '/Users/example/../etc/passwd' } }),
        client.callTool({ name: 'finder_reveal_file', arguments: { path: '~/Desktop/file.txt' } }),
        client.callTool({ name: 'finder_reveal_file', arguments: { path: '/Users/example/a\nb.txt' } }),
      ]);
      for (const res of badCalls) {
        assert.equal(res.isError, true);
      }
      assert.equal(calls.length, callsBefore);
    }
  );
});

test('Both v2.2 tools surface RunnerError as isError: true', async () => {
  await withMockServer(
    () => {
      throw new RunnerError('PERMISSION_DENIED', 'macOS blocked access (Automation permission denied)');
    },
    async (client) => {
      const r1 = await client.callTool({
        name: 'reminders_complete_reminder',
        arguments: { title: 'Test' },
      });
      const r2 = await client.callTool({
        name: 'finder_reveal_file',
        arguments: { path: '/Users/example/test.txt' },
      });
      assert.equal(r1.isError, true);
      assert.equal(r2.isError, true);
      assert.match(getText(r1), /Automation permission denied/);
      assert.match(getText(r2), /Automation permission denied/);
    }
  );
});
