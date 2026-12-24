'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { TOOLS, buildToolArgs, buildInput, agentEnv, projectDirError, branchError, validateTaskInput, classifyResult, retryDelayMinutes, cut, SCHEDULER_LIMIT_HOURS } = require('./lib');
const { isPending, lastOccurrence } = require('./schedule');
const { createStore, acquireLock } = require('./store');
const { createScheduler } = require('./scheduler');
const {
  git, checkoutOf, inspectRepo, prepareWorktree, commitAll, removeWorktree, dropEmptyBranch, branchStats, branchExists,
  takeSnapshot, commitsFromBefore, changedRefs, gitDirOf, unlockIndex
} = require('./git');
const { findTool, runCli, endLeftover, keepAwake } = require('./cli');
const { startAwake, startupFolder } = require('./awake');
const { createOutput } = require('./output');
const { buildContext } = require('./sessions');
const { publishRun, projectRepo, NOT_SENT } = require('./github');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MINUTE = 60000;
const RUN_TIMEOUT_MS = 60 * MINUTE;
const LONG_RUN_TIMEOUT_MS = 290 * MINUTE; // a run with a usage limit: less than the 5-hour window it works in
const LOCK_WAIT_MS = 4 * 60 * MINUTE;
const SAVE_LIMIT_MS = 2 * MINUTE;
const PUBLISH_MARGIN_MS = 20 * MINUTE; // to commit, save and publish after the agent
const BUSY_DELAY_MINUTES = 15;
const BUSY = 'Another task kept this project busy for too long';
const SUMMARY_LENGTH = 600;
const WINDOW_HOURS = { '5-hour': 5, weekly: 24 }; // how long until a limit may have renewed
const NO_READINGS = 'No usage readings arrived, so the limit was not checked.';
const ALIVE_MS = 30000;

const MESSAGES = {
  auth: 'The CLI is not logged in. Log in again, then use Run Again.',
  quota: 'The usage limit was reached.',
  network: 'The CLI could not reach its service.',
  timeout: 'The run exceeded the time limit and was stopped.'
};

const runLimit = task => (task.usageLimit ? LONG_RUN_TIMEOUT_MS : RUN_TIMEOUT_MS);

// All the waiting of one launch, so that the longest run still ends before Windows ends this process.
const waitBudgetMs = task => Math.min(LOCK_WAIT_MS, SCHEDULER_LIMIT_HOURS * 60 * MINUTE - runLimit(task) - PUBLISH_MARGIN_MS);
const waitLeft = (task, launchedAt, budget = waitBudgetMs(task)) => Math.max(0, launchedAt.getTime() + budget - Date.now());

function stamp(date) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

let lastLog = null;

// The console of a hidden run is seen by nobody, so what ends the process goes to the log.
function logCrash(error) {
  console.error(error);
  try { fs.appendFileSync(lastLog, `[${new Date().toTimeString().slice(0, 8)}] ERROR (crash): ${error?.stack || error}\n`); } catch { /* nowhere to write */ }
}

// The result of a run matters more than its log, so a full disk or a missing folder is not an error here.
function openLog(store, id, startedAt) {
  const name = `claude-auto-${id}_${stamp(startedAt)}.log`;
  const quietly = action => { try { return action(); } catch { return null; } };
  const fd = quietly(() => {
    fs.mkdirSync(store.logsDir, { recursive: true });
    lastLog = path.join(store.logsDir, name);
    return fs.openSync(lastLog, 'a');
  });
  const raw = text => quietly(() => fs.writeSync(fd, text));
  return { name, raw, line: text => raw(`[${new Date().toTimeString().slice(0, 8)}] ${text}\n`), close: () => quietly(() => fs.closeSync(fd)) };
}

