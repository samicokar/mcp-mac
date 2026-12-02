import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runTool(): Promise<void> {
  const toolName = process.argv[2];
  const toolArgsRaw = process.argv[3];

  if (!toolName) {
    console.error('Usage: npx tsx tests/run_tool.ts <tool_name> [json_args]');
    process.exit(1);
  }

  let toolArgs: Record<string, unknown> = {};
  if (toolArgsRaw) {
    const parsed: unknown = JSON.parse(toolArgsRaw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error('Error: json_args must be a JSON object.');
      process.exit(1);
    }
    toolArgs = parsed as Record<string, unknown>;
  }

  const serverPath = path.resolve(__dirname, '../dist/index.js');
  if (!existsSync(serverPath)) {
    console.error('Error: dist/index.js not found. Run `make check` first.');
    process.exit(1);
  }

  const transport = new StdioClientTransport({
    command: 'node',
    args: [serverPath],
  });

  const client = new Client({ name: 'mcp-mac-cli-tester', version: '0.1.0' });
  await client.connect(transport);

  try {
    const result = await client.callTool({ name: toolName, arguments: toolArgs });
    if (result.isError) {
      process.exitCode = 1;
    }
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (item.type === 'text') {
          console.log(item.text);
        } else {
          console.log(JSON.stringify(item));
        }
      }
    } else {
      console.log(JSON.stringify(result));
    }
  } finally {
    await client.close();
  }
}

runTool().catch((error) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
