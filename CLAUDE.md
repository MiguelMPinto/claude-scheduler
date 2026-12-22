# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**Claude Scheduler** is a Windows-only local web app (Node.js/Express, vanilla JS) that schedules unattended AI CLI runs through Windows Task Scheduler.

## Commands

```bash
npm install
npm test             # Unit and integration tests, fake CLI, no scheduled tasks touched
npm run test:e2e     # Real Task Scheduler with a fake CLI; cleans up after itself
npm start            # Server on localhost:3000
.\launcher.bat       # Starts the server if needed and opens the browser
node --test --test-name-pattern "pattern" test/runner.test.js
```

`CLAUDE_SCHEDULER_PORT` and `CLAUDE_SCHEDULER_DATA` override the port and the data folder. Use them for manual checks so real tasks are not affected.

## Architecture

Flow: Task Scheduler -> `wscript //B run-claude-<id>.vbs` (hidden, returns the exit code) -> `node runner.js <id> --data <dir> [--retry]`.

- **`lib.js`**: validation, tool adapters (`TOOLS`), VBS and PowerShell rendering, result classification. No side effects.
- **`schedule.js`**: date logic shared by the page, the server and the tests. Local time only.
- **`store.js`**: `tasks.json` (written only by the server), `state/<id>.json` (run state), and locks. All writes are atomic.
- **`git.js`**: worktree creation, commit and removal.
- **`cli.js`**: finds and runs a CLI, time limit, keep-awake helper.
- **`scheduler.js`**: every Task Scheduler call.
- **`runner.js`**: one run of one task.
- **`app.js`**: HTTP API, migration from older versions.
- **`index.html`**: single-page UI, no build step.

## Behaviour to preserve

- The prompt is executed directly in one CLI call and always goes through stdin, never the command line.
- Runs happen in a worktree on a separate branch. Never commit to the user's branch or touch their checkout.
- Remove worktrees only through `removeWorktree`. It drops links first, because `git worktree remove` deletes the files behind a junction.
- Worktrees live outside the app folder (`%LOCALAPPDATA%\claude-scheduler\worktrees`), or the agent would also read this CLAUDE.md.
- Never delete a worktree whose content is not fully in its branch: uncommitted files, nested repositories, or a branch the agent switched to. Keep it and warn.
- Locks are named pipes (`acquireLock`), so they vanish with their process. A run holds its task lock from start to finish; the server takes the same lock before it changes, resets or deletes a task.
- `done` becomes true only after a successful scheduled run. Manual test runs change neither `done` nor the retry branch, and never write to the task's fixed branch: they start a new branch from it.
- Retry tasks are separate scheduled tasks named `<task>-retry<attempt>`. One is booked before the run starts, in case the computer shuts down. Its date is kept in `safetyRetryAt` and shown only if the run is interrupted.
- An interrupted run is added to the history by `readState`. Pass `held: true` when you hold the task lock.
- `StartBoundary` must have no UTC offset, or runs shift by an hour when the clocks change.
- The VBS file must stay UTF-16LE with BOM, or paths with accents break.
- API requests need a local `Host`; writes also need the page token (`X-Scheduler-Token`).
- Local data (`tasks.json`, `state/`, `logs/`, `*.vbs`, `settings.json`) is git-ignored. The repository is public.

## Testing

Tests use real temporary git repositories and `test/helpers/fake-cli.js`. Write the failing test first. Changes to PowerShell or VBS rendering also need `npm run test:e2e`.