// Runs the agent in its own worktree, commits what it left, and never touches the user's checkout.
// "outcome" says what became of the work, also when this throws. onStart returns the commit the work counts from.
async function runIsolated({ task, repo, branch, store, startedAt, log, outcome, onStart }, execute) {
  const ownedRoot = store.worktreesDir();
  const dir = path.join(ownedRoot, `${task.id.slice(0, 8)}-${stamp(startedAt)}`);
  const { worktree, base, tip } = await prepareWorktree({ top: repo.top, branch, from: task.branch, dir, ownedRoot });
  const start = onStart(base, tip);
  log.line(`Branch: ${branch}`);
  log.line(`Worktree: ${worktree}`);
  const cwd = path.join(worktree, repo.prefix);
  // Asked before the agent can change what the folder points at.
  const gitDir = await gitDirOf(worktree);
  try {
    // The project may be a subfolder that is not committed yet.
    fs.mkdirSync(cwd, { recursive: true });
    return await execute(cwd);
  } finally {
    try {
      if (!fs.existsSync(worktree)) {
        await git(repo.top, ['worktree', 'prune']);
        throw Object.assign(new Error(`The folder ${worktree} was deleted during the run. What was committed before is in the branch.`), { gone: true });
      }
      if (outcome.stopped) unlockIndex(gitDir);
      if (await commitAll(repo.top, worktree, branch, `Automated changes (${TOOLS[task.tool].label})`)) log.line('Committed the remaining changes.');
      await removeWorktree(repo.top, worktree, start);
    } catch (e) {
      outcome.incomplete = !e.leftover && !e.gone;
      outcome.warning = e.gone ? e.message : e.leftover
        ? `The folder ${worktree} could not be deleted; a program may still be using it. The work is safe in the branch. (${e.message})`
        : `Worktree kept at ${worktree}: ${e.message}`;
      log.line(outcome.warning);
    }
    if (!outcome.incomplete) {
      outcome.noChanges = await dropEmptyBranch(repo.top, branch, base).catch(e => {
        log.line(`Removing the empty branch failed: ${e.message}`);
        return false;
      });
      if (outcome.noChanges) log.line('Nothing changed, so the new branch was removed.');
    }
  }
}

// The first line of a CLI that is not a warning or a line of its internal log.
const firstWords = text => cut(text.split('\n').map(line => line.trim()).find(line => /\w/.test(line) && !/^(warn|\d{4}-\d\d-\d\dT)/i.test(line)) || '', 300);

// The run cannot start now. Try again later instead of losing this turn.
async function postpone(task, store, scheduler, startedAt, reason) {
  const log = openLog(store, task.id, startedAt);
  log.line(reason);
  try {
    await scheduler.registerRetry(task, 0, new Date(Date.now() + 15 * MINUTE));
    log.line('Trying again in 15 minutes.');
  } catch (e) { log.line(`Booking the retry failed: ${e.message}`); }
  log.close();
}

async function runTask(id, options) {
  const { store, scheduler, manual = false, watch = false, lockWaitMs, lockPollMs } = options;
  const launchedAt = new Date();
  const task = store.readTasks().find(item => item.id === id);
  if (!task) return 2;
  // A test run may be in progress: a scheduled run waits for it, so that its turn is not lost.
  const release = await acquireLock(store.taskKey(id), { waitMs: manual || watch ? 0 : waitLeft(task, launchedAt, lockWaitMs), pollMs: lockPollMs });
  if (!release) {
    if (watch) return 0; // the run is alive
    if (!manual) await postpone(task, store, scheduler, launchedAt, 'Another run of this task did not finish in time.');
    return 3;
  }
  // Whatever happens, the helper that keeps the computer awake and the log are closed.
  const atEnd = [];
  try { return await runLocked(id, options, launchedAt, action => atEnd.unshift(action)); } finally {
    atEnd.forEach(action => action());
    await release();
  }
}

// A task that does not repeat has a daily or weekly entry that would go on for ever.
const isOver = task => !task.repeat && task.days.length > 0;

// What a watch finds when no process holds the task: the run it looks after ended without saying so, and
// another attempt may start. "wait", with the process, when something of that run may still be working.
async function watched(task, previous) {
  const open = previous.status === 'interrupted' && previous.trigger !== 'manual' && isPending({ ...task, done: previous.done });
  if (!open || retryDelayMinutes(previous.attempts) === null) return 'over';
  const unclear = previous.agent && await endLeftover(previous.agent);
  return unclear ? { wait: unclear } : 'continue';
}

