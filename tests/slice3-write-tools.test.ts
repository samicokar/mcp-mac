import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig, type ServerConfig } from '../src/config.js';
import { parseStrictDate, parseStrictDateTime } from '../src/date-utils.js';
import { RunnerError, type CommandRunner, type RunOptions, type RunResult } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { buildNoteHtml } from '../src/tools/notes.js';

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
  configOverrides: Partial<ServerConfig> = {}
): Promise<void> {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = {
    async runAppleScript(script, args = [], options = {}) {
      calls.push({ script, args, options });
      return await responder(script, args, options);
    },
    async runShortcuts() {
      throw new Error('Unexpected runShortcuts call in Slice 3 tests');
    },
  };

  const config: ServerConfig = { ...loadConfig({}), ...configOverrides };
  const server = createServer(runner, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'slice3-test-client', version: '0.1.0' });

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

const LOCAL_WRITE_TOOLS = [
  'notes_create_note',
  'reminders_create_reminder',
  'calendar_create_event',
  'textedit_create_document',
  'mail_create_message',
  'workflow_contact_to_textedit',
];

test('Slice 3 registers all 7 write/action tools with accurate MCP safety annotations', async () => {
  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.ok(tools.length >= 23);

      for (const name of LOCAL_WRITE_TOOLS) {
        const tool = byName.get(name);
        assert.ok(tool, `Missing tool ${name}`);
        assert.equal(tool.annotations?.readOnlyHint, false);
        assert.equal(tool.annotations?.destructiveHint, false);
        assert.equal(tool.annotations?.idempotentHint, false);
        assert.equal(tool.annotations?.openWorldHint, false);
      }

      const sendTool = byName.get('mail_send_message');
      assert.ok(sendTool, 'Missing mail_send_message');
      assert.equal(sendTool.annotations?.readOnlyHint, false);
      assert.equal(sendTool.annotations?.destructiveHint, true);
      assert.equal(sendTool.annotations?.idempotentHint, false);
      assert.equal(sendTool.annotations?.openWorldHint, true);
    }
  );
});

test('Slice 3 AppleScript regression guard: no tell-application block uses current date, character id 30, or POSIX path of', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('send matchedMsg')) return { stdout: 'SENT', stderr: '' };
      if (script.includes('application "Contacts"')) return { stdout: 'Name: Ada', stderr: '' };
      return { stdout: 'ok', stderr: '' };
    },
    async (client, calls) => {
      await client.callTool({ name: 'notes_create_note', arguments: { title: 'T', content: 'C' } });
      await client.callTool({ name: 'reminders_create_reminder', arguments: { title: 'R', due_date: '2026-12-05' } });
      await client.callTool({
        name: 'calendar_create_event',
        arguments: { title: 'E', start_datetime: '2026-12-05 09:00', end_datetime: '2026-12-05 10:00' },
      });
      await client.callTool({ name: 'textedit_create_document', arguments: { content: 'Hi' } });
      await client.callTool({
        name: 'mail_create_message',
        arguments: { to: 'a@example.com', subject: 'S', body: 'B' },
      });
      await client.callTool({
        name: 'mail_send_message',
        arguments: { expected_to: 'a@example.com', expected_subject: 'S' },
      });
      await client.callTool({ name: 'workflow_contact_to_textedit', arguments: { name: 'Ada' } });

      assert.equal(calls.length, 8);
      for (const call of calls) {
        for (const block of extractTellBlocks(call.script)) {
          assert.equal(block.includes('current date'), false);
          assert.equal(block.includes('character id 30'), false);
          assert.equal(block.includes('POSIX path of'), false);
        }
      }
    },
    { allowSendMail: true }
  );
});

test('Date utilities strictly reject impossible dates and invalid times', () => {
  assert.deepEqual(parseStrictDate('2026-02-28'), { year: 2026, month: 2, day: 28 });
  assert.equal(parseStrictDate('2026-02-29'), null);
  assert.deepEqual(parseStrictDate('2028-02-29'), { year: 2028, month: 2, day: 29 });
  assert.equal(parseStrictDate('2026-13-01'), null);
  assert.equal(parseStrictDate('not-a-date'), null);

  assert.deepEqual(parseStrictDateTime('2026-12-02 14:30'), {
    year: 2026,
    month: 12,
    day: 2,
    hour: 14,
    minute: 30,
  });
  assert.equal(parseStrictDateTime('2026-02-30 10:00'), null);
  assert.equal(parseStrictDateTime('2026-12-02 24:00'), null);
  assert.equal(parseStrictDateTime('2026-12-02 12:60'), null);
});

