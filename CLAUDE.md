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
- **`cli.js`**: finds and runs a CLI, time limit, keep-awake helper. A tool is installed only if `--version` works.
- **`output.js`**: turns the structured output of a CLI into log text, final answer, tokens and session id.
- **`sessions.js`**: past CLI sessions, recent projects, and the project history added before the prompt.
- **`github.js`**: every push, pull request and check. The only module that calls `gh`.
- **`folders.js`**: read-only folder lists for the picker. Folder names only.
- **`scheduler.js`**: every Task Scheduler call.
- **`runner.js`**: one run of one task.
- **`awake.js`**: detached helper that keeps the computer awake before a start of a task with `stayAwake`, and its file in the Startup folder.
- **`app.js`**: HTTP API, migration from older versions.
- **`index.html`**, **`page.css`**, **`page.js`**, **`picker.js`**: single-page UI, no build step. `tools/make-icon.js` writes `icon.ico`.

## Behaviour to preserve

- The prompt is executed directly in one CLI call and always goes through stdin, never the command line.
- Runs happen in a worktree on a separate branch. Never commit to the user's branch or touch their checkout.
- Only after the runner stopped a CLI itself and ended all that carries the mark of the run does it remove the worktree's `index.lock` before committing. It ends no other process.
- Remove worktrees only through `removeWorktree`. It drops links first, because `git worktree remove` deletes the files behind a junction.
- Worktrees live outside the app folder (`%LOCALAPPDATA%\claude-scheduler\worktrees`), or the agent would also read this CLAUDE.md.
- Never delete a worktree whose content is not fully in its branch: uncommitted files, nested repositories, or a branch the agent switched to. Keep it and warn.
- Locks are named pipes (`acquireLock`), so they vanish with their process. A run holds its task lock from start to finish; the server takes the same lock before it changes, resets or deletes a task.
- `done` becomes true only after a successful scheduled run. Manual test runs change neither `done` nor the retry branch, and never write to the task's fixed branch: they start a new branch from it.
- Retry tasks are separate scheduled tasks named `<task>-retry<attempt>`. One is booked before the run starts, in case the computer shuts down. Its date is kept in `safetyRetryAt` and shown only if the run is interrupted.
- `<task>-retry-watch` starts the runner every 10 minutes while a run lasts (`--watch`). It acts only with the task lock free and the run interrupted, and then continues it. It is booked only by a VBS that sets `CLAUDE_SCHEDULER_WATCH`.
- A start that does nothing writes no state, so the VBS leaves the exit record of the run before it.
- An interrupted run is added to the history by `readState`. Pass `held: true` when you hold the task lock.
- What is known about a run that just ended: `state/<id>.alive` (signs of life) and `state/<id>.exit` (exit code, written by the VBS, which outlives the runner), and `state/<id>.blocked` (why a watch could not continue it). Each names its run; never read one for another. The page names no cause beyond them.
- A run with `usageLimit` has no step limit and may take 290 minutes. It did not run when it starts at or above the limit and is stopped or refused by it, or meets the CLI's usage limit without changing anything (outside git, without using a tool): it is not done and uses no attempt; a one-time task is booked again after 5 hours (5-hour limit) or 24 hours (weekly), a repeating task waits for its next date, and a manual run books nothing. A run that did work and then reaches the limit, or that time, is a success with a warning: never book a retry for it.
- The waits for the task and project locks share one budget (`waitBudgetMs`), so that with the longest run they fit the scheduler limit. A scheduled run that finds its project busy is postponed: not done, no attempt used, no history entry.
- The first entry of `permissions` in `TOOLS` is the default, and tasks without the field use it.
- `StartBoundary` must have no UTC offset, or runs shift by an hour when the clocks change.
- The VBS file must stay UTF-16LE with BOM, or paths with accents break.
- API requests need a local `Host`; writes, and reads that open a folder or start programs (`TOKEN_ROUTES`), also need the page token (`X-Scheduler-Token`).
- The page has no inline scripts or styles; its security policy blocks them.
- Only `github.js` pushes: the run's own branch, after a successful run or when the user asks. Never force, never merge.
- At the end of a run: save the result, then change the schedule, then publish. Ending at any point may leave one start too many, never a promised retry that Windows lacks. A problem with the log, the schedule or publishing never changes the result.
- `existing` in a run holds the commits of its branch that were in the repository before it (`takeSnapshot`, `commitsFromBefore`). Publishing asks before it sends any that are not on GitHub. If they cannot be worked out, it asks.
- Run git, gh and version checks through `runProgram`. It also ends what a hanging hook started, and never kills a program that has already ended.
- Missing `github`, `context` or `stayAwake` in a task means off.
- Keeping the computer awake never changes power plans, and its failure never affects saving or running a task. `createApp` and `runTask` start nothing unless `startAwake` is passed, so tests cannot.
- The Startup file exists only while a task needs the helper, and only `syncStartup` writes it, in the folder it is given. Tests pass a temporary one (`CLAUDE_SCHEDULER_STARTUP` for a spawned app), never the real one.
- Never put the prompt, task name, local paths or log in a commit, branch or pull request.
- Resume sessions only by forking.
- One server per data folder (`main` holds a lock). Saving a task sends the `revision` that the form showed, and an older one is refused.
- When a task is saved: book it in Windows, store it, reset its state, then remove its old retries.
- Never use `fs.rmSync`: for a path with accents, some versions of Node delete nothing and report nothing. Use `removeFile`, or `fs.promises.rm` for a folder.
- Local data (`tasks.json`, `state/`, `logs/`, `*.vbs`, `settings.json`) is git-ignored. The repository is public.

## Testing

Tests use real temporary git repositories, `test/helpers/fake-cli.js` and a fake `gh`; they must not depend on the tools or accounts of the computer. `npm test` needs Node 22 or later. Write the failing test first. Changes to PowerShell or VBS rendering also need `npm run test:e2e`. GitHub runs `npm test` on every pull request (`.github/workflows/ci.yml`).
