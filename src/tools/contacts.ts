import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CommandRunner } from '../runner.js';
import {
  handleToolError,
  okText,
  readOnlyAnnotations,
  splitDelimitedRecords,
} from '../tool-helpers.js';

const CONTACTS_SEARCH_SCRIPT = `
on run argv
  set searchTerm to item 1 of argv
  set outList to {}
  tell application "Contacts"
    set allNames to name of every person
  end tell
  repeat with aName in allNames
    if aName is not missing value then
      set nameStr to (aName as text)
      if nameStr contains searchTerm then
        set end of outList to nameStr
      end if
    end if
  end repeat
  set AppleScript's text item delimiters to (character id 30)
  set outText to outList as text
  set AppleScript's text item delimiters to ""
  return outText
end run
`;

const CONTACTS_PERSON_INFO_SCRIPT = `
on run argv
  set personName to item 1 of argv
  set foundPerson to false
  set personFullName to ""
  set personOrg to ""
  set personJob to ""
  set emailList to {}
  set phoneList to {}
  tell application "Contacts"
    set matchingPeople to (every person whose name is personName)
    if (count of matchingPeople) > 0 then
      set foundPerson to true
      set thePerson to item 1 of matchingPeople
      set rawName to name of thePerson
      if rawName is not missing value then set personFullName to (rawName as text)
      set rawOrg to organization of thePerson
      if rawOrg is not missing value then set personOrg to (rawOrg as text)
      set rawJob to job title of thePerson
      if rawJob is not missing value then set personJob to (rawJob as text)

      repeat with anEmail in emails of thePerson
        set emailVal to value of anEmail
        if emailVal is not missing value then
          set emailLbl to label of anEmail
          if emailLbl is missing value then set emailLbl to "other"
          set end of emailList to ((emailVal as text) & " (" & (emailLbl as text) & ")")
        end if
      end repeat

      repeat with aPhone in phones of thePerson
        set phoneVal to value of aPhone
        if phoneVal is not missing value then
          set phoneLbl to label of aPhone
          if phoneLbl is missing value then set phoneLbl to "other"
          set end of phoneList to ((phoneVal as text) & " (" & (phoneLbl as text) & ")")
        end if
      end repeat
    end if
  end tell
  if not foundPerson then
    return ""
  end if
  set AppleScript's text item delimiters to linefeed
  set emailsText to emailList as text
  set phonesText to phoneList as text
  set AppleScript's text item delimiters to ""

  if emailsText is "" then set emailsText to "(none)"
  if phonesText is "" then set phonesText to "(none)"

  return "Name: " & personFullName & linefeed & "Company: " & personOrg & linefeed & "Job Title: " & personJob & linefeed & "Emails:" & linefeed & emailsText & linefeed & "Phones:" & linefeed & phonesText
end run
`;

export async function fetchContactInfo(
  runner: CommandRunner,
  personName: string
): Promise<string | null> {
  const { stdout } = await runner.runAppleScript(CONTACTS_PERSON_INFO_SCRIPT, [personName], {
    appName: 'Contacts',
  });
  const trimmed = stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function registerContactsReadTools(server: McpServer, runner: CommandRunner): void {
  server.registerTool(
    'contacts_search_people',
    {
      title: 'Search Contacts',
      description: 'Search for people by name in Contacts',
      inputSchema: z.object({
        search_term: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('Name or part of name to search for'),
      }),
      annotations: readOnlyAnnotations('Search Contacts'),
    },
    async ({ search_term }) => {
      try {
        const { stdout } = await runner.runAppleScript(CONTACTS_SEARCH_SCRIPT, [search_term], {
          appName: 'Contacts',
        });
        const names = splitDelimitedRecords(stdout);
        if (names.length === 0) {
          return okText(`No contacts found matching "${search_term}"`);
        }
        return okText(`Found ${names.length} contact(s) matching "${search_term}":\n${names.join('\n')}`);
      } catch (error) {
        return handleToolError(error, 'Error searching Contacts');
      }
    }
  );

  server.registerTool(
    'contacts_get_person_info',
    {
      title: 'Get Contact Details',
      description: 'Get detailed contact information for a specific person in Contacts',
      inputSchema: z.object({
        person_name: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('Full name of the person to look up'),
      }),
      annotations: readOnlyAnnotations('Get Contact Details'),
    },
    async ({ person_name }) => {
      try {
        const info = await fetchContactInfo(runner, person_name);
        if (!info) {
          return okText(`No contact found with name "${person_name}"`);
        }
        return okText(`Contact info for "${person_name}":\n${info}`);
      } catch (error) {
        return handleToolError(error, 'Error getting contact details');
      }
    }
  );
}
