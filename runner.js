'use strict';
const fs = require('fs');
const path = require('path');
const { buildToolArgs, buildPrompt, projectDirError, branchError, classifyResult, retryDelayMinutes, SCHEDULER_LIMIT_HOURS } = require('./lib');
const { isPending, lastOccurrence } = require('./schedule');
const { createStore, acquireLock } = require('./store');
const { createScheduler } = require('./scheduler');
const { inspectRepo, prepareWorktree, commitAll, removeWorktree, dropEmptyBranch } = require('./git');
const { resolveTool, runCli, keepAwake } = require('./cli');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MINUTE = 60000;
const RUN_TIMEOUT_MS = 60 * MINUTE;
const LOCK_WAIT_MS = 4 * 60 * MINUTE;

const MESSAGES = {
  auth: 'The CLI is not logged in. Log in again, then use Run Again.',
  quota: 'The usage limit was reached.',
  network: 'The CLI could not reach its service.',
  timeout: 'The run exceeded the time limit and was stopped.'
};

function stamp(date) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

function openLog(store, id, startedAt) {
  fs.mkdirSync(store.logsDir, { recursive: true });
  const name = `claude-auto-${id}_${stamp(startedAt)}.log`;
  const fd = fs.openSync(path.join(store.logsDir, name), 'a');
  return {
    name,
    raw: chunk => fs.writeSync(fd, chunk),
    line: text => fs.writeSync(fd, `[${new Date().toTimeString().slice(0, 8)}] ${text}\n`),
    close: () => fs.closeSync(fd)
  };
}

// Runs the agent in its own worktree, commits what it left, and never touches the user's checkout.
async function runIsolated(task, repo, branch, from, store, startedAt, log, execute) {
  const ownedRoot = store.worktreesDir();
  const dir = path.join(ownedRoot, `${task.id.slice(0, 8)}-${stamp(startedAt)}`);
  const { worktree, base } = await prepareWorktree({ top: repo.top, branch, from, dir, ownedRoot });
  log.line(`Branch: ${branch}`);
  log.line(`Worktree: ${worktree}`);
  const cwd = path.join(worktree, repo.prefix);
  let warning = null;
  let noChanges = false;
  try {
    // The project may be a subfolder that is not committed yet.
    fs.mkdirSync(cwd, { recursive: true });
    return { ...await execute(cwd), outcome: () => ({ warning, noChanges }) };
  } finally {
    try {
      if (await commitAll(worktree, branch, `Automated run: ${task.name}`)) log.line('Committed the remaining changes.');
      await removeWorktree(repo.top, worktree);
      noChanges = await dropEmptyBranch(repo.top, branch, base);
      if (noChanges) log.line('Nothing changed, so the new branch was removed.');
    } catch (e) {
      warning = `Worktree kept at ${worktree}: ${e.message}`;
      log.line(warning);
    }
  }
}

// Another run held the task for hours. Try again later instead of losing this turn.
async function postpone(task, store, scheduler, startedAt) {
  const log = openLog(store, task.id, startedAt);
  log.line('Another run of this task did not finish in time.');
  try {
    await scheduler.registerRetry(task, 0, new Date(Date.now() + 15 * MINUTE));
    log.line('Trying again in 15 minutes.');
  } catch (e) { log.line(`Booking the retry failed: ${e.message}`); }
  log.close();
}

async function runTask(id, options) {
  const { store, scheduler, manual = false, lockWaitMs = LOCK_WAIT_MS, lockPollMs } = options;
  const launchedAt = new Date();
  const task = store.readTasks().find(item => item.id === id);
  if (!task) return 2;
  // A test run may be in progress: a scheduled run waits for it, so that its turn is not lost.
  const release = await acquireLock(store.taskKey(id), { waitMs: manual ? 0 : lockWaitMs, pollMs: lockPollMs });
  if (!release) {
    if (!manual) await postpone(task, store, scheduler, launchedAt);
    return 3;
  }
  try { return await runLocked(id, options, launchedAt); } finally { await release(); }
}

