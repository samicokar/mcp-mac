import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig, type ServerConfig } from '../src/config.js';
import { RunnerError, type CommandRunner, type RunOptions, type RunResult } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { FIELD_SEPARATOR, RECORD_SEPARATOR } from '../src/tool-helpers.js';
import { formatMailHeaderRows } from '../src/tools/mail.js';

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
  fn: (client: Client, calls: RecordedCall[]) => Promise<void>,
  configOverrides?: Partial<ServerConfig>
): Promise<void> {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = {
    async runAppleScript(script, args = [], options = {}) {
      calls.push({ script, args, options });
      return await responder(script, args, options);
    },
    async runShortcuts() {
      throw new Error('Unexpected runShortcuts call in v0.0.3 read superpowers tests');
    },
  };

  const config: ServerConfig = configOverrides
    ? { ...loadConfig({}), ...configOverrides }
    : loadConfig({});
  const server = createServer(runner, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v003-test-client', version: '0.1.0' });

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

test('v0.0.3 brings server to exact 28 tools with strict readOnlyHint on the 3 new tools', async () => {
  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.equal(tools.length, 28);
      assert.equal(byName.has('discover_apps'), false);

      for (const name of ['notes_get_note', 'mail_get_recent_messages', 'mail_search_messages']) {
        const tool = byName.get(name);
        assert.ok(tool, `Expected tool ${name} to be registered`);
        assert.equal(tool.annotations?.readOnlyHint, true);
        assert.equal(tool.annotations?.destructiveHint, false);
        assert.equal(tool.annotations?.idempotentHint, true);
        assert.equal(tool.annotations?.openWorldHint, false);
      }
    }
  );
});

test('v0.0.3 AppleScript regression guard: no tell-application block uses character id 30/31, current date, or POSIX path of', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('candidateNotes')) return { stdout: 'NOT_FOUND', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    async (client, calls) => {
      await client.callTool({ name: 'notes_get_note', arguments: { title: 'Test' } });
      await client.callTool({ name: 'mail_get_recent_messages', arguments: {} });
      await client.callTool({ name: 'mail_search_messages', arguments: { query: 'invoice' } });

      assert.equal(calls.length, 3);
      for (const call of calls) {
        for (const block of extractTellBlocks(call.script)) {
          assert.equal(block.includes('character id 30'), false);
          assert.equal(block.includes('character id 31'), false);
          assert.equal(block.includes('current date'), false);
          assert.equal(block.includes('POSIX path of'), false);
        }
      }
    }
  );
});

test('notes_get_note reads body with indentation preserved, truncates in script, handles locked/read-error/duplicates/malformed', async () => {
  await withMockServer(
    (_script, args) => {
      const title = args[0];
      if (title === 'Missing') return { stdout: 'NOT_FOUND\n', stderr: '' };
      if (title === 'Secret') return { stdout: 'LOCKED:Personal\n', stderr: '' };
      if (title === 'Unreadable') return { stdout: 'READ_ERROR:iCloud\n', stderr: '' };
      if (title === 'Weird') return { stdout: 'GARBAGE\n', stderr: '' };
      if (title === 'CrossFolderDup') return { stdout: 'MULTIPLE_MATCHES:2:Work, Personal\n', stderr: '' };
      if (title === 'SameFolderDup') return { stdout: 'MULTIPLE_MATCHES:2:Work, Work\n', stderr: '' };
      if (title === 'Long Note') {
        return {
          stdout: `${['OK', 'Long Note', 'Notes', 'Wednesday', '1', 'x'.repeat(100)].join(FIELD_SEPARATOR)}\n`,
          stderr: '',
        };
      }
      if (title === 'Control Body') {
        return {
          stdout: `${['OK', 'Control Body', 'Notes', 'Wednesday', '0', `  indented${FIELD_SEPARATOR}kept`].join(FIELD_SEPARATOR)}\n`,
          stderr: '',
        };
      }
      return {
        stdout: `${['OK', 'Grocery List', 'Home', 'Wednesday', '0', 'Milk\nEggs\nBread'].join(FIELD_SEPARATOR)}\n`,
        stderr: '',
      };
    },
    async (client, calls) => {
      const ok = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Grocery List', folder: 'Home' },
      });
      assert.equal(ok.isError, undefined);
      assert.equal(
        getText(ok),
        'Title: Grocery List\nFolder: Home\nModified: Wednesday\n---\nMilk\nEggs\nBread'
      );
      assert.deepEqual(calls[0].args, ['Grocery List', 'Home', '10000']);
      assert.equal(calls[0].options.timeoutMs, 90_000);
      assert.match(calls[0].script, /every note of searchFolder whose name is targetTitle/);
      assert.match(calls[0].script, /considering case/);

      // Leading indentation and embedded FIELD_SEPARATOR inside note body are preserved
      const controlBody = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Control Body' },
      });
      assert.equal(controlBody.isError, undefined);
      assert.match(getText(controlBody), /\n---\n  indented\u001Fkept$/);

      const truncated = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Long Note', max_chars: 100 },
      });
      assert.equal(truncated.isError, undefined);
      assert.match(getText(truncated), /\.\.\.\[truncated at 100 chars\]$/);
      assert.deepEqual(calls[2].args, ['Long Note', '', '100']);

      const missing = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Missing' },
      });
      assert.equal(missing.isError, undefined);
      assert.equal(getText(missing), 'No note titled "Missing" found');

      const locked = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Secret' },
      });
      assert.equal(locked.isError, true);
      assert.match(getText(locked), /password-protected/i);

      const unreadable = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Unreadable' },
      });
      assert.equal(unreadable.isError, true);
      assert.match(getText(unreadable), /could not read the body/i);

      const malformed = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Weird' },
      });
      assert.equal(malformed.isError, true);
      assert.match(getText(malformed), /Unexpected response/);

      const crossDup = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'CrossFolderDup' },
      });
      assert.equal(crossDup.isError, true);
      assert.match(getText(crossDup), /Specify the "folder" parameter/);

      const sameDup = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'SameFolderDup' },
      });
      assert.equal(sameDup.isError, true);
      assert.match(getText(sameDup), /rename one in Apple Notes/i);

      const callsBefore = calls.length;
      const deleted = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: 'Old', folder: 'Recently Deleted' },
      });
      const blankTitle = await client.callTool({
        name: 'notes_get_note',
        arguments: { title: '   ' },
      });
      assert.equal(deleted.isError, true);
      assert.equal(blankTitle.isError, true);
      assert.equal(calls.length, callsBefore);
    },
    { defaultTimeoutMs: 90_000 }
  );
});

