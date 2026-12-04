import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverPath = path.resolve(__dirname, '../dist/index.js');

// Strictly read-only tools — NEVER creates, modifies, deletes, or sends anything on your Mac.
const READ_ONLY_SMOKE_CHECKS: ReadonlyArray<{ name: string; args: Record<string, unknown> }> = [
  { name: 'finder_get_current_folder', args: {} },
  { name: 'finder_get_selection', args: {} },
  { name: 'mail_get_accounts', args: {} },
  { name: 'mail_get_inbox_count', args: {} },
  { name: 'mail_get_recent_messages', args: { limit: 3 } },
  { name: 'reminders_get_lists', args: {} },
  { name: 'notes_get_folders', args: {} },
  { name: 'textedit_get_documents', args: {} },
  { name: 'calendar_get_calendars', args: {} },
  { name: 'calendar_get_today_events', args: {} },
  { name: 'shortcuts_list', args: {} },
];

async function main(): Promise<void> {
  if (!existsSync(serverPath)) {
    console.error('dist/index.js not found. Run `make check` first to build mcp-mac.');
    process.exit(1);
  }

  console.log('Starting mcp-mac strictly READ-ONLY live smoke check...');
  console.log('(This never creates, modifies, deletes, or sends anything on your Mac.)\n');

  const transport = new StdioClientTransport({
    command: 'node',
    args: [serverPath],
  });

  const client = new Client({ name: 'mcp-mac-smoke-ro', version: '0.1.0' });
  await client.connect(transport);

  try {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    console.log(`Server reported ${tools.length} tools.`);

    if (tools.length !== 30) {
      console.error(`FAIL: expected 30 tools, got ${tools.length}`);
      process.exitCode = 1;
    }
    if (byName.has('discover_apps')) {
      console.error('FAIL: retired tool discover_apps is still registered!');
      process.exitCode = 1;
    }

    let passed = 0;
    let failed = 0;

    for (const check of READ_ONLY_SMOKE_CHECKS) {
      const meta = byName.get(check.name);
      if (!meta || meta.annotations?.readOnlyHint !== true) {
        console.error(`BLOCKED: refusing to run "${check.name}" because readOnlyHint !== true.`);
        failed++;
        continue;
      }

      process.stdout.write(`- ${check.name} ... `);
      try {
        const result = await client.callTool({ name: check.name, arguments: check.args });
        const text =
          Array.isArray(result.content) && result.content[0]?.type === 'text'
            ? result.content[0].text
            : JSON.stringify(result);
        const firstLine = text.split('\n')[0] ?? '';

        if (result.isError) {
          console.log(`ERROR\n    ${firstLine}`);
          failed++;
        } else {
          console.log(`OK (${firstLine})`);
          passed++;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.log(`ERROR\n    ${msg}`);
        failed++;
      }
    }

    console.log(`\nSmoke check finished: ${passed} OK, ${failed} failed/blocked.`);
    if (failed > 0) {
      console.log('Note: If an app showed "Automation permission denied", enable it in System Settings -> Privacy & Security -> Automation.');
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('Smoke check failed:', error);
  process.exit(1);
});