test('notes_create_note escapes HTML safely, uses default folder when omitted, and avoids duplicate title property', async () => {
  assert.equal(
    buildNoteHtml("A & B's <script>", 'Line 1\n"Line 2" > 0'),
    '<div><h1>A &amp; B&#39;s &lt;script&gt;</h1></div><div>Line 1<br>&quot;Line 2&quot; &gt; 0</div>'
  );

  await withMockServer(
    () => ({ stdout: 'Note created: Trip $(id) in folder: Notes', stderr: '' }),
    async (client, calls) => {
      const res = await client.callTool({
        name: 'notes_create_note',
        arguments: {
          title: 'Trip $(id)',
          content: 'Pack <passport>\nFlight at 8',
        },
      });
      assert.equal(res.isError, undefined);
      assert.equal(getText(res), 'Note created: Trip $(id) in folder: Notes');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.appName, 'Notes');
      assert.deepEqual(calls[0].args, [
        'Trip $(id)',
        '<div><h1>Trip $(id)</h1></div><div>Pack &lt;passport&gt;<br>Flight at 8</div>',
        '',
      ]);
      assert.match(calls[0].script, /default folder of default account/);
      assert.match(calls[0].script, /with properties \{body:noteBodyHtml\}/);
    }
  );
});

test('reminders_create_reminder supports default list, no-date reminders, allday due date, and rejects bad dates', async () => {
  await withMockServer(
    () => ({ stdout: 'Reminder created: Pay rent in list: Bills', stderr: '' }),
    async (client, calls) => {
      const withDate = await client.callTool({
        name: 'reminders_create_reminder',
        arguments: {
          title: 'Pay rent',
          due_date: '2026-02-28',
          list: 'Bills',
          notes: 'Check bank balance',
        },
      });
      assert.equal(withDate.isError, undefined);
      assert.deepEqual(calls[0].args, ['Bills', 'Pay rent', 'Check bank balance', '1', '2026', '2', '28']);
      assert.match(calls[0].script, /set day of dueDateObj to 1/);
      assert.match(calls[0].script, /allday due date of newReminder/);

      const noDate = await client.callTool({
        name: 'reminders_create_reminder',
        arguments: { title: 'Buy coffee' },
      });
      assert.equal(noDate.isError, undefined);
      assert.deepEqual(calls[1].args, ['', 'Buy coffee', '', '0', '0', '0', '0']);
      assert.match(calls[1].script, /set targetList to default list/);

      const badDate = await client.callTool({
        name: 'reminders_create_reminder',
        arguments: { title: 'Bad', due_date: '2026-02-30' },
      });
      assert.equal(badDate.isError, true);
      assert.match(getText(badDate), /Invalid due_date/);
      assert.equal(calls.length, 2);
    }
  );
});

test('calendar_create_event validates real dates, end > start, writable calendars, and avoids rollover', async () => {
  await withMockServer(
    (_script, args) => {
      if (args[0] === 'US Holidays') return { stdout: 'READ_ONLY_CALENDAR:US Holidays', stderr: '' };
      if (args[1] === 'NoWritable') return { stdout: 'NO_WRITABLE_CALENDAR', stderr: '' };
      return { stdout: 'Event created: Dentist in calendar: Home', stderr: '' };
    },
    async (client, calls) => {
      const ok = await client.callTool({
        name: 'calendar_create_event',
        arguments: {
          title: 'Dentist',
          start_datetime: '2026-12-03 09:00',
          end_datetime: '2026-12-03 10:00',
          notes: 'Bring card',
        },
      });
      assert.equal(ok.isError, undefined);
      assert.equal(getText(ok), 'Event created: Dentist in calendar: Home');
      assert.deepEqual(calls[0].args, [
        '',
        'Dentist',
        'Bring card',
        '2026',
        '12',
        '3',
        '9',
        '0',
        '2026',
        '12',
        '3',
        '10',
        '0',
      ]);
      assert.match(calls[0].script, /if writable of aCal then/);

      const readOnlyCal = await client.callTool({
        name: 'calendar_create_event',
        arguments: {
          title: 'Test',
          calendar: 'US Holidays',
          start_datetime: '2026-12-03 09:00',
          end_datetime: '2026-12-03 10:00',
        },
      });
      assert.equal(readOnlyCal.isError, true);
      assert.match(getText(readOnlyCal), /read-only/i);

      const noWritable = await client.callTool({
        name: 'calendar_create_event',
        arguments: {
          title: 'NoWritable',
          start_datetime: '2026-12-03 09:00',
          end_datetime: '2026-12-03 10:00',
        },
      });
      assert.equal(noWritable.isError, true);
      assert.match(getText(noWritable), /No writable calendar/i);

      const countBeforeInvalid = calls.length;
      const equalTimes = await client.callTool({
        name: 'calendar_create_event',
        arguments: {
          title: 'Zero length',
          start_datetime: '2026-12-03 10:00',
          end_datetime: '2026-12-03 10:00',
        },
      });
      const reversed = await client.callTool({
        name: 'calendar_create_event',
        arguments: {
          title: 'Backwards',
          start_datetime: '2026-12-03 10:00',
          end_datetime: '2026-12-03 09:00',
        },
      });
      const badDate = await client.callTool({
        name: 'calendar_create_event',
        arguments: {
          title: 'Leap fail',
          start_datetime: '2026-02-29 10:00',
          end_datetime: '2026-02-29 11:00',
        },
      });
      assert.equal(equalTimes.isError, true);
      assert.equal(reversed.isError, true);
      assert.equal(badDate.isError, true);
      assert.equal(calls.length, countBeforeInvalid);
    }
  );
});

