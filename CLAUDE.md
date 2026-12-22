# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**Claude Scheduler** — a Windows desktop app (Node.js/Express + vanilla JS) for scheduling Claude Code automation tasks via Windows Task Scheduler. The goal is to run Claude Code during off-peak hours to avoid consuming interactive rate-limit windows.

## Commands

```bash
npm install          # Install Express (only external dependency)
npm test             # Run unit tests (node:test, 21 tests in test/lib.test.js)
npm start            # Start Express server on localhost:3000
node playwright-deploy-test.mjs   # End-to-end smoke test (browser automation)
.\launcher.bat       # Production entry point: starts server + opens browser
```

To run a single test, use the built-in filter:
```bash
node --test --test-name-pattern "pattern" test/lib.test.js
```

## Architecture

The app has two layers with a clean separation:

**`lib.js`** — pure functions only (no I/O, fully unit-tested):
- `validateTaskInput(task)` — validates all task fields before deploy
- `renderRunClaudeBat(task)` — generates the two-phase `.bat` script
- `renderRunClaudeVbs(task)` — generates the VBS silent-execution wrapper
- `renderPowerShellTaskScript(task)` — generates PowerShell to register Windows Task Scheduler entry
- `DEFAULT_PROMPT` — the default two-phase automation prompt template

**`app.js`** — Express server with all I/O:
- Reads/writes `tasks.json` (task state, no database)
- Spawns PowerShell for: Task Scheduler registration, folder picker, file operations
- Streams deploy progress via SSE (`text/event-stream`)
- Helper pattern: `beginSse()` / `sendSse()` / `endSse()`

**`index.html`** — single-page UI, vanilla JS, no build step. Dark terminal aesthetic. Two-column layout: task editor + console (left), task list + agenda + calendar (right).

## Key Behaviors

**Deploy flow** (POST `/api/tasks` or PUT `/api/tasks/:id`):
1. Validate input via `lib.js`
2. Write `prompt-<id>.txt`, `run-claude-<id>.bat`, `run-claude-<id>.vbs`
3. Execute PowerShell to register/update the Task Scheduler entry
4. Stream status lines back to UI via SSE

**Two-phase execution** (what runs inside each scheduled task):
- Phase 1 (PLAN): Claude analyzes project, writes `.automation/PLAN.md` — stops before any code changes. Runs with `--dangerously-skip-permissions` to execute fully unattended.
- Phase 2 (EXECUTE): Claude reads the plan, implements it with `--dangerously-skip-permissions --permission-mode acceptEdits`
- Phase 2 is skipped if `PLAN.md` wasn't produced by Phase 1

**Days configuration**:
- Empty (no days selected): runs once on the next day at trigger time, does not repeat
- "Every Day": runs daily at trigger time
- Specific weekdays: runs weekly on selected days at trigger time

**Model selection**:
- Opus 4.7 (most capable, slowest)
- Sonnet 4.6 (default, balanced)
- Haiku 4.5 (fastest, lower capability)
Each task can use a different model, passed via `--model` flag to all Claude CLI invocations.

**Task state** lives in `tasks.json` (array of task objects). On startup, if only the legacy `config.json` exists, it is migrated automatically to `tasks.json`.

**Claude binary resolution** in `.bat` scripts: checks `%USERPROFILE%\.local\bin\claude.exe` first, then falls back to `where claude`.

## Windows-Specific Notes

- **VBS wrapper** (`run-claude-<id>.vbs`) is required for silent execution in Task Scheduler (hidden window).
- **Task Scheduler settings**: daily or weekly trigger, 1-hour execution limit, `IgnoreNew` on overlap, `WakeToRun` enabled.
- **Folder picker** uses PowerShell's `System.Windows.Forms.FolderBrowserDialog` — only works on Windows.
- All generated files (`*.bat`, `*.vbs`, `prompt-*.txt`, `tasks.json`, `config.json`, `logs/`) are git-ignored.

## Testing

Unit tests cover `lib.js` exclusively. All validation edge cases and all three render functions are tested. The end-to-end test (`playwright-deploy-test.mjs`) tries Playwright → Chrome CDP → HTTP fallback to automate the UI.

When modifying render functions in `lib.js`, the corresponding tests in `test/lib.test.js` must be updated — they assert on specific substrings in the generated output.
