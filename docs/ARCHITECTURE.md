# mcp-mac Architecture

**Updated:** 2026-12-04  
**Stack:** TypeScript 5, Node.js `>=20` (ESM / `NodeNext`), `@modelcontextprotocol/server` v2, `zod` v4, `rrule`.

---

## High-Level Overview

```
MCP Client (Claude Desktop, Cursor, Antigravity, etc.)
    │  JSON-RPC over local stdio
    ▼
src/index.ts          (thin stdio entry point via serveStdio + SIGINT/SIGTERM cleanup)
    │
    ▼
src/server.ts         (createServer(runner, config) factory — 30 tools across 9 modules)
    │
    ▼
src/tools/*.ts        (Zod input validation + MCP safety annotations + output formatting)
    │
    ▼
src/runner.ts         (CommandRunner interface -> MacCommandRunner using execFile ONLY)
    │
    ├─► /usr/bin/osascript  (-e <script> -- ...argv)  ──► Finder, Mail, Contacts, Reminders, Notes, TextEdit, Calendar
    └─► /usr/bin/shortcuts  (...argv)                 ──► Apple Shortcuts / App Intents
```

---

## Project Layout

```
mcp-mac/
├── src/
│   ├── index.ts           # Executable stdio entry point (dist/index.js)
│   ├── server.ts          # McpServer factory registering all 30 tools
│   ├── runner.ts          # CommandRunner interface + execFile-only MacCommandRunner
│   ├── config.ts          # Opt-in safety flags & timeout clamping
│   ├── tool-helpers.ts    # MCP annotation presets, okText/errText (isError: true), record splitting
│   ├── date-utils.ts      # Strict calendar date/time parsing & validation
│   ├── calendar-recurrence.ts # RFC 5545 RRULE expansion, excluded dates & chronological sorting
│   └── tools/
│       ├── finder.ts      # 2 read-only tools + 1 UI reveal tool (POSIX paths, Recents-safe)
│       ├── mail.ts        # 5 read-only + 1 draft + 1 opt-in verified send
│       ├── contacts.ts    # 2 read-only tools (+ exported fetchContactInfo helper)
│       ├── reminders.ts   # 2 read-only + 1 create + 1 exact-match complete
│       ├── notes.ts       # 4 read-only (list/search/read, skips locked/deleted) + 1 HTML-escaped create
│       ├── textedit.ts    # 1 read-only (non-launching) + 1 create (+ exported helper)
│       ├── calendar.ts    # 3 read-only + 1 writable-calendar create
│       ├── workflow.ts    # 1 composite tool reusing Contacts + TextEdit helpers
│       └── shortcuts.ts   # 1 read-only list + 1 opt-in locked run
├── scripts/
│   ├── check-safety.mjs   # Static safety guard (blocks shell exec in src/ and child_process in tests)
│   └── smoke-ro.ts        # Strictly read-only live check (make smoke-ro)
├── tests/
│   ├── slice1-runner-and-server.test.ts
│   ├── slice2-readonly-tools.test.ts
│   ├── slice3-write-tools.test.ts
│   ├── slice4-shortcuts.test.ts
│   ├── slice6-v003-read-superpowers.test.ts
│   ├── slice7-v22-follow-through.test.ts
│   ├── slice8-v23-calendar-recurrence.test.ts
│   └── run_tool.ts        # Manual single-tool CLI helper
├── Makefile               # Canonical commands: test, check, dev, smoke-ro
└── docs/                  # Architecture and historical AppleScript lessons
```

---

## Security & macOS 27 Design Principles

1. **Zero Shell Execution:** `src/runner.ts` is the sole module permitted to import `node:child_process`, and it uses `execFile` exclusively against absolute system paths (`/usr/bin/osascript`, `/usr/bin/shortcuts`). `scripts/check-safety.mjs` (run by `make check`) mechanically blocks `exec`, `execSync`, `execFileSync`, `spawn`, `fork`, default/namespace imports, and `shell: true`.
2. **Safe Argument & Output Boundaries:**
   - All user/AI parameters pass as raw OS `argv` entries (and NUL bytes `\0` are rejected uniformly in `src/runner.ts`).
   - AppleScript scripts never place `character id 30`/`31`, `current date`, or `POSIX path of` inside `tell application` blocks (preventing `.sdef` dictionary collisions and `-10004` privilege bounces).
   - List outputs join with ASCII Record Separator (`\u001E`) and Field Separator (`\u001F`) outside `tell` blocks so commas and newlines in user data never corrupt parsing, and external email headers are sanitized against control characters before joining.
   - `shortcuts_run` rejects leading-dash flag injection, passes `<name>` before variadic `--input-path -`, closes child stdin with an `EPIPE` error listener, and omits non-text binary stdout.
3. **Opt-In Locks on High-Risk Actions:**
   - `mail_send_message` is disabled unless `MCP_MAC_ALLOW_SEND_MAIL=true`, verifies exact case-sensitive subject, sole To recipient, expected CC (or zero CC), zero BCC, refuses duplicate drafts, and checks Mail's boolean `send` return value.
   - `shortcuts_run` is disabled unless `MCP_MAC_ALLOW_RUN_SHORTCUTS=true`.
4. **Zero Full Disk Access & Honest Error Signaling:**
   - `mcp-mac` never reads app databases directly on disk and never wakes closed apps unnecessarily.
   - Every failure returns MCP `isError: true`, translating `-1743` Automation denials, Shortcuts privacy denials, timeouts, and buffer limits into plain-English guidance.

---

## Testing Strategy

- **Automated (`make test`):** Runs Node's built-in `node:test` over MCP SDK v2's `InMemoryTransport` with injected `CommandRunner` fixtures and `MCP_MAC_DISABLE_LIVE_OS=1` (enforced inside both `MacCommandRunner` and `defaultExecFile`). Tests never touch real macOS apps.
- **Static & Build (`make check`):** Runs `tsc --noEmit`, `tsc && chmod +x dist/index.js`, and `scripts/check-safety.mjs`.
- **Manual Live Verification (`make smoke-ro`):** Spawns the built `dist/index.js` over stdio and invokes only tools whose live MCP metadata declares `readOnlyHint: true`.