test('textedit_create_document and workflow_contact_to_textedit reuse helpers and handle missing contact', async () => {
  await withMockServer(
    (script) => {
      if (script.includes('application "Contacts"')) {
        return { stdout: 'Name: Ada Lovelace\nCompany: Analytical Engine', stderr: '' };
      }
      return { stdout: 'Created document: Untitled 1', stderr: '' };
    },
    async (client, calls) => {
      const doc = await client.callTool({
        name: 'textedit_create_document',
        arguments: { content: 'Hello $(whoami)' },
      });
      assert.equal(doc.isError, undefined);
      assert.equal(getText(doc), 'Created document: Untitled 1');
      assert.deepEqual(calls[0].args, ['Hello $(whoami)']);

      const wf = await client.callTool({
        name: 'workflow_contact_to_textedit',
        arguments: { name: 'Ada Lovelace', title: 'Ada Card' },
      });
      assert.equal(wf.isError, undefined);
      assert.equal(getText(wf), 'Workflow completed: Created document: Untitled 1');
      assert.equal(calls.length, 3);
      assert.equal(calls[1].options.appName, 'Contacts');
      assert.equal(calls[2].options.appName, 'TextEdit');
      assert.match(calls[2].args[0], /^Ada Card\n==================\n\nName: Ada Lovelace/);
    }
  );

  await withMockServer(
    () => ({ stdout: '', stderr: '' }),
    async (client, calls) => {
      const wf = await client.callTool({
        name: 'workflow_contact_to_textedit',
        arguments: { name: 'Ghost Person' },
      });
      assert.equal(wf.isError, undefined);
      assert.equal(getText(wf), 'No contact found with name "Ghost Person"');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.appName, 'Contacts');
    }
  );
});

test('mail_create_message validates email addresses and creates visible drafts safely', async () => {
  await withMockServer(
    () => ({ stdout: 'Draft created (not sent) - Subject: Hello, To: friend@example.com', stderr: '' }),
    async (client, calls) => {
      const res = await client.callTool({
        name: 'mail_create_message',
        arguments: {
          to: 'friend@example.com',
          subject: 'Hello',
          body: 'See you tomorrow!',
          cc: 'cc@example.com',
        },
      });
      assert.equal(res.isError, undefined);
      assert.match(getText(res), /Draft created \(not sent\)/);
      assert.deepEqual(calls[0].args, ['friend@example.com', 'Hello', 'See you tomorrow!', 'cc@example.com']);
      assert.match(calls[0].script, /visible:true/);

      const badEmail = await client.callTool({
        name: 'mail_create_message',
        arguments: { to: 'not-an-email', subject: 'Hi', body: 'Test' },
      });
      assert.equal(badEmail.isError, true);
      assert.equal(calls.length, 1);
    }
  );
});