async function runLocked(id, options, launchedAt, atEnd) {
  const {
    store, scheduler, env = process.env, manual = false, watch = false, retry = watch, keepAwake: stayAwake = true,
    startAwake = () => {}, timeoutMs, tickMs, aliveMs = ALIVE_MS, lockWaitMs, lockPollMs, saveLimitMs = SAVE_LIMIT_MS
  } = options;
  // Everything may have changed while waiting for the lock.
  const findTask = () => store.readTasks().find(item => item.id === id);
  const task = findTask();
  if (!task) return 2;
  let previous;
  try { previous = store.readState(id, { held: true }); } catch (e) {
    // Starting without the history would overwrite it.
    if (!manual && !watch) await postpone(task, store, scheduler, launchedAt, e.message);
    return 3;
  }
  if (watch) {
    const found = await watched(task, previous);
    if (found === 'over') await scheduler.unregisterWatch(task).catch(() => { /* the next look tries again */ });
    if (found.wait) store.writeBlocked(id, previous.startedAt, `The run cannot continue yet: an earlier run may still be working (process ${found.wait}); end that process or restart the computer.`);
    if (found !== 'continue') return 0;
  }
  if (!manual) {
    if (!isPending({ ...task, done: previous.done }) || (retry && previous.done)) {
      // The run that finished it may have ended before it could do this.
      if (!retry && previous.done && isOver(task)) await scheduler.disable(task).catch(() => { /* the next start tries again */ });
      return 0;
    }
    // After a power cut Windows can start the missed run and its retry together. One is enough.
    // A time in the future only means that the clock was moved back.
    const finished = new Date(previous.finishedAt || 0);
    const justRan = previous.trigger !== 'manual' && finished > launchedAt && finished <= new Date();
    if (justRan && (previous.status === 'succeeded' || previous.nextRetryAt)) return 0;
  }

  const startedAt = new Date();
  const log = openLog(store, id, startedAt);
  atEnd(log.close);
  const attempts = manual ? previous.attempts : retry ? previous.attempts + 1 : 1;
  const trigger = manual ? 'manual' : retry ? 'retry' : 'schedule';
  const state = {
    ...previous, status: 'waiting', startedAt: startedAt.toISOString(), finishedAt: null,
    attempts, trigger, logFile: log.name, launch: env.CLAUDE_SCHEDULER_LAUNCH || null, lastError: null, lastErrorKind: null, lastExitCode: null, warning: null, noChanges: false
  };
  if (!manual) Object.assign(state, { done: false, nextRetryAt: null, safetyRetryAt: null });
  const save = changes => store.writeState(id, Object.assign(state, changes));
  const background = async (what, action) => {
    try { await action(); return true; } catch (e) { log.line(`${what} failed: ${e.message}`); return false; }
  };
  save({});
  // If this process is ended, the last of these says when.
  const alive = () => { try { store.writeAlive(id, state.startedAt); } catch { /* the next one may work */ } };
  alive();
  const heartbeat = setInterval(alive, aliveMs);
  atEnd(() => clearInterval(heartbeat));

  log.line(`Run started: ${startedAt.toString()} (${trigger}, attempt ${attempts})`);
  log.line(`Task: ${task.name}`);
  log.line(`Project: ${task.projectDir}`);
  let lateness = null;
  if (trigger === 'schedule') {
    // Measured from the launch: waiting for another run is not a late start.
    const planned = lastOccurrence(task, launchedAt);
    const late = planned ? Math.round((launchedAt - planned) / MINUTE) : 0;
    if (late > 5) {
      log.line(`Missed its ${planned.toTimeString().slice(0, 5)} start; running ${late} minutes late.`);
      lateness = `Started ${late} minutes late; the computer is usually asleep or off when this happens.`;
    }
  }

  // After a retry is booked and saved. It never affects the run.
  const wake = () => {
    try { if (task.stayAwake) startAwake(); } catch (e) { log.line(`Cannot keep the computer awake: ${e.message}`); }
  };

  const delay = manual ? null : retryDelayMinutes(attempts);
  let safetyRetry = false;
  let watching = false;
  if (delay !== null) {
    // If the computer shuts down mid-run nobody else would notice, so book a retry before starting.
    const fallback = new Date(Date.now() + SCHEDULER_LIMIT_HOURS * 60 * MINUTE);
    safetyRetry = await background('Booking the safety retry', () => scheduler.registerRetry(task, attempts, fallback));
    if (safetyRetry) {
      save({ safetyRetryAt: fallback.toISOString() });
      wake();
    }
    // The retry above is hours away. The watch continues a run that stops within minutes. A run that a watch
    // started has it already, and Windows is running it now.
    if (!watch && env.CLAUDE_SCHEDULER_WATCH) watching = await background('Booking the watch', () => scheduler.registerWatch(task));
  }
  // This attempt replaces the retry booked for the interrupted one, once it has its own or needs none.
  if (watch && (safetyRetry || delay === null)) {
    await background('Removing the earlier safety retry', () => scheduler.unregisterRetry(task, previous.attempts));
  }

  // What the history keeps about this run, besides its result.
  const details = {
    tool: task.tool, model: task.model, effort: task.effort || '', permissions: task.permissions || '',
    base: null, baseBranch: null, existing: [], repo: null, sessionId: null, forkedFrom: null,
    files: null, insertions: null, deletions: null, commits: null, tokens: null, costUsd: null, summary: ''
  };

  const outcome = { warning: null, incomplete: false, noChanges: false };

  let tipBefore = null;

  // A retry continues the work of the attempts before it, so it counts from where they started.
  const rememberStart = (branch, from) => (base, tip) => {
    tipBefore = tip;
    const sameBranch = !base && !manual && previous.branch === branch;
    details.base = (sameBranch && retry && previous.base) || tip;
    details.baseBranch = (sameBranch ? previous.baseBranch : base && from) || null;
    details.existing = (sameBranch && retry && previous.existing) || [];
    if (!manual) save({ base: details.base, baseBranch: details.baseBranch, existing: details.existing });
    return details.base;
  };

  // Commits that were here before the run may be private, whatever they were called then.
  const findOlderCommits = async (repo, branch, before) => {
    const known = details.existing;
    details.existing = [`refs/heads/${branch}`]; // all of it, unless the next line can tell
    details.existing = [...new Set([...known, ...await commitsFromBefore(repo.top, branch, details.base, before)])];
    if (!manual) save({ existing: details.existing });
  };

  // An agent can outlive its runner. The next run needs this to find it.
  const rememberAgent = agent => {
    try { save({ agent }); } catch (e) { log.line(`Saving the state failed: ${e.message}`); }
  };

  const execute = async (task, repo) => {
    save({ status: 'running' });
    const invalid = validateTaskInput(task, startedAt, { allowPast: true });
    if (invalid) throw new Error(invalid);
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
    Object.assign(details, { tool: task.tool, model: task.model, effort: task.effort || '', permissions: task.permissions || '' });
    const { file } = await findTool(task.tool, store.readSettings(), env);
    const context = await buildContext({ task, store, top: repo?.top, env });
    details.forkedFrom = context.forkedFrom;
    if (context.text) log.line('Added recent project history to the prompt.');
    if (context.sessionId) log.line(`Continuing from a copy of session ${context.sessionId}`);
    if (context.warning) log.line(context.warning);
    const output = createOutput(task.tool, log.raw);
    const usageFile = path.join(os.tmpdir(), `claude-scheduler-usage-${task.id}.json`);
    if (task.usageLimit) atEnd(() => fs.rmSync(usageFile, { force: true }));
    let limit = null;
    // The agent reads the file; this is what stops it if it goes on.
    const watchUsage = () => {
      const usage = task.usageLimit && output.usage();
      if (!usage) return false;
      try { fs.writeFileSync(usageFile, JSON.stringify(usage)); } catch { /* the next one may work */ }
      const reached = [['5-hour', usage.fiveHour], ['weekly', usage.weekly]].find(([, percent]) => percent >= task.usageLimit);
      if (reached) limit = `Stopped at ${reached[1]}% of the ${reached[0]} limit. The work may not be finished.`;
      return Boolean(reached);
    };
    const start = async cwd => {
      log.line(`Tool: ${task.tool} (${file})${task.model ? `, model ${task.model}` : ''}${task.effort ? `, effort ${task.effort}` : ''}${task.permissions ? `, permissions ${task.permissions}` : ''}${task.usageLimit ? `, up to ${task.usageLimit}% of the usage limit` : ''}`);
      const run = await runCli({
        file, args: buildToolArgs(task, branch, context), cwd, prompt: buildInput(task, branch, context.text), tickMs,
        env: { ...agentEnv(task, env), ...(task.usageLimit && { CLAUDE_SCHEDULER_USAGE: usageFile }) },
        timeoutMs: timeoutMs ?? runLimit(task),
        shouldStop: watchUsage,
        onOutput: output.push,
        onAlive: rememberAgent,
        onSuspend: gap => log.line(`The computer was asleep for about ${Math.round(gap / MINUTE)} minutes.`)
      });
      // Ended by us, all of it: then what it left behind can safely be removed.
      outcome.stopped = (run.stopped || run.timedOut) && !run.left;
      return run;
    };
    if (repo) details.repo = await projectRepo(task.projectDir, env);
    const before = repo && await takeSnapshot(repo.top, branch);
    const from = repo && task.branch !== branch && await branchExists(repo.top, task.branch) ? task.branch : repo?.current;
    const run = repo
      ? await runIsolated({ task, repo, branch, store, startedAt, log, outcome, onStart: rememberStart(branch, from) }, start)
      : await start(task.projectDir);
    rememberAgent(null);
    const { text, error, tail, answered, sessionId, tokens, costUsd } = output.end();
    Object.assign(details, { sessionId, tokens, costUsd, summary: cut(text.trim(), SUMMARY_LENGTH) });
    if (outcome.noChanges) Object.assign(details, { files: 0, insertions: 0, deletions: 0, commits: 0 });
    else if (repo) {
      await background('Counting the changes', async () => Object.assign(details, await branchStats(repo.top, branch, details.base)));
      await background('Looking for older commits', () => findOlderCommits(repo, branch, before));
    }
    let changed = null;
    if (repo) await background('Comparing the branches', async () => {
      const names = await changedRefs(repo.top, branch, before);
      if (names.length) changed = `Changed during the run: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}.`;
    });
    const outOfTime = task.usageLimit && run.timedOut && 'Stopped after its longest time. The work may not be finished.';
    const survivors = run.left && (run.left.length
      ? `A program of this run may still be working (process ${run.left.join(', ')}). End it or restart the computer.`
      : 'Could not look for programs that this run left behind.');
    outcome.warning = [run.stopped && limit, outOfTime, survivors, outcome.warning, changed, context.warning].filter(Boolean).join(' ') || null;
    const asked = run.stopped || outOfTime; // so not a failure
    const result = asked ? { ok: true, kind: null, code: 0 }
      : { ...classifyResult({ tool: task.tool, code: run.code, output: tail, error, timedOut: run.timedOut, answered }), code: run.code };
    if (task.usageLimit) {
      const checked = await usageOutcome(task, { output, run, result, repo, branch, details, said: error || tail });
      if (checked) return checked;
    }
    if (!result.ok) {
      result.message = MESSAGES[result.kind] || error || (run.code === 0 ? 'The CLI ended without an answer.' : firstWords(tail) || `The CLI ended with exit code ${run.code}.`);
    }
    return result;
  };

  // What the usage limit makes of a run: it did not run when it started at the limit, or met the limit of the
  // CLI without changing anything. One that did work and then met it is finished, with a warning.
  const usageOutcome = async (task, { output, run, result, repo, branch, details, said }) => {
    const first = output.firstUsage();
    const over = first && [['weekly', first.weekly], ['5-hour', first.fiveHour]].find(([, percent]) => percent >= task.usageLimit);
    const quota = result.kind === 'quota';
    if (!first && result.ok) outcome.warning = [outcome.warning, NO_READINGS].filter(Boolean).join(' ');
    const notRun = (window, message) => {
      // Without the text about stopping. The branch may still hold work, of this attempt or an earlier one.
      message += details.commits > 0 ? ' The branch holds work already done.' : '';
      outcome.warning = message;
      return { ok: false, notRun: WINDOW_HOURS[window], kind: null, retry: false, code: 0, message };
    };
    if (over && (run.stopped || quota)) return notRun(over[0], `Did not run: the ${over[0]} limit was already at ${over[1]}%.`);
    if (!quota) return null;
    // Outside git there is no diff: only a tool that was used shows work. Running again beats a task done without it.
    const worked = !repo ? output.usedTool() : outcome.incomplete
      || (!outcome.noChanges && await git(repo.top, ['rev-parse', `refs/heads/${branch}`]).catch(() => null) !== tipBefore);
    if (!worked) {
      const last = output.usage();
      const weekly = last ? last.weekly > last.fiveHour : /weekly/i.test(said);
      return notRun(weekly ? 'weekly' : '5-hour', 'Did not run: the usage limit was reached.');
    }
    outcome.warning = ['The CLI reached the usage limit. The work may not be finished.', outcome.warning].filter(Boolean).join(' ');
    return { ok: true, kind: null, code: 0 };
  };

  const persist = async write => {
    for (const limit = performance.now() + saveLimitMs; ;) {
      try { return write(); } catch (e) {
        log.line(`Saving the result failed: ${e.message}`);
        if (performance.now() >= limit) throw e;
        await sleep(1000);
      }
    }
  };

  // The project stayed busy, which is no failure of this task: the same attempt starts later. It is
  // booked before the date is saved, and only then goes the safety retry, which has another number.
  const postponeBusy = async () => {
    const used = attempts - 1;
    const at = new Date(Date.now() + BUSY_DELAY_MINUTES * MINUTE);
    log.line(`${BUSY}.`);
    const booked = await background('Booking the retry', () => scheduler.registerRetry(task, used, at));
    if (booked) log.line(`Next attempt: ${at.toString()}`);
    await persist(() => store.writeState(id, {
      ...previous, status: 'pending', done: false, attempts: used, agent: null, safetyRetryAt: null,
      nextRetryAt: booked ? at.toISOString() : state.safetyRetryAt,
      warning: `${BUSY}.`,
      // A first attempt starts a branch of its own, not more work on the branch of an earlier run.
      ...(!retry && { branch: '', base: null, baseBranch: null, existing: [] })
    }));
    if (booked) {
      wake();
      if (safetyRetry) await background('Removing the safety retry', () => scheduler.unregisterRetry(task, attempts));
    }
    if (watching) await background('Removing the watch', () => scheduler.unregisterWatch(task));
    return 0;
  };

  if (stayAwake) atEnd(keepAwake(message => log.line(`Cannot keep the computer awake: ${message}`)));
  let result = null;
  let release = null;
  let busy = false;
  try {
    if (previous.agent) {
      const unclear = await endLeftover(previous.agent);
      if (unclear) throw new Error(`An earlier run may still be working (process ${unclear}). End that process or restart the computer.`);
      rememberAgent(null);
    }
    const problem = projectDirError(task.projectDir);
    if (problem) throw new Error(problem);
    const repo = task.isolation === 'none' ? null : await inspectRepo(task.projectDir);
    release = await acquireLock(await checkoutOf(task.projectDir), { waitMs: waitLeft(task, launchedAt, lockWaitMs), pollMs: lockPollMs });
    if (!release && manual) throw new Error(BUSY);
    const current = findTask();
    if (manual || (current && isPending({ ...current, done: previous.done }))) {
      if (release) result = await execute(current || task, repo);
      else busy = true;
    }
  } catch (e) {
    result = { ok: false, kind: e.kind || 'error', retry: e.retry !== false, code: null, message: e.message };
  } finally {
    if (release) await release();
  }

  if (busy) return postponeBusy();

  if (!result) {
    log.line('The task was disabled while it waited. Nothing was run.');
    if (safetyRetry) await background('Removing the safety retry', () => scheduler.unregisterRetry(task, attempts));
    if (watching) await background('Removing the watch', () => scheduler.unregisterWatch(task));
    store.writeState(id, { ...previous, nextRetryAt: null, safetyRetryAt: null });
    return 0;
  }

  outcome.warning = [lateness, outcome.warning].filter(Boolean).join(' ') || null;

  // The task may have been disabled during the run.
  let latest = task;
  try { latest = findTask(); } catch (e) { log.line(e.message); }
  const active = Boolean(latest) && latest.enabled !== false;
  const notRun = Boolean(result.notRun);
  const exitCode = result.ok || notRun ? 0 : result.code || 1;
  const retrying = !manual && active && !result.ok && result.retry && delay !== null;
  // A repeating task has its next date; a one-time task needs a start of its own.
  const later = notRun && !manual && active && latest.days.length === 0;
  // A start that did not run uses no attempt.
  const used = notRun && !manual ? attempts - 1 : attempts;
  if (notRun) log.line(result.message);
  else if (!result.ok) log.line(`ERROR (${result.kind}): ${result.message}`);
  log.line(`Run finished: ${new Date().toString()} (exit code ${exitCode})`);
  const finishedAt = new Date().toISOString();
  const lastBranch = outcome.noChanges ? '' : state.lastBranch || '';
  const nothingNew = !outcome.incomplete && (outcome.noChanges || details.commits === 0);
  const run = {
    startedAt: state.startedAt, finishedAt, ok: result.ok, interrupted: false, trigger, ...details, branch: lastBranch,
    kind: result.kind, error: result.ok || notRun ? null : result.message, ...(notRun && { notRun }), warning: outcome.warning, incomplete: outcome.incomplete, noChanges: nothingNew,
    logFile: log.name, publish: null
  };
  // Failed runs are partial work, and test runs would fill the repository with pull requests.
  if (result.ok && !manual && latest?.github === true && details.commits > 0) {
    run.publish = { ...NOT_SENT, status: 'publishing', branch: run.branch, at: finishedAt };
  }
  const saveResult = () => save({
    status: result.ok ? 'succeeded' : notRun ? 'pending' : 'failed',
    attempts: used,
    finishedAt, safetyRetryAt: null, lastExitCode: exitCode, lastBranch, noChanges: outcome.noChanges,
    // Until an earlier retry is booked, the one from before the run stands.
    nextRetryAt: manual && active ? previous.nextRetryAt ?? null : retrying || later ? state.safetyRetryAt : null,
    done: manual ? previous.done : result.ok,
    lastError: result.ok || notRun ? null : result.message,
    lastErrorKind: result.kind,
    warning: outcome.warning,
    history: [...previous.history, run]
  });
  // Saved before anything else: without it, finished work would be done and paid for again. If this process
  // ends anywhere below, Windows has at most one start too many, and that one sees the result and does nothing.
  await persist(saveResult);
  if (retrying || later) {
    const at = new Date(Date.now() + (later ? result.notRun * 60 : delay) * MINUTE);
    if (await background('Booking the retry', () => scheduler.registerRetry(task, used, at))) {
      log.line(`Next attempt: ${at.toString()}`);
      await background('Saving the date of the retry', () => save({ nextRetryAt: at.toISOString() }));
      wake();
      // The new one has another number than the safety retry, which goes only once it is booked.
      if (later && safetyRetry) await background('Removing the safety retry', () => scheduler.unregisterRetry(task, attempts));
    }
  } else if (safetyRetry) await background('Removing the safety retry', () => scheduler.unregisterRetry(task, attempts));
  if (watching) await background('Removing the watch', () => scheduler.unregisterWatch(task));
  if (active && result.ok && !manual && isOver(latest)) {
    // Nothing left to do: do not wake the computer again for this task.
    await background('Disabling the finished schedule', () => scheduler.disable(task));
  }
  if (run.publish) {
    await background('Sending to GitHub', async () => {
      run.publish = await publishRun({ task: latest, run, env, log: log.line, automatic: true });
      save({});
    });
  }
  return exitCode;
}

async function main(argv) {
  const id = argv[0];
  const data = argv.indexOf('--data');
  const store = createStore(data === -1 ? __dirname : path.resolve(argv[data + 1]));
  const scheduler = createScheduler({ vbsPath: store.vbsPath });
  return runTask(id, { store, scheduler, startAwake: () => startAwake(store, { startupDir: startupFolder(process.env) }), manual: argv.includes('--manual'), watch: argv.includes('--watch'), retry: argv.includes('--retry') || argv.includes('--watch') });
}

if (require.main === module) {
  for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => {
    logCrash(error);
    process.exit(1);
  });
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    logCrash(error);
    process.exitCode = 1;
  }).finally(() => {
    // Windows starts no later run while this process lives, whatever may still hold it open.
    setTimeout(process.exit, 1000).unref();
  });
}

module.exports = { runTask, waitBudgetMs, RUN_TIMEOUT_MS, LONG_RUN_TIMEOUT_MS };
