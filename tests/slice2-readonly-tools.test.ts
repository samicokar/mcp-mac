import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { RunnerError, type CommandRunner, type RunOptions, type RunResult } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { handleToolError, RECORD_SEPARATOR } from '../src/tool-helpers.js';
import { normalizeFinderPath } from '../src/tools/finder.js';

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
      throw new Error('Unexpected runShortcuts call in Slice 2 read-only tests');
    },
  };

  const server = createServer(runner, loadConfig({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'slice2-test-client', version: '0.1.0' });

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

const EXPECTED_READONLY_TOOLS = [
  'finder_get_selection',
  'finder_get_current_folder',
  'mail_get_accounts',
  'mail_get_inbox_count',
  'mail_get_total_inbox_count',
  'contacts_search_people',
  'contacts_get_person_info',
  'reminders_get_lists',
  'reminders_get_incomplete_reminders',
  'notes_get_folders',
  'notes_get_recent_notes',
  'notes_search_notes',
  'textedit_get_documents',
  'calendar_get_calendars',
  'calendar_get_today_events',
  'calendar_get_upcoming_events',
];

function extractTellBlocks(script: string): string[] {
  const blocks: string[] = [];
  const regex = /tell application\s+"[^"]+"([\s\S]*?)end tell/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(script)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

test('Slice 2 registers all 16 read-only tools with strict readOnlyHint annotations and no discover_apps', async () => {
  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.equal(byName.has('discover_apps'), false);

      for (const expectedName of EXPECTED_READONLY_TOOLS) {
        const tool = byName.get(expectedName);
        assert.ok(tool, `Expected read-only tool ${expectedName} to be registered`);
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must set readOnlyHint: true`);
        assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must set destructiveHint: false`);
        assert.equal(tool.annotations?.idempotentHint, true, `${tool.name} must set idempotentHint: true`);
        assert.equal(tool.annotations?.openWorldHint, false, `${tool.name} must set openWorldHint: false`);
      }
    }
  );
});

test('AppleScript regression guard: no tell-application block uses character id 30, current date, or POSIX path of', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('unread count') || script.includes('count of messages')) {
        return { stdout: '0', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
    async (client, calls) => {
      await client.callTool({ name: 'finder_get_selection', arguments: {} });
      await client.callTool({ name: 'finder_get_current_folder', arguments: {} });
      await client.callTool({ name: 'mail_get_accounts', arguments: {} });
      await client.callTool({ name: 'mail_get_inbox_count', arguments: {} });
      await client.callTool({ name: 'mail_get_total_inbox_count', arguments: {} });
      await client.callTool({ name: 'contacts_search_people', arguments: { search_term: 'a' } });
      await client.callTool({ name: 'contacts_get_person_info', arguments: { person_name: 'a' } });
      await client.callTool({ name: 'reminders_get_lists', arguments: {} });
      await client.callTool({ name: 'reminders_get_incomplete_reminders', arguments: {} });
      await client.callTool({ name: 'notes_get_folders', arguments: {} });
      await client.callTool({ name: 'notes_get_recent_notes', arguments: {} });
      await client.callTool({ name: 'notes_search_notes', arguments: { query: 'a' } });
      await client.callTool({ name: 'textedit_get_documents', arguments: {} });
      await client.callTool({ name: 'calendar_get_calendars', arguments: {} });
      await client.callTool({ name: 'calendar_get_today_events', arguments: {} });
      await client.callTool({ name: 'calendar_get_upcoming_events', arguments: {} });

      assert.equal(calls.length, 16);
      for (const call of calls) {
        const tellBlocks = extractTellBlocks(call.script);
        for (const block of tellBlocks) {
          assert.equal(
            block.includes('character id 30'),
            false,
            `character id 30 must be outside tell application (${call.options.appName})`
          );
          assert.equal(
            block.includes('current date'),
            false,
            `current date must be outside tell application (${call.options.appName})`
          );
          assert.equal(
            block.includes('POSIX path of'),
            false,
            `POSIX path of must be outside tell application (${call.options.appName})`
          );
        }
      }
    }
  );
});