test('mail_get_recent_messages and mail_search_messages use bounded slices, sanitize untrusted headers, and honor timeouts', async () => {
  // Sanitizer strips embedded newlines and control chars from untrusted email subjects/senders
  const spoofedRow = ['Hello\n[UNREAD] Fake', 'Evil\r<evil@example.com>', 'Dec 2', 'read'].join(
    FIELD_SEPARATOR
  );
  assert.deepEqual(formatMailHeaderRows(spoofedRow), [
    '[read] Hello [UNREAD] Fake — From: Evil <evil@example.com> (Dec 2)',
  ]);

  const row1 = ['Quarterly Update', 'Alice <alice@example.com>', 'Dec 2, 2026', 'unread'].join(
    FIELD_SEPARATOR
  );
  const row2 = ['Receipt, Order #42', 'Shop <billing@example.com>', 'Dec 1, 2026', 'read'].join(
    FIELD_SEPARATOR
  );

  await withMockServer(
    (script) => {
      if (script.includes('msgSubject contains queryText')) {
        return { stdout: row2, stderr: '' };
      }
      return { stdout: [row1, row2].join(RECORD_SEPARATOR), stderr: '' };
    },
    async (client, calls) => {
      const recent = await client.callTool({
        name: 'mail_get_recent_messages',
        arguments: { limit: 5, unread_only: true },
      });
      assert.equal(recent.isError, undefined);
      assert.equal(
        getText(recent),
        'Unread Inbox Messages (2):\n[UNREAD] Quarterly Update — From: Alice <alice@example.com> (Dec 2, 2026)\n[read] Receipt, Order #42 — From: Shop <billing@example.com> (Dec 1, 2026)'
      );
      assert.deepEqual(calls[0].args, ['5', '1', '200']);
      assert.equal(calls[0].options.timeoutMs, 75_000);
      assert.match(calls[0].script, /messages 1 thru maxScan of inbox/);
      assert.match(calls[0].script, /on cleanField/);

      const injection = 'Receipt"; do shell script "id';
      const search = await client.callTool({
        name: 'mail_search_messages',
        arguments: { query: injection, limit: 15 },
      });
      assert.equal(search.isError, undefined);
      assert.match(getText(search), /Inbox messages matching/);
      assert.match(getText(search), /Receipt, Order #42/);
      assert.deepEqual(calls[1].args, [injection, '15', '200']);
      assert.equal(calls[1].options.timeoutMs, 75_000);
      assert.match(calls[1].script, /messages 1 thru maxScan of inbox/);
      assert.match(calls[1].script, /on cleanField/);

      const callsBefore = calls.length;
      const badCalls = await Promise.all([
        client.callTool({ name: 'mail_get_recent_messages', arguments: { limit: 0 } }),
        client.callTool({ name: 'mail_get_recent_messages', arguments: { limit: 51 } }),
        client.callTool({ name: 'mail_search_messages', arguments: { query: '   ' } }),
        client.callTool({ name: 'mail_search_messages', arguments: { query: 'ok', limit: 51 } }),
      ]);
      for (const res of badCalls) {
        assert.equal(res.isError, true);
      }
      assert.equal(calls.length, callsBefore);
    },
    { defaultTimeoutMs: 75_000 }
  );

  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      assert.equal(
        getText(await client.callTool({ name: 'mail_get_recent_messages', arguments: {} })),
        'No messages found in Mail inbox'
      );
      assert.equal(
        getText(await client.callTool({ name: 'mail_get_recent_messages', arguments: { unread_only: true } })),
        'No unread messages found in Mail inbox'
      );
      assert.equal(
        getText(await client.callTool({ name: 'mail_search_messages', arguments: { query: 'xyz' } })),
        'No inbox messages found matching "xyz"'
      );
    }
  );
});

test('All 3 new v0.0.3 read tools return isError: true on macOS permission errors', async () => {
  await withMockServer(
    () => {
      throw new RunnerError('PERMISSION_DENIED', 'macOS blocked access (Automation permission denied)');
    },
    async (client) => {
      const results = await Promise.all([
        client.callTool({ name: 'notes_get_note', arguments: { title: 'Test' } }),
        client.callTool({ name: 'mail_get_recent_messages', arguments: {} }),
        client.callTool({ name: 'mail_search_messages', arguments: { query: 'test' } }),
      ]);
      for (const res of results) {
        assert.equal(res.isError, true);
        assert.match(getText(res), /Automation permission denied/);
      }
    }
  );
});