async function runLocked(id, options, launchedAt) {
  const {
    store, scheduler, env = process.env, manual = false, retry = false, keepAwake: stayAwake = true,
    timeoutMs = RUN_TIMEOUT_MS, tickMs, lockWaitMs = LOCK_WAIT_MS, lockPollMs
  } = options;
  // Everything may have changed while waiting for the lock.
  const findTask = () => store.readTasks().find(item => item.id === id);
  const task = findTask();
  if (!task) return 2;
  const previous = store.readState(id, { held: true });
  if (!manual) {
    if (!isPending({ ...task, done: previous.done }) || (retry && previous.done)) return 0;
    // After a power cut Windows can start the missed run and its retry together. One is enough.
    const justRan = previous.trigger !== 'manual' && previous.finishedAt && new Date(previous.finishedAt) > launchedAt;
    if (justRan && (previous.status === 'succeeded' || previous.nextRetryAt)) return 0;
  }

  const startedAt = new Date();
  const log = openLog(store, id, startedAt);
  const attempts = manual ? previous.attempts : retry ? previous.attempts + 1 : 1;
  const trigger = manual ? 'manual' : retry ? 'retry' : 'schedule';
  const state = {
    ...previous, status: 'waiting', startedAt: startedAt.toISOString(), finishedAt: null,
    attempts, trigger, logFile: log.name, lastError: null, lastErrorKind: null, lastExitCode: null, warning: null, noChanges: false
  };
  if (!manual) Object.assign(state, { done: false, nextRetryAt: null, safetyRetryAt: null });
  const save = changes => store.writeState(id, Object.assign(state, changes));
  const background = async (what, action) => {
    try { await action(); return true; } catch (e) { log.line(`${what} failed: ${e.message}`); return false; }
  };
  save({});

  log.line(`Run started: ${startedAt.toString()} (${trigger}, attempt ${attempts})`);
  log.line(`Task: ${task.name}`);
  log.line(`Project: ${task.projectDir}`);
  if (trigger === 'schedule') {
    const planned = lastOccurrence(task, startedAt);
    const late = planned ? Math.round((startedAt - planned) / MINUTE) : 0;
    if (late > 5) log.line(`Missed its ${planned.toTimeString().slice(0, 5)} start; running ${late} minutes late.`);
  }

  const delay = manual ? null : retryDelayMinutes(attempts);
  let safetyRetry = false;
  if (delay !== null) {
    // If the computer shuts down mid-run nobody else would notice, so book a retry before starting.
    const fallback = new Date(Date.now() + SCHEDULER_LIMIT_HOURS * 60 * MINUTE);
    safetyRetry = await background('Booking the safety retry', () => scheduler.registerRetry(task, attempts, fallback));
    if (safetyRetry) save({ safetyRetryAt: fallback.toISOString() });
  }

  const execute = async (task, repo) => {
    save({ status: 'running' });
    let branch = '';
    if (repo) {
      const problem = branchError(task.branch);
      if (problem) throw new Error(problem);
      // Attempts of the same failed run continue on the branch it already started.
      // A test run always gets its own branch, which starts from the chosen one.
      const own = `auto/${task.id.slice(0, 8)}-${manual ? 'test-' : ''}${stamp(startedAt)}`;
      branch = manual ? own : task.branch || (retry && previous.branch) || own;
      if (branch.toLowerCase() === repo.current.toLowerCase()) throw new Error(`Branch ${branch} is checked out in the project`);
    }
    // A test run must not change the branch that the next attempt continues on.
    save(manual ? { lastBranch: branch } : { branch, lastBranch: branch });
    const file = resolveTool(task.tool, store.readSettings(), env);
    const start = cwd => {
      log.line(`Tool: ${task.tool} (${file})${task.model ? `, model ${task.model}` : ''}`);
      return runCli({
        file, args: buildToolArgs(task, branch), cwd, env, prompt: buildPrompt(task, branch), timeoutMs, tickMs,
        onOutput: log.raw,
        onSuspend: gap => log.line(`The computer was asleep for about ${Math.round(gap / MINUTE)} minutes.`)
      });
    };
    const run = repo
      ? await runIsolated(task, repo, branch, task.branch, store, startedAt, log, start)
      : await start(task.projectDir);
    const result = { ...classifyResult(run), code: run.code, ...(run.outcome ? run.outcome() : { warning: null, noChanges: false }) };
    if (!result.ok) result.message = MESSAGES[result.kind] || `The CLI ended with exit code ${run.code}.`;
    return result;
  };

  const allowSleep = stayAwake ? keepAwake(message => log.line(`Cannot keep the computer awake: ${message}`)) : () => {};
  let result = null;
  let release = null;
  try {
    const problem = projectDirError(task.projectDir);
    if (problem) throw new Error(problem);
    const repo = task.isolation === 'none' ? null : await inspectRepo(task.projectDir);
    release = await acquireLock(repo ? repo.top : task.projectDir, { waitMs: lockWaitMs, pollMs: lockPollMs });
    if (!release) throw new Error('Another task kept this project busy for too long');
    const current = findTask();
    if (manual || (current && isPending({ ...current, done: previous.done }))) result = await execute(current || task, repo);
  } catch (e) {
    result = { ok: false, kind: e.kind || 'error', retry: e.retry !== false, code: null, message: e.message, warning: null, noChanges: false };
  } finally {
    if (release) await release();
    allowSleep();
  }

  if (!result) {
    log.line('The task was disabled while it waited. Nothing was run.');
    if (safetyRetry) await background('Removing the safety retry', () => scheduler.unregisterRetry(task, attempts));
    store.writeState(id, { ...previous, nextRetryAt: null, safetyRetryAt: null });
    log.close();
    return 0;
  }

  // The task may have been disabled during the run.
  const latest = findTask();
  const active = Boolean(latest) && latest.enabled !== false;
  const exitCode = result.ok ? 0 : result.code || 1;
  let nextRetryAt = manual && active ? previous.nextRetryAt ?? null : null;
  if (!manual) {
    if (active && !result.ok && result.retry && delay !== null) {
      const at = new Date(Date.now() + delay * MINUTE);
      if (await background('Booking the retry', () => scheduler.registerRetry(task, attempts, at))) nextRetryAt = at.toISOString();
    } else if (safetyRetry) {
      await background('Removing the safety retry', () => scheduler.unregisterRetry(task, attempts));
    }
  }
  if (!result.ok) log.line(`ERROR (${result.kind}): ${result.message}`);
  if (nextRetryAt && !manual) log.line(`Next attempt: ${new Date(nextRetryAt).toString()}`);
  if (active && result.ok && !manual && !latest.repeat && latest.days.length) {
    // Nothing left to do: do not wake the computer again for this task.
    await background('Disabling the finished schedule', () => scheduler.disable(task));
  }
  log.line(`Run finished: ${new Date().toString()} (exit code ${exitCode})`);
  const finishedAt = new Date().toISOString();
  const lastBranch = result.noChanges ? '' : state.lastBranch || '';
  save({
    status: result.ok ? 'succeeded' : 'failed',
    finishedAt, nextRetryAt, safetyRetryAt: null, lastExitCode: exitCode, lastBranch, noChanges: result.noChanges,
    done: manual ? previous.done : result.ok,
    lastError: result.ok ? null : result.message,
    lastErrorKind: result.kind,
    warning: result.warning,
    history: [...previous.history, { startedAt: state.startedAt, finishedAt, ok: result.ok, trigger, branch: lastBranch }]
  });
  log.close();
  return exitCode;
}

async function main(argv) {
  const id = argv[0];
  const data = argv.indexOf('--data');
  const store = createStore(data === -1 ? __dirname : path.resolve(argv[data + 1]));
  const scheduler = createScheduler({ vbsPath: store.vbsPath });
  return runTask(id, { store, scheduler, manual: argv.includes('--manual'), retry: argv.includes('--retry') });
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { runTask };