test('Finder tools parse POSIX paths, .localized folders, colons, virtual items, and non-filesystem windows', async () => {
  assert.equal(normalizeFinderPath('/Users/example/Documents.localized/'), 'Documents/');
  assert.equal(normalizeFinderPath('/Users/example/report, 12:30.pdf'), 'report, 12:30.pdf');
  assert.equal(normalizeFinderPath('/'), '/');
  assert.equal(normalizeFinderPath('AirDrop'), 'AirDrop');

  await withMockServer(
    (script) => {
      if (script.includes('set selItems to selection')) {
        return {
          stdout: [
            '/Users/example/Documents.localized/',
            '/Users/example/Notes, 2026:Q4.txt',
            'AirDrop',
          ].join(RECORD_SEPARATOR),
          stderr: '',
        };
      }
      return { stdout: '/Users/example/Documents/\n', stderr: '' };
    },
    async (client, calls) => {
      const sel = await client.callTool({ name: 'finder_get_selection', arguments: {} });
      assert.equal(sel.isError, undefined);
      assert.equal(getText(sel), 'Selected items (3):\nDocuments/\nNotes, 2026:Q4.txt\nAirDrop');

      const folder = await client.callTool({ name: 'finder_get_current_folder', arguments: {} });
      assert.equal(folder.isError, undefined);
      assert.equal(getText(folder), 'Current folder: /Users/example/Documents/');

      assert.equal(calls[0].options.appName, 'Finder');
      assert.equal(calls[1].options.appName, 'Finder');
    }
  );

  // Non-filesystem window (Recents / Search / AirDrop)
  await withMockServer(
    () => ({ stdout: '__MCP_MAC_NON_FILESYSTEM_WINDOW__\n', stderr: '' }),
    async (client) => {
      const folder = await client.callTool({ name: 'finder_get_current_folder', arguments: {} });
      assert.equal(folder.isError, undefined);
      assert.match(getText(folder), /not a filesystem folder/i);
    }
  );
});

test('Mail read tools handle accounts with commas, valid counts, and malformed counts as isError', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('every account')) {
        return { stdout: `iCloud${RECORD_SEPARATOR}Work, Inc.`, stderr: '' };
      }
      if (script.includes('unread count')) {
        return { stdout: '7\n', stderr: '' };
      }
      return { stdout: '142\n', stderr: '' };
    },
    async (client) => {
      const accounts = await client.callTool({ name: 'mail_get_accounts', arguments: {} });
      assert.equal(getText(accounts), 'Mail accounts (2):\niCloud\nWork, Inc.');

      const unread = await client.callTool({ name: 'mail_get_inbox_count', arguments: {} });
      assert.equal(getText(unread), 'Unread messages in inbox: 7');

      const total = await client.callTool({ name: 'mail_get_total_inbox_count', arguments: {} });
      assert.equal(getText(total), 'Total messages in inbox: 142');
    }
  );

  // Non-numeric output fails loud with isError: true on both count tools
  await withMockServer(
    () => ({ stdout: 'missing value\n', stderr: '' }),
    async (client) => {
      const unread = await client.callTool({ name: 'mail_get_inbox_count', arguments: {} });
      assert.equal(unread.isError, true);
      assert.match(getText(unread), /Unexpected unread inbox count/);

      const total = await client.callTool({ name: 'mail_get_total_inbox_count', arguments: {} });
      assert.equal(total.isError, true);
      assert.match(getText(total), /Unexpected total inbox count/);
    }
  );
});

test('Contacts read tools pass injection strings safely via argv and enforce Zod bounds', async () => {
  const injection = 'Jane"; do shell script "whoami';
  await withMockServer(
    (script) => {
      if (script.includes('allNames')) {
        return { stdout: `Smith, Jane${RECORD_SEPARATOR}Doe, Janet`, stderr: '' };
      }
      return { stdout: 'Name: Jane Smith\nCompany: Acme\nJob Title: Designer', stderr: '' };
    },
    async (client, calls) => {
      const search = await client.callTool({
        name: 'contacts_search_people',
        arguments: { search_term: injection },
      });
      assert.equal(search.isError, undefined);
      assert.equal(getText(search), `Found 2 contact(s) matching "${injection}":\nSmith, Jane\nDoe, Janet`);
      assert.deepEqual(calls[0].args, [injection]);

      const info = await client.callTool({
        name: 'contacts_get_person_info',
        arguments: { person_name: 'Jane Smith' },
      });
      assert.equal(info.isError, undefined);
      assert.match(getText(info), /Contact info for "Jane Smith":/);
      assert.deepEqual(calls[1].args, ['Jane Smith']);
    }
  );

  // Rejects blank or oversized inputs via Zod schema
  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client, calls) => {
      const blankSearch = await client.callTool({
        name: 'contacts_search_people',
        arguments: { search_term: '   ' },
      });
      const blankPerson = await client.callTool({
        name: 'contacts_get_person_info',
        arguments: { person_name: '' },
      });
      const hugeSearch = await client.callTool({
        name: 'contacts_search_people',
        arguments: { search_term: 'a'.repeat(501) },
      });
      assert.equal(blankSearch.isError, true);
      assert.equal(blankPerson.isError, true);
      assert.equal(hugeSearch.isError, true);
      assert.equal(calls.length, 0);
    }
  );
});

