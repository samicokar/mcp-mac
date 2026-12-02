# mcp-mac

**Local-only macOS Model Context Protocol (MCP) server for Apple apps and Apple Shortcuts.**

`mcp-mac` connects trusted AI assistants (Claude Desktop, Cursor, Antigravity, or any `stdio` MCP client) to 7 built-in macOS apps (**Finder, Mail, Contacts, Reminders, Notes, TextEdit, Calendar**) plus **Apple Shortcuts** — with zero shell execution, honest MCP safety annotations, opt-in safety locks on high-risk actions, and zero Full Disk Access required.

> **Note for macOS 27 (Golden Gate):** Apple ships its own built-in MCP servers for **Xcode** and **Safari**, so `mcp-mac` focuses strictly on your personal Apple productivity apps and Apple Shortcuts.

---

## Available Tools (25 total)

### Read-Only Tools (17) — `readOnlyHint: true`
| App | Tool | What it does |
|---|---|---|
| **Finder** | `finder_get_selection` | Lists currently selected files/folders in Finder |
| **Finder** | `finder_get_current_folder` | Returns the POSIX path of the frontmost Finder folder |
| **Mail** | `mail_get_accounts` | Lists configured Mail account names |
| **Mail** | `mail_get_inbox_count` | Returns unread message count in Mail inbox |
| **Mail** | `mail_get_total_inbox_count` | Returns total message count in Mail inbox |
| **Contacts** | `contacts_search_people` | Searches Contacts by name |
| **Contacts** | `contacts_get_person_info` | Gets emails, phones, company, and job title for a person |
| **Reminders** | `reminders_get_lists` | Lists all reminder lists with counts |
| **Reminders** | `reminders_get_incomplete_reminders` | Lists incomplete reminders across all lists (default limit: 10) |
| **Notes** | `notes_get_folders` | Lists all Notes folders with note counts |
| **Notes** | `notes_get_recent_notes` | Lists recently modified notes (skips Recently Deleted) |
| **Notes** | `notes_search_notes` | Searches notes by title and body (skips Recently Deleted and locked bodies) |
| **TextEdit** | `textedit_get_documents` | Lists open TextEdit documents (does not launch TextEdit if closed) |
| **Calendar** | `calendar_get_calendars` | Lists all calendars with event counts |
| **Calendar** | `calendar_get_today_events` | Lists today's events across all calendars *(see note below)* |
| **Calendar** | `calendar_get_upcoming_events` | Lists upcoming events for the next N days *(see note below)* |
| **Shortcuts** | `shortcuts_list` | Lists Apple Shortcuts or shortcut folders |

*Calendar note:* AppleScript Calendar queries do not expand recurring series that started before the requested window.

### Local Create / Draft Tools (6) — `readOnlyHint: false`, `destructiveHint: false`
| App | Tool | What it does |
|---|---|---|
| **Notes** | `notes_create_note` | Creates a new note (uses your default folder if omitted) |
| **Reminders** | `reminders_create_reminder` | Creates a reminder with optional all-day due date (`YYYY-MM-DD`) |
| **Calendar** | `calendar_create_event` | Creates a calendar event in a writable calendar (`YYYY-MM-DD HH:MM`) |
| **TextEdit** | `textedit_create_document` | Creates a new TextEdit document |
| **Mail** | `mail_create_message` | Opens a visible email draft in Apple Mail (**does not send**) |
| **Workflow** | `workflow_contact_to_textedit` | Looks up a contact and formats it into a new TextEdit document |

### Opt-In Locked Action Tools (2) — `destructiveHint: true`, `openWorldHint: true`
Both tools are **disabled by default** and refuse to run unless you explicitly turn them on in your MCP client config:

| Tool | Required Env Flag | Extra Safety Guard |
|---|---|---|
| `mail_send_message` | `MCP_MAC_ALLOW_SEND_MAIL=true` | Only sends if **exactly one** open Mail draft matches exact case-sensitive `expected_subject`, sole `expected_to`, optional `expected_cc`, and zero BCC. |
| `shortcuts_run` | `MCP_MAC_ALLOW_RUN_SHORTCUTS=true` | Runs only the named shortcut; blocks flag injection and binary output corruption. |

---

## Quick Start

### Prerequisites
- **macOS** (tested on macOS 27 Golden Gate)
- **Node.js `>= 20`**

### Install & Build
```bash
npm install
make check
make test
```

- `make check` runs TypeScript type checking, builds `dist/index.js`, and verifies static safety rules (no shell `exec` in `src/`, no OS calls in tests).
- `make test` runs all automated tests against **zero-touch fixtures** — it never touches your real Mail, Contacts, Finder, Notes, Reminders, Calendar, or Shortcuts.
- `make smoke-ro` (optional, run manually by you) connects to the built server and runs a **strictly read-only** live check against your Mac apps.

---

## Connect to an MCP Client

Add `mcp-mac` to your MCP client's server configuration (Claude Desktop, Cursor, Antigravity, etc.):

```json
{
  "mcpServers": {
    "mcp-mac": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-mac/dist/index.js"],
      "env": {
        "MCP_MAC_ALLOW_SEND_MAIL": "false",
        "MCP_MAC_ALLOW_RUN_SHORTCUTS": "false"
      }
    }
  }
}
```

Optional environment variables:
- `MCP_MAC_ALLOW_SEND_MAIL="true"` — unlocks `mail_send_message` (default: disabled).
- `MCP_MAC_ALLOW_RUN_SHORTCUTS="true"` — unlocks `shortcuts_run` (default: disabled).
- `MCP_MAC_TIMEOUT_MS="30000"` — default timeout in milliseconds (`1000`–`120000`, default `15000`).

---

## macOS 27 Privacy & Permissions Guide

- **Full Disk Access is NOT required.** Do not grant Full Disk Access to `mcp-mac`.
- **Per-app Automation permissions:** The first time you ask an AI to use an app (for example, Mail or Calendar), macOS will prompt you to allow your AI client or Terminal to control that single app. You can review or revoke access anytime in **System Settings → Privacy & Security → Automation**.
- **Apple Shortcuts permissions:** Individual shortcuts manage their own permissions inside the **Shortcuts app → select shortcut → Info (i) → Privacy**.
- **If a popup is waiting:** Every tool has a built-in timeout and returns a plain-English explanation if macOS denies access (`-1743`) or waits on an approval prompt.

---

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — System design, security boundaries, and testing model
- [Historical AppleScript Lessons](docs/LESSONS-LEARNED.md) — Early AppleScript findings

## License

Licensed under the [MIT License](LICENSE.md). Copyright (c) Sami Cokar, 2025.