test('mail_send_message enforces opt-in lock, exact/sole recipient checks, ambiguity refusal, and send return value', async () => {
  // Default config: allowSendMail = false -> NEVER touches Mail.app
  await withMockServer(
    () => ({ stdout: 'SENT', stderr: '' }),
    async (client, calls) => {
      const blocked = await client.callTool({
        name: 'mail_send_message',
        arguments: {
          expected_to: 'friend@example.com',
          expected_subject: 'Hello',
        },
      });
      assert.equal(blocked.isError, true);
      assert.match(getText(blocked), /disabled by safety lock/i);
      assert.match(getText(blocked), /MCP_MAC_ALLOW_SEND_MAIL=true/);
      assert.equal(calls.length, 0);
    },
    { allowSendMail: false }
  );

  // Enabled: tests NO_DRAFTS, NO_MATCH, AMBIGUOUS_MATCH, SEND_FAILED, unexpected output, and SENT
  await withMockServer(
    (_script, args) => {
      if (args[1] === 'Empty') return { stdout: 'NO_DRAFTS', stderr: '' };
      if (args[1] === 'Wrong') return { stdout: 'NO_MATCH', stderr: '' };
      if (args[1] === 'Dup') return { stdout: 'AMBIGUOUS_MATCH', stderr: '' };
      if (args[1] === 'Fail') return { stdout: 'SEND_FAILED', stderr: '' };
      if (args[1] === 'Weird') return { stdout: 'UNKNOWN', stderr: '' };
      return { stdout: 'SENT', stderr: '' };
    },
    async (client, calls) => {
      assert.equal(
        (await client.callTool({ name: 'mail_send_message', arguments: { expected_to: 'f@example.com', expected_subject: 'Empty' } })).isError,
        true
      );
      assert.equal(
        (await client.callTool({ name: 'mail_send_message', arguments: { expected_to: 'f@example.com', expected_subject: 'Wrong' } })).isError,
        true
      );

      const dup = await client.callTool({
        name: 'mail_send_message',
        arguments: { expected_to: 'f@example.com', expected_subject: 'Dup' },
      });
      assert.equal(dup.isError, true);
      assert.match(getText(dup), /more than one open Mail draft/i);

      const failed = await client.callTool({
        name: 'mail_send_message',
        arguments: { expected_to: 'f@example.com', expected_subject: 'Fail' },
      });
      assert.equal(failed.isError, true);
      assert.match(getText(failed), /refused or failed to send/i);

      const weird = await client.callTool({
        name: 'mail_send_message',
        arguments: { expected_to: 'f@example.com', expected_subject: 'Weird' },
      });
      assert.equal(weird.isError, true);

      const sent = await client.callTool({
        name: 'mail_send_message',
        arguments: {
          expected_to: 'f@example.com',
          expected_subject: 'Confirmed',
          expected_cc: 'cc@example.com',
        },
      });
      assert.equal(sent.isError, undefined);
      assert.match(getText(sent), /Message sent to f@example.com/);

      // Verify AppleScript hardening properties
      const script = calls[calls.length - 1].script;
      assert.match(script, /if application "Mail" is not running then/);
      assert.match(script, /considering case/);
      assert.match(script, /\(count of toList\) is 1 and \(count of bccList\) is 0/);
      assert.match(script, /extract address from/);
      assert.match(script, /set sendResult to \(send matchedMsg\)/);
      assert.deepEqual(calls[calls.length - 1].args, ['f@example.com', 'Confirmed', 'cc@example.com']);
    },
    { allowSendMail: true }
  );
});

test('All 7 Slice 3 write tools surface RunnerError as isError: true', async () => {
  await withMockServer(
    () => {
      throw new RunnerError('PERMISSION_DENIED', 'macOS blocked access (Automation permission denied)');
    },
    async (client) => {
      const results = await Promise.all([
        client.callTool({ name: 'notes_create_note', arguments: { title: 'T', content: 'C' } }),
        client.callTool({ name: 'reminders_create_reminder', arguments: { title: 'R' } }),
        client.callTool({
          name: 'calendar_create_event',
          arguments: { title: 'E', start_datetime: '2026-12-05 09:00', end_datetime: '2026-12-05 10:00' },
        }),
        client.callTool({ name: 'textedit_create_document', arguments: { content: 'Hi' } }),
        client.callTool({ name: 'mail_create_message', arguments: { to: 'a@example.com', subject: 'S', body: 'B' } }),
        client.callTool({ name: 'workflow_contact_to_textedit', arguments: { name: 'Ada' } }),
        client.callTool({ name: 'mail_send_message', arguments: { expected_to: 'a@example.com', expected_subject: 'S' } }),
      ]);
      for (const res of results) {
        assert.equal(res.isError, true);
        assert.match(getText(res), /Automation permission denied/);
      }
    },
    { allowSendMail: true }
  );
});