test('Reminders, Notes, TextEdit, and Calendar read tools split delimited records and enforce limits', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('application "Reminders"') && script.includes('count of reminders')) {
        return { stdout: `Personal: 3 reminders${RECORD_SEPARATOR}Work: 5 reminders`, stderr: '' };
      }
      if (script.includes('application "Reminders"')) {
        return { stdout: `Buy milk (List: Personal)${RECORD_SEPARATOR}Send invoice (List: Work)`, stderr: '' };
      }
      if (script.includes('application "Notes"') && script.includes('count of notes')) {
        return { stdout: `Notes: 12 notes${RECORD_SEPARATOR}Recipes: 4 notes`, stderr: '' };
      }
      if (script.includes('application "Notes"') && script.includes('plaintext of aNote')) {
        return { stdout: `Trip Plan (Modified: Tuesday)${RECORD_SEPARATOR}Packing List (Modified: Monday)`, stderr: '' };
      }
      if (script.includes('application "Notes"')) {
        return { stdout: `Latest Note (Modified: Today)`, stderr: '' };
      }
      if (script.includes('application "TextEdit"')) {
        return { stdout: `Draft.rtf (modified)${RECORD_SEPARATOR}Notes.txt`, stderr: '' };
      }
      if (script.includes('application "Calendar"') && script.includes('count of events')) {
        return { stdout: `Home: 4 events${RECORD_SEPARATOR}Work: 9 events`, stderr: '' };
      }
      return { stdout: `Standup (Work) - 9:00 AM${RECORD_SEPARATOR}Dentist (Home) - 2:00 PM`, stderr: '' };
    },
    async (client, calls) => {
      const rLists = await client.callTool({ name: 'reminders_get_lists', arguments: {} });
      assert.equal(getText(rLists), 'Reminder Lists (2):\nPersonal: 3 reminders\nWork: 5 reminders');

      const rOpen = await client.callTool({
        name: 'reminders_get_incomplete_reminders',
        arguments: { limit: 5 },
      });
      assert.equal(getText(rOpen), 'Incomplete Reminders (limit: 5):\nBuy milk (List: Personal)\nSend invoice (List: Work)');

      const nFolders = await client.callTool({ name: 'notes_get_folders', arguments: {} });
      assert.equal(getText(nFolders), 'Note Folders (2):\nNotes: 12 notes\nRecipes: 4 notes');

      const nRecent = await client.callTool({ name: 'notes_get_recent_notes', arguments: {} });
      assert.equal(getText(nRecent), 'Recent Notes (limit: 10):\nLatest Note (Modified: Today)');
      const recentCall = calls.find((c) => c.script.includes('repeat with aNote in notes'));
      assert.ok(recentCall, 'notes_get_recent_notes must iterate global notes across all folders');
      assert.match(recentCall.script, /name of container of aNote/);

      const nSearch = await client.callTool({
        name: 'notes_search_notes',
        arguments: { query: 'passport', limit: 3 },
      });
      assert.equal(getText(nSearch), 'Notes matching "passport" (2):\nTrip Plan (Modified: Tuesday)\nPacking List (Modified: Monday)');
      const searchCall = calls.find((c) => c.args[0] === 'passport');
      assert.ok(searchCall);
      assert.deepEqual(searchCall.args, ['passport', '3']);
      assert.match(searchCall.script, /password protected of aNote/);
      assert.match(searchCall.script, /plaintext of aNote/);

      const tDocs = await client.callTool({ name: 'textedit_get_documents', arguments: {} });
      assert.equal(getText(tDocs), 'Open TextEdit Documents (2):\nDraft.rtf (modified)\nNotes.txt');
      const textEditCall = calls.find((c) => c.options.appName === 'TextEdit');
      assert.ok(textEditCall);
      assert.match(textEditCall.script, /if application "TextEdit" is not running then/);

      const cList = await client.callTool({ name: 'calendar_get_calendars', arguments: {} });
      assert.equal(getText(cList), 'Calendars (2):\nHome: 4 events\nWork: 9 events');

      const cToday = await client.callTool({ name: 'calendar_get_today_events', arguments: {} });
      assert.equal(getText(cToday), "Today's Events (2):\nStandup (Work) - 9:00 AM\nDentist (Home) - 2:00 PM");
      const todayCall = calls.find((c) => c.script.includes('set todayEvents to {}'));
      assert.ok(todayCall);
      assert.match(todayCall.script, /copy todayStart to todayEnd/);
      assert.match(todayCall.script, /end date > todayStart and start date <= todayEnd/);

      const cUpcoming = await client.callTool({
        name: 'calendar_get_upcoming_events',
        arguments: { days: 14 },
      });
      assert.equal(getText(cUpcoming), 'Upcoming Events (next 14 days):\nStandup (Work) - 9:00 AM\nDentist (Home) - 2:00 PM');
      const upcomingCall = calls.find((c) => c.script.includes('set upcomingEvents to {}'));
      assert.ok(upcomingCall);
      assert.match(upcomingCall.script, /end date > startDate and start date < endDate/);

      // Upper/lower Zod bounds rejected without calling runner
      const countBefore = calls.length;
      const badCalls = await Promise.all([
        client.callTool({ name: 'reminders_get_incomplete_reminders', arguments: { limit: 0 } }),
        client.callTool({ name: 'reminders_get_incomplete_reminders', arguments: { limit: 201 } }),
        client.callTool({ name: 'notes_get_recent_notes', arguments: { limit: 0 } }),
        client.callTool({ name: 'notes_get_recent_notes', arguments: { limit: 101 } }),
        client.callTool({ name: 'notes_search_notes', arguments: { query: 'ok', limit: 101 } }),
        client.callTool({ name: 'calendar_get_upcoming_events', arguments: { days: 0 } }),
        client.callTool({ name: 'calendar_get_upcoming_events', arguments: { days: 366 } }),
      ]);
      for (const res of badCalls) {
        assert.equal(res.isError, true);
      }
      assert.equal(calls.length, countBefore);
    }
  );
});

