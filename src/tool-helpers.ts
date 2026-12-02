import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { RunnerError } from './runner.js';

/** ASCII Record Separator — safe delimiter for AppleScript lists. */
export const RECORD_SEPARATOR = '\u001E';
/** ASCII Unit Separator — safe delimiter for AppleScript fields. */
export const FIELD_SEPARATOR = '\u001F';

export function readOnlyAnnotations(title: string): ToolAnnotations {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

export function localWriteAnnotations(title: string): ToolAnnotations {
  return {
    title,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  };
}

export function externalActionAnnotations(title: string): ToolAnnotations {
  return {
    title,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  };
}

export function okText(text: string): CallToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

export function errText(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

export function handleToolError(error: unknown, context: string): CallToolResult {
  if (error instanceof RunnerError) {
    return errText(error.userMessage);
  }
  const message = error instanceof Error ? error.message : String(error);
  return errText(`${context}: ${message}`);
}

export function splitDelimitedRecords(rawOutput: string): string[] {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed
    .split(RECORD_SEPARATOR)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}
