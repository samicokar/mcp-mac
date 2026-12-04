import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import type { CommandRunner } from '../runner.js';
import {
  errText,
  externalActionAnnotations,
  FIELD_SEPARATOR,
  handleToolError,
  localWriteAnnotations,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const MAIL_QUERY_MIN_TIMEOUT_MS = 30_000;
const MAIL_SCAN_WINDOW = 200;

const MAIL_ACCOUNTS_SCRIPT = `
set outList to {}
tell application "Mail"
  set acctNames to name of every account
  repeat with aName in acctNames
    if aName is not missing value then
      set end of outList to (aName as text)
    end if
  end repeat
end tell
set AppleScript's text item delimiters to (character id 30)
set outText to outList as text
set AppleScript's text item delimiters to ""
return outText
`;

const MAIL_UNREAD_COUNT_SCRIPT = `tell application "Mail" to get unread count of inbox`;
const MAIL_TOTAL_COUNT_SCRIPT = `tell application "Mail" to get count of messages of inbox`;

const MAIL_RECENT_MESSAGES_SCRIPT = `
on cleanField(rawVal)
  set s to (rawVal as text)
  repeat with badChar in {character id 30, character id 31, return, linefeed}
    set AppleScript's text item delimiters to (contents of badChar)
    set parts to text items of s
    set AppleScript's text item delimiters to " "
    set s to parts as text
  end repeat
  set AppleScript's text item delimiters to ""
  return s
end cleanField

on run argv
  set numLimit to (item 1 of argv) as integer
  set unreadOnly to ((item 2 of argv) is "1")
  set scanWindow to (item 3 of argv) as integer
  set rawRows to {}
  set collected to 0

  tell application "Mail"
    -- Never materialize all messages in large inboxes; fetch only a bounded slice
    set totalCount to count of messages of inbox
    if totalCount > 0 then
      if unreadOnly then
        set maxScan to scanWindow
      else
        set maxScan to numLimit
      end if
      if totalCount < maxScan then set maxScan to totalCount

      if maxScan is 1 then
        set msgSlice to {message 1 of inbox}
      else
        set msgSlice to messages 1 thru maxScan of inbox
      end if

      repeat with i from 1 to count of msgSlice
        if collected >= numLimit then exit repeat
        try
          set aMsg to item i of msgSlice
          set isRead to true
          try
            set isRead to (read status of aMsg)
          end try
          if (not unreadOnly) or (not isRead) then
            set msgSubject to "(No Subject)"
            try
              set rawSubj to subject of aMsg
              if rawSubj is not missing value and (rawSubj as text) is not "" then set msgSubject to (rawSubj as text)
            end try
            set msgSender to "(Unknown Sender)"
            try
              set rawSender to sender of aMsg
              if rawSender is not missing value and (rawSender as text) is not "" then set msgSender to (rawSender as text)
            end try
            set msgDate to ""
            try
              set rawDate to date received of aMsg
              if rawDate is not missing value then set msgDate to (rawDate as string)
            end try
            set statusLabel to "read"
            if not isRead then set statusLabel to "unread"
            set end of rawRows to {msgSubject, msgSender, msgDate, statusLabel}
            set collected to collected + 1
          end if
        end try
      end repeat
    end if
  end tell

  set fieldSep to (character id 31)
  set formattedRows to {}
  repeat with i from 1 to count of rawRows
    set rowFields to item i of rawRows
    set cleanRow to {my cleanField(item 1 of rowFields), my cleanField(item 2 of rowFields), my cleanField(item 3 of rowFields), my cleanField(item 4 of rowFields)}
    set AppleScript's text item delimiters to fieldSep
    set rowText to cleanRow as text
    set AppleScript's text item delimiters to ""
    set end of formattedRows to rowText
  end repeat
  set AppleScript's text item delimiters to (character id 30)
  set outText to formattedRows as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const MAIL_SEARCH_MESSAGES_SCRIPT = `
on cleanField(rawVal)
  set s to (rawVal as text)
  repeat with badChar in {character id 30, character id 31, return, linefeed}
    set AppleScript's text item delimiters to (contents of badChar)
    set parts to text items of s
    set AppleScript's text item delimiters to " "
    set s to parts as text
  end repeat
  set AppleScript's text item delimiters to ""
  return s
end cleanField

on run argv
  set queryText to item 1 of argv
  set numLimit to (item 2 of argv) as integer
  set scanWindow to (item 3 of argv) as integer
  set rawRows to {}
  set collected to 0

  tell application "Mail"
    -- Scan a bounded recent window instead of unbounded whose-or across 10k+ messages
    set totalCount to count of messages of inbox
    if totalCount > 0 then
      set maxScan to scanWindow
      if totalCount < maxScan then set maxScan to totalCount
      if maxScan is 1 then
        set msgSlice to {message 1 of inbox}
      else
        set msgSlice to messages 1 thru maxScan of inbox
      end if

      repeat with i from 1 to count of msgSlice
        if collected >= numLimit then exit repeat
        try
          set aMsg to item i of msgSlice
          set msgSubject to ""
          try
            set rawSubj to subject of aMsg
            if rawSubj is not missing value then set msgSubject to (rawSubj as text)
          end try
          set msgSender to ""
          try
            set rawSender to sender of aMsg
            if rawSender is not missing value then set msgSender to (rawSender as text)
          end try

          if (msgSubject contains queryText) or (msgSender contains queryText) then
            if msgSubject is "" then set msgSubject to "(No Subject)"
            if msgSender is "" then set msgSender to "(Unknown Sender)"
            set msgDate to ""
            try
              set rawDate to date received of aMsg
              if rawDate is not missing value then set msgDate to (rawDate as string)
            end try
            set isRead to true
            try
              set isRead to (read status of aMsg)
            end try
            set statusLabel to "read"
            if not isRead then set statusLabel to "unread"
            set end of rawRows to {msgSubject, msgSender, msgDate, statusLabel}
            set collected to collected + 1
          end if
        end try
      end repeat
    end if
  end tell

  set fieldSep to (character id 31)
  set formattedRows to {}
  repeat with i from 1 to count of rawRows
    set rowFields to item i of rawRows
    set cleanRow to {my cleanField(item 1 of rowFields), my cleanField(item 2 of rowFields), my cleanField(item 3 of rowFields), my cleanField(item 4 of rowFields)}
    set AppleScript's text item delimiters to fieldSep
    set rowText to cleanRow as text
    set AppleScript's text item delimiters to ""
    set end of formattedRows to rowText
  end repeat
  set AppleScript's text item delimiters to (character id 30)
  set outText to formattedRows as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const MAIL_CREATE_DRAFT_SCRIPT = `
on run argv
  set toAddress to item 1 of argv
  set mailSubject to item 2 of argv
  set mailBody to item 3 of argv
  set ccAddress to item 4 of argv
  set createdSubject to ""
  tell application "Mail"
    set newMessage to make new outgoing message with properties {subject:mailSubject, content:mailBody, visible:true}
    tell newMessage
      make new to recipient at end of to recipients with properties {address:toAddress}
      if ccAddress is not "" then
        make new cc recipient at end of cc recipients with properties {address:ccAddress}
      end if
    end tell
    set rawSubj to subject of newMessage
    if rawSubj is missing value then
      set createdSubject to mailSubject
    else
      set createdSubject to (rawSubj as text)
    end if
  end tell
  return "Draft created (not sent) - Subject: " & createdSubject & ", To: " & toAddress
end run
`;

const MAIL_SEND_VERIFIED_SCRIPT = `
on run argv
  set expectedTo to item 1 of argv
  set expectedSubject to item 2 of argv
  set expectedCc to item 3 of argv

  if application "Mail" is not running then
    return "NO_DRAFTS"
  end if

  set matchedMsg to missing value
  set matchCount to 0
  set draftCount to 0
  set sendResult to false

  tell application "Mail"
    set openDrafts to outgoing messages
    set draftCount to count of openDrafts
    if draftCount > 0 then
      repeat with aDraft in openDrafts
        set draftSubject to ""
        try
          set rawSubj to subject of aDraft
          if rawSubj is not missing value then set draftSubject to (rawSubj as text)
        end try

        set subjectMatches to false
        considering case
          if draftSubject is expectedSubject then
            set subjectMatches to true
          end if
        end considering

        if subjectMatches then
          set toList to to recipients of aDraft
          set ccList to cc recipients of aDraft
          set bccList to bcc recipients of aDraft

          -- Safety: refuse unverified extra To, CC, or BCC recipients
          set recipientsMatch to false
          if (count of toList) is 1 and (count of bccList) is 0 then
            set rawToAddr to ""
            try
              set rawToVal to address of (item 1 of toList)
              if rawToVal is not missing value then set rawToAddr to (extract address from (rawToVal as text))
            end try

            if rawToAddr is expectedTo then
              if expectedCc is "" then
                if (count of ccList) is 0 then set recipientsMatch to true
              else
                if (count of ccList) is 1 then
                  set rawCcAddr to ""
                  try
                    set rawCcVal to address of (item 1 of ccList)
                    if rawCcVal is not missing value then set rawCcAddr to (extract address from (rawCcVal as text))
                  end try
                  if rawCcAddr is expectedCc then set recipientsMatch to true
                end if
              end if
            end if
          end if

          if recipientsMatch then
            set matchCount to matchCount + 1
            set matchedMsg to aDraft
          end if
        end if
      end repeat

      if matchCount is 1 and matchedMsg is not missing value then
        set sendResult to (send matchedMsg)
      end if
    end if
  end tell

  if draftCount is 0 then
    return "NO_DRAFTS"
  end if
  if matchCount is 0 then
    return "NO_MATCH"
  end if
  if matchCount > 1 then
    return "AMBIGUOUS_MATCH"
  end if
  if sendResult is not true then
    return "SEND_FAILED"
  end if
  return "SENT"
end run
`;

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  return Number.parseInt(trimmed, 10);
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
}

