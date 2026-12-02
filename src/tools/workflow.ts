import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CommandRunner } from '../runner.js';
import { handleToolError, localWriteAnnotations, okText } from '../tool-helpers.js';
import { fetchContactInfo } from './contacts.js';
import { createTextEditDocument } from './textedit.js';

export function registerWorkflowTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'workflow_contact_to_textedit',
    {
      title: 'Export Contact to TextEdit',
      description: 'Look up a person in Contacts and create a formatted TextEdit document with their details',
      inputSchema: z.object({
        name: z.string().trim().min(1).max(500).describe('Full name of the person to look up in Contacts'),
        title: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .optional()
          .describe('Optional title for the TextEdit document'),
      }),
      annotations: localWriteAnnotations('Export Contact to TextEdit'),
    },
    async ({ name, title }) => {
      try {
        const contactInfo = await fetchContactInfo(runner, name);
        if (!contactInfo) {
          return okText(`No contact found with name "${name}"`);
        }

        const docTitle = title ?? `Contact: ${name}`;
        const formattedContent = [
          docTitle,
          '==================',
          '',
          contactInfo,
          '',
          `Generated: ${new Date().toISOString()}`,
        ].join('\n');

        const docResult = await createTextEditDocument(runner, formattedContent);
        return okText(`Workflow completed: ${docResult}`);
      } catch (error) {
        return handleToolError(error, 'Error executing contact-to-TextEdit workflow');
      }
    }
  );
}