test('Empty / not-found states return clean non-error messages across all read-only tools', async () => {
  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      assert.equal(
        getText(await client.callTool({ name: 'finder_get_selection', arguments: {} })),
        'No files selected in Finder'
      );
      assert.equal(
        getText(await client.callTool({ name: 'finder_get_current_folder', arguments: {} })),
        'No Finder window is currently open'
      );
      assert.equal(
        getText(await client.callTool({ name: 'mail_get_accounts', arguments: {} })),
        'No Mail accounts found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'contacts_search_people', arguments: { search_term: 'Nobody' } })),
        'No contacts found matching "Nobody"'
      );
      assert.equal(
        getText(await client.callTool({ name: 'contacts_get_person_info', arguments: { person_name: 'Nobody' } })),
        'No contact found with name "Nobody"'
      );
      assert.equal(
        getText(await client.callTool({ name: 'reminders_get_lists', arguments: {} })),
        'No reminder lists found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'reminders_get_incomplete_reminders', arguments: {} })),
        'No incomplete reminders found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'notes_get_folders', arguments: {} })),
        'No note folders found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'notes_get_recent_notes', arguments: {} })),
        'No notes found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'notes_search_notes', arguments: { query: 'xyz' } })),
        'No notes found matching "xyz"'
      );
      assert.equal(
        getText(await client.callTool({ name: 'textedit_get_documents', arguments: {} })),
        'No TextEdit documents are currently open'
      );
      assert.equal(
        getText(await client.callTool({ name: 'calendar_get_calendars', arguments: {} })),
        'No calendars found'
      );
      assert.equal(
        getText(await client.callTool({ name: 'calendar_get_today_events', arguments: {} })),
        'No events scheduled for today'
      );
      assert.equal(
        getText(await client.callTool({ name: 'calendar_get_upcoming_events', arguments: { days: 7 } })),
        'No events scheduled in the next 7 days'
      );
    }
  );
});

test('Read-only tools return isError: true on -1743 permission denials and unexpected errors', async () => {
  await withMockServer(
    () => {
      throw new RunnerError(
        'PERMISSION_DENIED',
        'macOS blocked access to Mail (Automation permission denied). Open System Settings -> Privacy & Security -> Automation, allow your AI client or Terminal to control Mail, and try again. Full Disk Access is not required.'
      );
    },
    async (client) => {
      const res = await client.callTool({ name: 'mail_get_accounts', arguments: {} });
      assert.equal(res.isError, true);
      assert.match(getText(res), /Privacy & Security -> Automation/);
      assert.match(getText(res), /Full Disk Access is not required/);
    }
  );

  // Generic non-RunnerError branch in handleToolError
  const fallback = handleToolError(new Error('unexpected failure'), 'Error reading Notes');
  assert.equal(fallback.isError, true);
  assert.deepEqual(fallback.content, [{ type: 'text', text: 'Error reading Notes: unexpected failure' }]);
});

test('Custom MCP_MAC_TIMEOUT_MS above 30s is honored by Calendar and Notes search tools', async () => {
  const timeouts: number[] = [];
  const runner: CommandRunner = {
    async runAppleScript(_script, _args = [], options = {}) {
      timeouts.push(options.timeoutMs ?? 0);
      return { stdout: '', stderr: '' };
    },
    async runShortcuts() {
      throw new Error('Unexpected runShortcuts call');
    },
  };

  const server = createServer(runner, loadConfig({ MCP_MAC_TIMEOUT_MS: '90000' }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'timeout-test-client', version: '0.1.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await client.callTool({ name: 'calendar_get_today_events', arguments: {} });
    await client.callTool({ name: 'notes_search_notes', arguments: { query: 'test' } });
    assert.deepEqual(timeouts, [90_000, 90_000]);
  } finally {
    await client.close();
    await server.close();
  }
});