export function formatMailHeaderRows(rawOutput: string): string[] {
  return splitDelimitedRecords(rawOutput).map((record) => {
    const [rawSubject = '', rawSender = '', rawDate = '', rawStatus = 'read'] =
      record.split(FIELD_SEPARATOR);
    const subject = sanitizeSingleLine(rawSubject) || '(No Subject)';
    const sender = sanitizeSingleLine(rawSender) || '(Unknown Sender)';
    const dateStr = sanitizeSingleLine(rawDate);
    const badge = rawStatus.trim() === 'unread' ? '[UNREAD]' : '[read]';
    const datePart = dateStr ? ` (${dateStr})` : '';
    return `${badge} ${subject} — From: ${sender}${datePart}`;
  });
}

export function registerMailReadTools(
  server: McpServer,
  runner: CommandRunner,
  config: ServerConfig
): void {
  const queryTimeoutMs = Math.max(config.defaultTimeoutMs, MAIL_QUERY_MIN_TIMEOUT_MS);
  server.registerTool(
    'mail_get_accounts',
    {
      title: 'List Mail Accounts',
      description: 'Get list of all configured Mail account names',
      annotations: readOnlyAnnotations('List Mail Accounts'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(MAIL_ACCOUNTS_SCRIPT, [], {
          appName: 'Mail',
        });
        const accounts = splitDelimitedRecords(stdout);
        if (accounts.length === 0) {
          return okText('No Mail accounts found');
        }
        return okText(`Mail accounts (${accounts.length}):\n${accounts.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting Mail accounts');
      }
    }
  );

  server.registerTool(
    'mail_get_inbox_count',
    {
      title: 'Get Unread Inbox Count',
      description: 'Get unread message count in Mail inbox',
      annotations: readOnlyAnnotations('Get Unread Inbox Count'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(MAIL_UNREAD_COUNT_SCRIPT, [], {
          appName: 'Mail',
        });
        const count = parseNonNegativeInt(stdout);
        if (count === null) {
          return errText(`Unexpected unread inbox count from Mail: "${stdout.trim()}"`);
        }
        return okText(`Unread messages in inbox: ${count}`);
      } catch (error) {
        return handleToolError(error, 'Error getting Mail inbox unread count');
      }
    }
  );

  server.registerTool(
    'mail_get_total_inbox_count',
    {
      title: 'Get Total Inbox Count',
      description: 'Get total message count in Mail inbox',
      annotations: readOnlyAnnotations('Get Total Inbox Count'),
    },
    async () => {
      try {
        const { stdout } = await runner.runAppleScript(MAIL_TOTAL_COUNT_SCRIPT, [], {
          appName: 'Mail',
        });
        const count = parseNonNegativeInt(stdout);
        if (count === null) {
          return errText(`Unexpected total inbox count from Mail: "${stdout.trim()}"`);
        }
        return okText(`Total messages in inbox: ${count}`);
      } catch (error) {
        return handleToolError(error, 'Error getting Mail total inbox count');
      }
    }
  );

  server.registerTool(
    'mail_get_recent_messages',
    {
      title: 'Get Recent Inbox Messages',
      description: 'List recent email message headers (subject, sender, date, read status) from Apple Mail inbox',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum number of messages to return (default: 10, max: 50)'),
        unread_only: z
          .boolean()
          .optional()
          .describe('If true, return only unread inbox messages (default: false)'),
      }),
      annotations: readOnlyAnnotations('Get Recent Inbox Messages'),
    },
    async ({ limit = 10, unread_only = false }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          MAIL_RECENT_MESSAGES_SCRIPT,
          [String(limit), unread_only ? '1' : '0', String(MAIL_SCAN_WINDOW)],
          { appName: 'Mail', timeoutMs: queryTimeoutMs }
        );
        const messages = formatMailHeaderRows(stdout);
        if (messages.length === 0) {
          return okText(
            unread_only ? 'No unread messages found in Mail inbox' : 'No messages found in Mail inbox'
          );
        }
        const label = unread_only ? 'Unread Inbox Messages' : 'Recent Inbox Messages';
        return okText(`${label} (${messages.length}):\n${messages.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error getting recent Mail messages');
      }
    }
  );

  server.registerTool(
    'mail_search_messages',
    {
      title: 'Search Inbox Messages',
      description:
        'Search the most recent 200 Apple Mail inbox messages by subject or sender and return matching headers',
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .describe('Text to search for in inbox message subjects or senders'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum number of matching messages to return (default: 10, max: 50)'),
      }),
      annotations: readOnlyAnnotations('Search Inbox Messages'),
    },
    async ({ query, limit = 10 }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          MAIL_SEARCH_MESSAGES_SCRIPT,
          [query, String(limit), String(MAIL_SCAN_WINDOW)],
          { appName: 'Mail', timeoutMs: queryTimeoutMs }
        );
        const messages = formatMailHeaderRows(stdout);
        if (messages.length === 0) {
          return okText(`No inbox messages found matching "${query}"`);
        }
        return okText(`Inbox messages matching "${query}" (${messages.length}):\n${messages.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error searching Mail messages');
      }
    }
  );
}

export function registerMailWriteTools(
  server: McpServer,
  runner: CommandRunner,
  config: ServerConfig
): void {
  server.registerTool(
    'mail_create_message',
    {
      title: 'Create Mail Draft',
      description: 'Create a visible email draft in Apple Mail (does not send it)',
      inputSchema: z.object({
        to: z.string().trim().email().max(320).describe('Recipient email address'),
        subject: z.string().trim().min(1).max(500).describe('Email subject'),
        body: z.string().min(1).max(100_000).describe('Email body content'),
        cc: z.string().trim().email().max(320).optional().describe('Optional CC email address'),
      }),
      annotations: localWriteAnnotations('Create Mail Draft'),
    },
    async ({ to, subject, body, cc = '' }) => {
      try {
        const { stdout } = await runner.runAppleScript(
          MAIL_CREATE_DRAFT_SCRIPT,
          [to, subject, body, cc],
          { appName: 'Mail' }
        );
        return okText(stdout.trim() || `Draft created (not sent) - Subject: ${subject}, To: ${to}`);
      } catch (error) {
        return handleToolError(error, 'Error creating Mail draft');
      }
    }
  );

  server.registerTool(
    'mail_send_message',
    {
      title: 'Send Verified Mail Draft',
      description:
        'Send a single matching open Apple Mail draft ONLY when MCP_MAC_ALLOW_SEND_MAIL=true AND exact subject, sole To recipient, optional CC, and zero BCC all match',
      inputSchema: z.object({
        expected_to: z
          .string()
          .trim()
          .email()
          .max(320)
          .describe('Expected sole To recipient email address to verify against the open draft'),
        expected_subject: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('Expected exact case-sensitive subject line to verify against the open draft'),
        expected_cc: z
          .string()
          .trim()
          .email()
          .max(320)
          .optional()
          .describe('Expected sole CC recipient email address (omit when the draft has no CC)'),
      }),
      annotations: externalActionAnnotations('Send Verified Mail Draft'),
    },
    async ({ expected_to, expected_subject, expected_cc = '' }) => {
      if (!config.allowSendMail) {
        return errText(
          'Sending email is disabled by safety lock. To enable it, set MCP_MAC_ALLOW_SEND_MAIL=true in your MCP server configuration and restart your AI client. You can still use mail_create_message to prepare drafts safely.'
        );
      }

      try {
        const { stdout } = await runner.runAppleScript(
          MAIL_SEND_VERIFIED_SCRIPT,
          [expected_to, expected_subject, expected_cc],
          { appName: 'Mail' }
        );
        const status = stdout.trim();
        if (status === 'NO_DRAFTS') {
          return errText('No open outgoing Mail drafts found to send.');
        }
        if (status === 'NO_MATCH') {
          return errText(
            `Refused to send: no open Mail draft matched exact Subject "${expected_subject}", sole To "${expected_to}", ${expected_cc ? `sole CC "${expected_cc}"` : 'no CC'}, and no BCC.`
          );
        }
        if (status === 'AMBIGUOUS_MATCH') {
          return errText(
            `Refused to send: more than one open Mail draft matched To "${expected_to}" and Subject "${expected_subject}". Close the duplicate draft in Mail and try again.`
          );
        }
        if (status === 'SEND_FAILED') {
          return errText(
            `Mail refused or failed to send the message to ${expected_to}. Check the open draft in Apple Mail.`
          );
        }
        if (status === 'SENT') {
          return okText(`Message sent to ${expected_to} (Subject: "${expected_subject}").`);
        }
        return errText(`Unexpected response from Mail when sending: "${status}"`);
      } catch (error) {
        return handleToolError(error, 'Error sending Mail draft');
      }
    }
  );
}
