# mcp-mac

**Local-only macOS Model Context Protocol (MCP) server for Apple apps and Apple Shortcuts.**

> **Caution — Built with AI, Use Carefully:**
> This is a personal learning project developed with AI. It connects AI assistants directly to your real macOS apps (Mail, Contacts, Notes, Reminders, Calendar, TextEdit, Finder, and Shortcuts). **Only use it with trusted AI clients, review every automation request before approving, and use at your own risk.**

`mcp-mac` itself makes zero network calls. *(Note: tool outputs are returned to your connected AI client, which may send them to a cloud AI provider; iCloud syncs new notes/reminders/events/drafts if enabled on your Mac; and unlocking Send Email or Run Shortcut allows those apps to perform network actions.)*

> **macOS 27 note:** Apple ships built-in MCP servers for **Xcode** and **Safari**, so `mcp-mac` focuses only on your personal productivity apps and Apple Shortcuts.

---

## Tools (30 total)

Every tool declares MCP safety annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`).

- **Read-Only (20):**
  - **Finder:** `finder_get_selection`, `finder_get_current_folder`
  - **Mail:** `mail_get_accounts`, `mail_get_inbox_count`, `mail_get_total_inbox_count`, `mail_get_recent_messages`, `mail_search_messages`
  - **Contacts:** `contacts_search_people`, `contacts_get_person_info`
  - **Reminders:** `reminders_get_lists`, `reminders_get_incomplete_reminders`
  - **Notes:** `notes_get_folders`, `notes_get_recent_notes`, `notes_search_notes`, `notes_get_note`
  - **TextEdit:** `textedit_get_documents`
  - **Calendar:** `calendar_get_calendars`, `calendar_get_today_events`, `calendar_get_upcoming_events` *(expands recurring series and skips cancelled dates)*
  - **Shortcuts:** `shortcuts_list`
- **Local Create / Update / UI Actions (8):** `notes_create_note`, `reminders_create_reminder`, `reminders_complete_reminder`, `calendar_create_event`, `textedit_create_document`, `mail_create_message` *(opens a draft; never sends)*, `workflow_contact_to_textedit`, `finder_reveal_file` *(highlights an existing file/folder in Finder; activates Finder without changing files)*
- **Opt-In Locked (2 — disabled by default):**
  - `mail_send_message` — requires `MCP_MAC_ALLOW_SEND_MAIL=true` **and** an exact single-draft match (subject, sole To, optional CC, zero BCC).
  - `shortcuts_run` — requires `MCP_MAC_ALLOW_RUN_SHORTCUTS=true`.

---

## Quick Start

**Requires:** macOS (tested on macOS 27 Golden Gate) and Node.js `>= 20`.

```bash
npm install
make check      # type-check, build dist/index.js, and run safety guards
make test       # run zero-touch tests (never touches your real Mac apps)
make smoke-ro   # optional: strictly read-only live check on your Mac
```

### MCP Client Config (Claude Desktop, Cursor, Antigravity, etc.)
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
*(Optional: set `MCP_MAC_TIMEOUT_MS` between `1000` and `120000`; default `15000`.)*

---

## macOS 27 Privacy & Permissions

macOS 27 enforces strict per-app privacy controls for AI and command-line tools:
- **No Full Disk Access or Accessibility required by `mcp-mac`:** It never reads app databases directly on disk or simulates clicks/keystrokes — it only uses per-app Automation and Apple Shortcuts.
- **Per-app Automation consent:** macOS prompts you individually the first time your AI client/Terminal accesses an app (and may re-prompt if you choose "Ask Every Time"). Manage anytime in **System Settings → Privacy & Security → Automation**.
- **Apple Shortcuts consent:** Each shortcut manages its own privacy settings in **Shortcuts app → select shortcut → Info (i) → Privacy** and may show an interactive "Allow" dialog.
- **No silent hangs:** Every call enforces a timeout and returns a plain-English error if macOS blocks access (`-1743`/`-1744`) or waits on a permission popup.

---

## Documentation
- [Architecture](docs/ARCHITECTURE.md) — Modular layout, zero-shell execution, and testing model
- [Historical Technical Lessons (v0.0.1)](docs/LESSONS-LEARNED.md) — Early AppleScript notes

## Disclaimer

This software is provided "as is," without warranty of any kind, express or implied, including but not limited to the warranties of merchantability, fitness for a particular purpose and non-infringement. The entire risk as to the quality and performance of the program is with you. In no event shall the author or copyright holders be liable for any claim, damages, or other liability, whether in an action of contract, tort or otherwise, arising from, out of or in connection with the software or the use or other dealings in the software. You assume all responsibility for the use of this software on your system, and you are accountable for any actions or consequences that arise from its use.

## License

Licensed under the [MIT License](LICENSE.md). Copyright (c) 2025 Sami Cokar.
