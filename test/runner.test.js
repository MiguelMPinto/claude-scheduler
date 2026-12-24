'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { acquireLock } = require('../store');
const { checkoutOf } = require('../git');
const { SCHEDULER_LIMIT_HOURS } = require('../lib');
const { sandbox } = require('./helpers/sandbox');
const { runTask, waitBudgetMs, RUN_TIMEOUT_MS, LONG_RUN_TIMEOUT_MS } = require('../runner');

const usageLine = (hours, week) => JSON.stringify({
  type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: hours }, seven_day: { utilization: week } } }
});

describe('runner', { concurrency: 6 }, () => {
test('runs the prompt once in an isolated branch and leaves main untouched', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', output: 'done' } });
  fs.writeFileSync(path.join(s.repo, 'a.txt'), 'uncommitted work\n');
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const [call] = s.calls();
  assert.equal(s.calls().filter(c => c.prompt).length, 1);
  assert.equal(call.prompt, 'olá, correção');
  assert.notEqual(path.resolve(call.cwd), path.resolve(s.repo));
  const state = s.store.readState('task-0001');
  assert.equal(state.done, true);
  assert.equal(state.lastExitCode, 0);
  assert.match(state.branch, /^auto\//);
  assert.equal(s.git('show', `${state.branch}:new.txt`), 'made by agent');
  assert.equal(s.git('branch', '--show-current'), 'main');
  assert.equal(s.git('rev-list', '--count', 'main'), '1');
  assert.ok(!fs.existsSync(path.join(s.repo, 'new.txt')));
  assert.equal(fs.readFileSync(path.join(s.repo, 'a.txt'), 'utf8'), 'uncommitted work\n');
  assert.equal(s.git('worktree', 'list').split('\n').length, 1);
});

test('an old PLAN.md in the project is ignored', async t => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.repo, '.automation'));
  fs.writeFileSync(path.join(s.repo, '.automation', 'PLAN.md'), 'OLD PLAN');
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.ok(!JSON.stringify(s.calls()).includes('OLD PLAN'));
});

for (const name of ['João Ação', "it's", 'R&D', '100%OS%x', 'a (b) ^c!'])
  test(`works in a project folder called ${name}`, async t => {
    const s = sandbox(t, { repoName: name, cli: { write: 'new.txt' } });
    s.store.writeTasks([s.task()]);
    assert.equal(await runTask('task-0001', s.options), 0, s.store.readState('task-0001').lastError);
    assert.equal(s.git('show', `${s.store.readState('task-0001').branch}:new.txt`), 'made by agent');
  });

test('failure keeps done false, schedules a retry and resumes on the same branch', async t => {
  const s = sandbox(t, { cli: { code: 7, write: 'partial.txt' } });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 7);
  const first = s.store.readState('task-0001');
  assert.equal(first.done, false);
  assert.equal(first.lastExitCode, 7);
  assert.equal(first.attempts, 1);
  assert.ok(first.nextRetryAt);
  assert.equal(s.scheduled.filter(x => x[0] === 'retry').at(-1)[2], 1);
  s.setCli({ write: 'final.txt' });
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0);
  const second = s.store.readState('task-0001');
  assert.equal(second.done, true);
  assert.equal(second.branch, first.branch);
  assert.equal(second.nextRetryAt, null);
  assert.equal(s.git('show', `${second.branch}:partial.txt`), 'made by agent');
});

test('login failure is reported and not retried', async t => {
  const s = sandbox(t, { cli: { code: 1, output: 'Failed to authenticate. API Error: 401' } });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 1);
  const state = s.store.readState('task-0001');
  assert.equal(state.lastErrorKind, 'auth');
  assert.equal(state.nextRetryAt, null);
});

test('stops retrying after the last attempt', async t => {
  const s = sandbox(t, { cli: { code: 1 } });
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', { status: 'failed', done: false, attempts: 3 });
  await runTask('task-0001', { ...s.options, retry: true });
  const state = s.store.readState('task-0001');
  assert.equal(state.attempts, 4);
  assert.equal(state.nextRetryAt, null);
});

test('a finished task is skipped, unless it repeats', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.ok(s.scheduled.some(x => x[0] === 'disable'));
  s.scheduled.length = 0;
  await runTask('task-0001', s.options);
  // It should not have been started: the last run may have died before it could disable the schedule.
  assert.deepEqual(s.scheduled.map(x => x[0]), ['disable']);
  assert.equal(s.calls().filter(c => c.prompt).length, 1);
  s.store.writeTasks([s.task({ repeat: true })]);
  await runTask('task-0001', s.options);
  assert.equal(s.calls().filter(c => c.prompt).length, 2);
});

test('a retry left over from an earlier failure does nothing after success', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task({ repeat: true })]);
  s.store.writeState('task-0001', { status: 'succeeded', done: true });
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0);
  assert.equal(s.calls().length, 0);
});

test('a manual test run does not mark the task as done or schedule retries', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task({ enabled: false })]);
  assert.equal(await runTask('task-0001', { ...s.options, manual: true }), 0);
  const state = s.store.readState('task-0001');
  assert.equal(state.done, false);
  assert.equal(state.status, 'succeeded');
  assert.equal(s.scheduled.length, 0);
});

test('two tasks on the same project run one after the other', async t => {
  const s = sandbox(t, { cli: { sleep: 700 } });
  s.store.writeTasks([s.task(), s.task({ id: 'task-0002', name: 'Second' })]);
  const opts = { ...s.options, lockPollMs: 50 };
  assert.deepEqual(await Promise.all([runTask('task-0001', opts), runTask('task-0002', opts)]), [0, 0]);
  assert.deepEqual(s.calls().map(c => c.end ? 'end' : 'start'), ['start', 'end', 'start', 'end']);
});

test('stops the CLI when it exceeds the time limit', async t => {
  const s = sandbox(t, { cli: { sleep: 120000 } });
  s.store.writeTasks([s.task()]);
  const started = Date.now();
  assert.notEqual(await runTask('task-0001', { ...s.options, timeoutMs: 800, tickMs: 100 }), 0);
  assert.ok(Date.now() - started < 60000);
  assert.equal(s.store.readState('task-0001').lastErrorKind, 'timeout');
});

test('refuses to run without isolation outside git, unless asked to', async t => {
  const s = sandbox(t);
  const plain = path.join(s.root, 'plain');
  fs.mkdirSync(plain);
  s.store.writeTasks([s.task({ projectDir: plain })]);
  assert.notEqual(await runTask('task-0001', s.options), 0);
  assert.match(s.store.readState('task-0001').lastError, /git/i);
  assert.equal(s.calls().length, 0);
  s.store.writeTasks([s.task({ projectDir: plain, isolation: 'none' })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.equal(path.resolve(s.calls()[0].cwd), path.resolve(plain));
});

test('uses the chosen tool and writes a log with a final line', async t => {
  const s = sandbox(t, { cli: { output: 'hello from cli' } });
  s.store.writeTasks([s.task({ tool: 'codex', model: '' })]);
  await runTask('task-0001', s.options);
  assert.equal(s.calls()[0].args[0], 'exec');
  const log = fs.readFileSync(path.join(s.dataDir, 'logs', s.store.readState('task-0001').logFile), 'utf8');
  assert.match(log, /hello from cli/);
  assert.match(log, /Run finished: .*exit code 0/);
});

test('a missing CLI is a clear failure that does not affect other tasks', async t => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ worktreesDir: s.worktreesDir, tools: { claude: { path: 'C:\\nope\\claude.exe' }, codex: { path: path.join(__dirname, 'helpers', 'fake-cli.js') } } }));
  s.store.writeTasks([s.task(), s.task({ id: 'task-0002', tool: 'codex', model: '' })]);
  assert.notEqual(await runTask('task-0001', s.options), 0);
  assert.match(s.store.readState('task-0001').lastError, /not found/);
  assert.equal(await runTask('task-0002', s.options), 0);
});

test('runs npm-style .cmd shims, with spaces and quotes in the arguments', async t => {
  const s = sandbox(t);
  const shim = path.join(s.root, 'my shim.cmd');
  fs.writeFileSync(shim, `@"${process.execPath}" "${path.join(__dirname, 'helpers', 'fake-cli.js')}" %*\r\n`);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ worktreesDir: s.worktreesDir, tools: { claude: { path: shim } } }));
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const { args } = s.calls()[0];
  assert.match(args[args.indexOf('--append-system-prompt') + 1], /isolated git worktree/);
});

test('a manual run between attempts does not disturb the retry or its branch', async t => {
  const s = sandbox(t, { cli: { code: 5 } });
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  const failed = s.store.readState('task-0001');
  s.setCli({});
  await runTask('task-0001', { ...s.options, manual: true });
  assert.equal(s.store.readState('task-0001').nextRetryAt, failed.nextRetryAt);
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0);
  const state = s.store.readState('task-0001');
  assert.equal(state.done, true);
  assert.equal(state.branch, failed.branch);
});

test('a scheduled run waits for a manual run of the same task instead of being lost', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const release = await acquireLock(s.store.taskKey('task-0001'));
  assert.equal(await runTask('task-0001', { ...s.options, manual: true }), 3);
  setTimeout(release, 800);
  assert.equal(await runTask('task-0001', { ...s.options, lockPollMs: 50 }), 0);
  assert.equal(s.store.readState('task-0001').done, true);
});

test('cleaning up the worktree never deletes files behind a folder junction', async t => {
  const s = sandbox(t);
  const outside = path.join(s.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  fs.writeFileSync(path.join(s.repo, '.gitignore'), 'node_modules\n');
  s.git('add', '-A');
  s.git('commit', '-qm', 'ignore');
  s.setCli({ junction: outside });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
});

test('new files are kept even when git is told to hide untracked files', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  s.git('config', 'status.showUntrackedFiles', 'no');
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.equal(s.git('show', `${s.store.readState('task-0001').branch}:new.txt`), 'made by agent');
});

test('a repository created inside the project is not deleted with the worktree', async t => {
  const s = sandbox(t, { cli: { script: 'git init -q inner && cd inner && git -c user.name=a -c user.email=a@example.invalid commit -q --allow-empty -m x && echo hi> f.txt' } });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.match(s.store.readState('task-0001').warning, /Worktree kept/);
  assert.ok(fs.existsSync(path.join(s.worktreesDir, fs.readdirSync(s.worktreesDir)[0], 'inner', 'f.txt')));
});

test('nothing is committed when the agent moved to another branch', async t => {
  const s = sandbox(t, { cli: { script: 'git checkout -q main && echo x> stray.txt' } });
  s.git('checkout', '-qb', 'feature');
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.equal(s.git('rev-list', '--count', 'main'), '1');
  assert.match(s.store.readState('task-0001').warning, /Worktree kept/);
  // The work exists, only not in the branch.
  assert.equal(s.store.readState('task-0001').history[0].noChanges, false);
});

test('a protected branch is refused even if it was stored', async t => {
  const s = sandbox(t);
  s.git('checkout', '-qb', 'feature');
  s.store.writeTasks([s.task({ branch: 'main' })]);
  assert.notEqual(await runTask('task-0001', { ...s.options, manual: true }), 0);
  assert.equal(s.calls().length, 0);
});

test('a line-ending-only change leaves no worktree behind', async t => {
  const s = sandbox(t, { cli: { script: `node -e "require('fs').writeFileSync('a.txt','a\\r\\n')"` } });
  s.git('config', 'core.autocrlf', 'true');
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.equal(s.store.readState('task-0001').warning, null);
});

test('two runs of a task started together execute it once', async t => {
  const s = sandbox(t, { cli: { sleep: 300 } });
  s.store.writeTasks([s.task({ repeat: true })]);
  s.store.writeState('task-0001', { status: 'failed', done: false, attempts: 1 });
  const opts = { ...s.options, lockPollMs: 50 };
  await Promise.all([runTask('task-0001', opts), runTask('task-0001', { ...opts, retry: true })]);
  assert.equal(s.calls().filter(c => c.prompt).length, 1);
});

test('a task disabled while it waits for the project does not run', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const release = await acquireLock(s.repo);
  const pending = runTask('task-0001', { ...s.options, lockPollMs: 50 });
  await new Promise(r => setTimeout(r, 1500));
  s.store.writeTasks([s.task({ enabled: false })]);
  release();
  assert.equal(await pending, 0);
  assert.equal(s.calls().length, 0);
  assert.equal(s.store.readState('task-0001').status, 'pending');
});

test('waits plus the longest run fit the limit of the scheduler', () => {
  for (const [task, run] of [[{}, RUN_TIMEOUT_MS], [{ usageLimit: 90 }, LONG_RUN_TIMEOUT_MS]]) {
    assert.ok(waitBudgetMs(task) > 0 && waitBudgetMs(task) <= 4 * 3600000);
    assert.ok(waitBudgetMs(task) + run + 35 * 60000 <= SCHEDULER_LIMIT_HOURS * 3600000);
  }
});

const keepBusy = async (t, s) => t.after(await acquireLock(await checkoutOf(s.repo)));
const busy = s => ({ ...s.options, lockWaitMs: 50, lockPollMs: 20 });
const bookings = s => s.scheduled.map(([name, , attempt]) => [name, attempt]);

test('a busy project postpones without using an attempt or failing', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', { status: 'succeeded', done: true, attempts: 1, branch: 'auto/old', base: 'abc' });
  s.store.writeTasks([s.task({ repeat: true })]);
  await keepBusy(t, s);
  let saved;
  const book = s.scheduler.registerRetry;
  s.scheduler.registerRetry = async (...args) => {
    if (args[1] === 0) saved = s.store.readState('task-0001').nextRetryAt;
    return book(...args);
  };
  assert.equal(await runTask('task-0001', busy(s)), 0);
  assert.equal(saved, null); // booked in Windows before its date is saved
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, state.attempts, state.history.length, state.lastError ?? null], ['pending', false, 0, 0, null]);
  assert.ok(!state.branch); // the next start is a new run, not more work on the old one
  assert.match(state.warning, /busy/);
  const wait = new Date(state.nextRetryAt) - Date.now();
  assert.ok(wait > 14 * 60000 && wait <= 15 * 60000);
  assert.deepEqual(bookings(s), [['retry', 1], ['retry', 0], ['unretry', 1]]);
  assert.equal(s.calls().length, 0);
});

test('a later attempt postponed by a busy project keeps its number and its branch', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', { status: 'failed', done: false, attempts: 2, branch: 'auto/x', base: 'abc' });
  await keepBusy(t, s);
  assert.equal(await runTask('task-0001', { ...busy(s), retry: true }), 0);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.attempts, state.branch, state.base], [2, 'auto/x', 'abc']);
  assert.deepEqual(bookings(s), [['retry', 3], ['retry', 2], ['unretry', 3]]);
});

test('the safety retry stays when a postponed start cannot be booked', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  await keepBusy(t, s);
  const book = s.scheduler.registerRetry;
  s.scheduler.registerRetry = async (...args) => { if (args[1] === 0) throw new Error('no'); return book(...args); };
  await runTask('task-0001', busy(s));
  assert.ok(new Date(s.store.readState('task-0001').nextRetryAt) - Date.now() > 5 * 3600000);
  assert.deepEqual(bookings(s), [['retry', 1]]);
});

test('a manual run on a busy project still fails with the reason', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  await keepBusy(t, s);
  assert.notEqual(await runTask('task-0001', { ...busy(s), manual: true }), 0);
  assert.match(s.store.readState('task-0001').lastError, /busy/);
  assert.deepEqual(s.scheduled, []);
});

test('the wait for the task and the wait for the project share one budget', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  await keepBusy(t, s);
  const release = await acquireLock(s.store.taskKey('task-0001'));
  setTimeout(release, 4500);
  const started = Date.now();
  await runTask('task-0001', { ...s.options, lockWaitMs: 5000, lockPollMs: 20 });
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
});

test('a scheduled run that never gets its turn is booked again', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const release = await acquireLock(s.store.taskKey('task-0001'));
  assert.equal(await runTask('task-0001', { ...s.options, lockWaitMs: 50, lockPollMs: 20 }), 3);
  await release();
  assert.deepEqual(s.scheduled.map(x => x[0]), ['retry']);
  assert.equal(fs.readdirSync(s.store.logsDir).length, 1);
});

test('a failed run of a task disabled meanwhile books no retry', async t => {
  const s = sandbox(t, { cli: { sleep: 1200, code: 1 } });
  s.store.writeTasks([s.task()]);
  const pending = runTask('task-0001', s.options);
  while (!s.calls().length) await new Promise(r => setTimeout(r, 50));
  s.scheduled.length = 0;
  s.store.writeTasks([s.task({ enabled: false })]);
  await pending;
  assert.ok(!s.scheduled.some(x => x[0] === 'retry'));
});

test('the result is saved before the schedule changes', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const seen = [];
  const look = name => async () => { const { status, done } = s.store.readState('task-0001', { held: false }); seen.push([name, status, done]); };
  Object.assign(s.scheduler, { disable: look('disable'), unregisterRetry: look('unretry') });
  await runTask('task-0001', s.options);
  assert.deepEqual(seen, [['unretry', 'succeeded', true], ['disable', 'succeeded', true]]);
});

test('at any moment a promised retry is one that Windows has', async t => {
  const s = sandbox(t, { cli: { code: 1 } });
  s.store.writeTasks([s.task()]);
  const booked = [];
  const promised = [];
  s.scheduler.registerRetry = async (task, attempt, at) => {
    promised.push(s.store.readState('task-0001').nextRetryAt);
    booked.push(at.toISOString());
  };
  await runTask('task-0001', s.options);
  assert.deepEqual(promised, [null, booked[0]]);
  assert.equal(s.store.readState('task-0001').nextRetryAt, booked[1]);
  // Booking the earlier one failed, so the one booked before the run still stands.
  let calls = 0;
  s.scheduler.registerRetry = async (task, attempt, at) => {
    if (++calls > 1) throw new Error('no');
    booked[2] = at.toISOString();
  };
  await runTask('task-0001', s.options);
  assert.equal(s.store.readState('task-0001').nextRetryAt, booked[2]);
});

test('a state file that is held for a while does not lose the result', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  let failures = 2;
  const writeState = (id, state) => {
    if (state.status === 'succeeded' && failures-- > 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    s.store.writeState(id, state);
  };
  assert.equal(await runTask('task-0001', { ...s.options, store: { ...s.store, writeState } }), 0);
  assert.equal(s.store.readState('task-0001').done, true);
});

test('a result that cannot be saved at all changes nothing in the schedule', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const writeState = (id, state) => {
    if (state.status === 'succeeded') throw new Error('disk full');
    s.store.writeState(id, state);
  };
  await assert.rejects(runTask('task-0001', { ...s.options, saveLimitMs: 50, store: { ...s.store, writeState } }), /disk full/);
  assert.deepEqual(s.scheduled.map(x => x[0]), ['retry']);
  assert.ok(s.store.readState('task-0001').nextRetryAt);
});

test('a log that cannot be written does not change the result', async t => {
  const s = sandbox(t, { cli: { output: 'UNWRITABLE', write: 'new.txt' } });
  s.store.writeTasks([s.task({ repeat: true })]);
  const write = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
    if (String(data).includes('UNWRITABLE')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return write(fd, data, ...rest);
  });
  assert.equal(await runTask('task-0001', s.options), 0);
  // Not even a folder for it.
  const store = { ...s.store, logsDir: path.join(s.repo, 'a.txt', 'logs') };
  assert.equal(await runTask('task-0001', { ...s.options, store }), 0);
  assert.equal(s.store.readState('task-0001').done, true);
});

test('a CLI that says nothing did not do the task, even if it exits 0', async t => {
  const s = sandbox(t, { cli: { silent: true } });
  s.store.writeTasks([s.task(), s.task({ id: 'task-0002', tool: 'codex', model: '' })]);
  for (const id of ['task-0001', 'task-0002']) {
    assert.equal(await runTask(id, s.options), 1);
    const state = s.store.readState(id);
    assert.deepEqual([state.done, state.lastError, Boolean(state.nextRetryAt)], [false, 'The CLI ended without an answer.', true]);
  }
});

test('without a better reason the error is what the CLI printed', async t => {
  const s = sandbox(t, { cli: { code: 1, silent: true, stderr: '\nWarning: old version\n2026-12-23T05:00:00.1Z ERROR transport: closed\nNo conversation found with session ID: x\nmore' } });
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.equal(s.store.readState('task-0001').lastError, 'No conversation found with session ID: x');
});

test('the summary does not end in half a character', async t => {
  const result = `${'x'.repeat(599)}😀😀`;
  const s = sandbox(t, { cli: { output: JSON.stringify({ type: 'result', subtype: 'success', result }) } });
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.equal(s.store.readState('task-0001').history[0].summary, 'x'.repeat(599));
});

test('branches, tags and stashes that changed during the run are named', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', script: 'git stash -u && git branch -f other HEAD && git tag v1 && git branch -D old' } });
  s.git('commit', '-q', '--allow-empty', '-m', 'second');
  s.git('branch', 'other', 'HEAD~1');
  s.git('branch', 'old');
  s.git('branch', 'same');
  s.store.writeTasks([s.task({ repeat: true })]);
  await runTask('task-0001', s.options);
  assert.equal(s.store.readState('task-0001').warning, 'Changed during the run: old, other, the stash, tag v1.');
  s.setCli({ write: 'new.txt' });
  await runTask('task-0001', s.options);
  assert.equal(s.store.readState('task-0001').warning, null);
});

const PRIVATE = 'git -c user.name=a -c user.email=a@example.invalid';
for (const [where, prepare, script] of [
  ['a tag', s => s.git('tag', 'backup', 'idea'), 'git merge -q --ff-only backup'],
  ['a branch that is then deleted', s => s.git('branch', 'gone', 'idea'), `${PRIVATE} merge -q --no-ff -m x gone && git branch -D gone`],
  ['the stash', s => { fs.writeFileSync(path.join(s.repo, 'a.txt'), 'private'); s.git('stash'); }, `${PRIVATE} merge -q --no-ff -m x stash@{0}`],
  ['another worktree', s => s.git('worktree', 'add', '-q', '--detach', path.join(s.root, 'mine'), 'idea'), `${PRIVATE} merge -q --no-ff -m x IDEA`]
]) test(`private commits from ${where} are not sent without asking`, async t => {
  const s = sandbox(t);
  const hub = s.github();
  s.git('checkout', '-qb', 'idea');
  s.git('commit', '-q', '--allow-empty', '-m', 'private');
  const idea = s.git('rev-parse', 'idea');
  s.git('checkout', '-q', 'main');
  prepare(s);
  s.git('branch', '-D', 'idea');
  s.setCli({ write: 'new.txt', script: script.replace('IDEA', idea) });
  s.store.writeTasks([s.task({ github: true })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const [run] = s.store.readState('task-0001').history;
  assert.equal(run.existing.length, 1);
  assert.deepEqual([run.publish.status, run.publish.reason], ['blocked', 'unpushed-commits']);
  assert.equal(hub.git('for-each-ref', '--format=%(refname:short)'), 'main');
});

test('a retry remembers the private commits that an earlier attempt brought in, and only those', async t => {
  const s = sandbox(t);
  s.github();
  s.git('checkout', '-qb', 'idea');
  s.git('commit', '-q', '--allow-empty', '-m', 'private');
  s.git('checkout', '-q', 'main');
  s.setCli({ write: 'one.txt', code: 1, script: `${PRIVATE} merge -q --no-ff -m x idea && git branch -D idea` });
  s.store.writeTasks([s.task({ github: true, repeat: true })]);
  await runTask('task-0001', s.options);
  s.setCli({ write: 'two.txt' });
  await runTask('task-0001', { ...s.options, retry: true });
  const last = () => s.store.readState('task-0001').history.at(-1);
  assert.deepEqual([last().existing.length, last().publish.reason], [1, 'unpushed-commits']);
  assert.match(last().publish.message, /includes 1 of/);
  // The commits of a failed attempt are not the user's.
  s.setCli({ write: 'one.txt', code: 1 });
  await runTask('task-0001', s.options);
  s.setCli({ write: 'two.txt' });
  await runTask('task-0001', { ...s.options, retry: true });
  assert.deepEqual([last().existing, last().publish.status], [[], 'published']);
});

test('the work is not sent to a repository that was set during the run', async t => {
  const s = sandbox(t);
  const hub = s.github({ repo: { nameWithOwner: 'test/other' } });
  s.git('config', '--add', `url.${hub.remote.replaceAll('\\', '/')}.insteadOf`, 'https://github.com/test/other');
  s.setCli({ write: 'new.txt', script: 'git remote set-url origin https://github.com/test/other' });
  s.store.writeTasks([s.task({ github: true, repeat: true })]);
  await runTask('task-0001', s.options);
  const last = () => s.store.readState('task-0001').history.at(-1);
  assert.deepEqual([last().repo, last().publish.status, last().publish.reason], ['test/repo', 'failed', 'remote-changed']);
  assert.match(last().publish.message, /test\/other.*test\/repo/);
  s.git('remote', 'remove', 'origin');
  s.setCli({ write: 'new.txt', script: 'git remote add origin https://github.com/test/other' });
  await runTask('task-0001', s.options);
  assert.deepEqual([last().repo, last().publish.reason], [null, 'no-remote']);
  assert.equal(hub.git('for-each-ref', '--format=%(refname:short)'), 'main');
});

test('a worktree cut off from its project is never committed into the repository around it', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', script: 'del /a /f .git' } });
  const outer = (...args) => s.git('-C', s.root, ...args);
  outer('init', '-q', '-b', 'nightly');
  outer('-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'outer');
  outer('config', 'user.name', 'a');
  outer('config', 'user.email', 'a@example.invalid');
  s.store.writeTasks([s.task({ branch: 'nightly' })]);
  await runTask('task-0001', s.options);
  assert.equal(outer('rev-list', '--count', '--all'), '1');
  const [run] = s.store.readState('task-0001').history;
  assert.match(run.warning, /Worktree kept/);
  assert.equal(run.incomplete, true);
});

test('a worktree that the agent deleted does not block the commits it made', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', script: `git add -A && ${PRIVATE} commit -qm work`, removeCwd: true } });
  s.github();
  s.store.writeTasks([s.task({ github: true })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const [run] = s.store.readState('task-0001').history;
  assert.match(run.warning, /was deleted during the run/);
  assert.deepEqual([run.incomplete, run.commits, run.publish.status], [false, 1, 'published']);
});

test('names that differ only in case are named as the reason', async t => {
  const s = sandbox(t);
  const blob = text => { fs.writeFileSync(path.join(s.root, 'blob'), text); return s.git('hash-object', '-w', path.join(s.root, 'blob')); };
  for (const [name, text] of [['Read.txt', 'one'], ['read.txt', 'another']]) s.git('-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${blob(text)},${name}`);
  s.git('commit', '-qm', 'case');
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.match(s.store.readState('task-0001').warning, /Windows cannot hold two names that differ only in case: Read\.txt, read\.txt/);
});

test('an unchanged submodule does not make the work incomplete, a new commit in it does', async t => {
  const s = sandbox(t);
  const sub = path.join(s.root, 'sub.git');
  s.git('clone', '-q', '--bare', s.repo, sub);
  s.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub');
  s.git('commit', '-qm', 'sub');
  s.store.writeTasks([s.task({ repeat: true })]);
  const fill = 'git -c protocol.file.allow=always submodule update --init -q';
  s.setCli({ write: 'new.txt', script: fill });
  await runTask('task-0001', s.options);
  const last = () => s.store.readState('task-0001').history.at(-1);
  assert.deepEqual([last().warning, last().incomplete], [null, false]);
  s.setCli({ write: 'new.txt', script: `${fill} && cd sub && ${PRIVATE} commit -q --allow-empty -m x` });
  await runTask('task-0001', s.options);
  assert.match(last().warning, /sub is a separate git repository/);
  // On a side branch, which the project does not mention.
  s.setCli({ write: 'new.txt', script: `${fill} && cd sub && git checkout -qb side && ${PRIVATE} commit -q --allow-empty -m x && git checkout -q --detach HEAD~1` });
  await runTask('task-0001', s.options);
  assert.equal(last().incomplete, true);
});

test('without isolation a subfolder and a link are the same project', async t => {
  const s = sandbox(t, { cli: { sleep: 700 } });
  fs.mkdirSync(path.join(s.repo, 'sub'));
  const link = path.join(s.root, 'link');
  fs.symlinkSync(s.repo, link, 'junction');
  s.store.writeTasks([s.repo, path.join(s.repo, 'sub'), link].map((projectDir, i) => s.task({ id: `task-000${i + 1}`, isolation: 'none', projectDir })));
  const opts = { ...s.options, lockPollMs: 50 };
  await Promise.all([1, 2, 3].map(i => runTask(`task-000${i}`, opts)));
  assert.deepEqual(s.calls().map(c => c.end ? 'end' : 'start'), ['start', 'end', 'start', 'end', 'start', 'end']);
});

test('the runner exits even if something keeps a handle open', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const holds = path.join(s.root, 'holds.js');
  fs.writeFileSync(holds, 'if (/runner\\.js$/.test(process.argv[1])) setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, ['--require', holds, path.join(__dirname, '..', 'runner.js'), 'task-0001', '--data', s.dataDir, '--manual'], { env: s.env, windowsHide: true, stdio: 'ignore' });
  t.after(() => child.kill());
  const code = await Promise.race([new Promise(resolve => child.on('exit', resolve)), new Promise(resolve => setTimeout(resolve, 60000, 'still running').unref())]);
  assert.equal(code, 0);
  assert.equal(s.store.readState('task-0001').status, 'succeeded');
});

test('git ignores a repository that the environment points at', async t => {
  const s = sandbox(t);
  const victim = path.join(s.root, 'victim');
  s.git('init', '-q', victim);
  const script = `require(${JSON.stringify(path.join(__dirname, '..', 'git.js'))}).inspectRepo(process.argv[1]).then(repo => console.log(repo.top))`;
  const top = execFileSync(process.execPath, ['-e', script, s.repo], { env: { ...s.env, GIT_DIR: path.join(victim, '.git') }, encoding: 'utf8' }).trim();
  assert.equal(top, s.repo);
});

test('a process left behind by the CLI does not block the result', async t => {
  const s = sandbox(t, { cli: { orphanMs: 90000, output: 'ok' } });
  s.store.writeTasks([s.task()]);
  const started = Date.now();
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.ok(Date.now() - started < 60000);
});

test('a missing CLI is not retried', async t => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ worktreesDir: s.worktreesDir, tools: { claude: { path: 'C:\\nope\\claude.exe' } } }));
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.equal(s.store.readState('task-0001').nextRetryAt, null);
  assert.equal(s.scheduled.at(-1)[0], 'unretry');
});

test('a project folder that is missing or relative is named in the error', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task({ projectDir: path.join(s.root, 'gone'), isolation: 'none' })]);
  await runTask('task-0001', s.options);
  assert.match(s.store.readState('task-0001').lastError, /not found: .*gone/);
  s.store.writeTasks([s.task({ projectDir: 'test', isolation: 'none' })]);
  await runTask('task-0001', s.options);
  assert.match(s.store.readState('task-0001').lastError, /full path/);
  assert.equal(s.calls().length, 0);
});

test('a test run never writes to the fixed branch, but starts from it', async t => {
  const s = sandbox(t, { cli: { write: 'first.txt' } });
  s.store.writeTasks([s.task({ branch: 'my/branch', repeat: true })]);
  await runTask('task-0001', s.options);
  const before = s.git('rev-parse', 'my/branch');
  s.setCli({ write: 'second.txt' });
  await runTask('task-0001', { ...s.options, manual: true });
  const { lastBranch } = s.store.readState('task-0001');
  assert.match(lastBranch, /^auto\/.*-test-/);
  assert.equal(s.git('rev-parse', 'my/branch'), before);
  assert.equal(s.git('rev-parse', `${lastBranch}~1`), before);
});

test('a run without changes leaves no branch behind', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.equal(s.git('branch', '--format=%(refname:short)'), 'main');
  const state = s.store.readState('task-0001');
  assert.equal(state.lastBranch, '');
  assert.equal(state.noChanges, true);
  s.setCli({ write: 'new.txt' });
  await runTask('task-0001', { ...s.options, manual: true });
  assert.equal(s.store.readState('task-0001').noChanges, false);
});

test('a branch that already existed is kept even without changes', async t => {
  const s = sandbox(t);
  s.git('branch', 'my/branch');
  s.store.writeTasks([s.task({ branch: 'my/branch' })]);
  await runTask('task-0001', s.options);
  assert.equal(s.git('branch', '--list', 'my/branch'), 'my/branch');
});

test('the safety retry is known while a task runs and forgotten when it ends', async t => {
  const s = sandbox(t, { cli: { sleep: 800 } });
  s.store.writeTasks([s.task()]);
  const pending = runTask('task-0001', s.options);
  while (!s.calls().length) await new Promise(r => setTimeout(r, 50));
  const during = s.store.readState('task-0001');
  assert.equal(during.status, 'running');
  assert.ok(new Date(during.safetyRetryAt) > new Date());
  assert.equal(during.nextRetryAt, null);
  await pending;
  assert.equal(s.store.readState('task-0001').safetyRetryAt, null);
});

const jsonl = events => events.map(event => JSON.stringify(event)).join('\n');
const SID = '0ebe83b5-612e-443f-aac2-9e951c7e9e82';
const REPORT = jsonl([
  { type: 'system', subtype: 'init', session_id: SID, model: 'claude-x' },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Tudo feito.' }] } },
  { type: 'result', subtype: 'success', is_error: false, result: 'Tudo feito.', total_cost_usd: 0.04, usage: { input_tokens: 10, output_tokens: 20 } }
]);

for (const [name, hours, week] of [['5-hour', 0.91, 0.2], ['weekly', 0.1, 0.9]]) {
  test(`a run with a usage limit stops at it, keeps the work and does not try again: ${name}`, { timeout: 60000 }, async t => {
    const s = sandbox(t, { cli: { write: 'new.txt', output: `${usageLine(0.5, 0.5)}\n${usageLine(hours, week)}`, silent: true, sleep: 50000 } });
    s.store.writeTasks([s.task({ usageLimit: 90 })]);
    assert.equal(await runTask('task-0001', { ...s.options, tickMs: 100 }), 0);
    const state = s.store.readState('task-0001');
    assert.deepEqual([state.status, state.done, state.nextRetryAt], ['succeeded', true, null]);
    assert.match(state.warning, new RegExp(`Stopped at 9[01]% of the ${name} limit`));
    assert.equal(s.git('show', `${state.lastBranch}:new.txt`), 'made by agent');
    const [call] = s.calls();
    assert.ok(!call.args.includes('--max-turns'));
    assert.match(call.args.join(' '), /CLAUDE_SCHEDULER_USAGE/);
  });
}

test('a run with a usage limit that uses all its time is not a failure', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', output: usageLine(0.5, 0.5), silent: true, sleep: 50000 } });
  s.store.writeTasks([s.task({ usageLimit: 90 })]);
  assert.equal(await runTask('task-0001', { ...s.options, timeoutMs: 1500, tickMs: 100 }), 0);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.nextRetryAt], ['succeeded', null]);
  assert.match(state.warning, /Stopped after its longest time/);
});

test('below its usage limit a run ends by itself, and without one the usage does not matter', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', output: usageLine(0.5, 0.89) } });
  s.store.writeTasks([s.task({ usageLimit: 90 })]);
  assert.equal(await runTask('task-0001', { ...s.options, tickMs: 100 }), 0);
  assert.equal(s.store.readState('task-0001').warning, null);
  const other = sandbox(t, { cli: { write: 'new.txt', output: usageLine(0.99, 0.99), sleep: 1000 } });
  other.store.writeTasks([other.task()]);
  assert.equal(await runTask('task-0001', { ...other.options, tickMs: 100 }), 0);
  assert.equal(other.store.readState('task-0001').warning, null);
});

test('the history keeps the details of a run', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', output: REPORT } });
  s.store.writeTasks([s.task({ effort: 'high', permissions: 'auto' })]);
  const base = s.git('rev-parse', 'HEAD');
  assert.equal(await runTask('task-0001', s.options), 0);
  const state = s.store.readState('task-0001');
  const { startedAt, finishedAt, ...run } = state.history[0];
  assert.ok(startedAt < finishedAt);
  assert.deepEqual(run, {
    ok: true, interrupted: false, trigger: 'schedule', tool: 'claude', model: 'claude-sonnet-4-6', effort: 'high', permissions: 'auto',
    branch: state.lastBranch, base, baseBranch: 'main', existing: [], repo: null, sessionId: SID, forkedFrom: null,
    kind: null, error: null, warning: null, incomplete: false, noChanges: false, files: 1, insertions: 1, deletions: 0, commits: 1,
    tokens: { input: 10, output: 20 }, costUsd: 0.04, summary: 'Tudo feito.', logFile: state.logFile, publish: null
  });
  assert.equal(s.git('log', '-1', '--format=%s', state.lastBranch), 'Automated changes (Claude Code)');
  const log = fs.readFileSync(path.join(s.store.logsDir, state.logFile), 'utf8');
  assert.match(log, /Tudo feito/);
  assert.ok(!log.includes('{"'));
});

test('without isolation the history has no numbers about files', async t => {
  const s = sandbox(t, { cli: { output: REPORT } });
  s.store.writeTasks([s.task({ isolation: 'none' })]);
  await runTask('task-0001', s.options);
  const [run] = s.store.readState('task-0001').history;
  assert.deepEqual([run.files, run.insertions, run.deletions, run.commits, run.branch, run.base], [null, null, null, null, '', null]);
});

test('a retry counts the whole branch, from where the first attempt started', async t => {
  const s = sandbox(t, { cli: { code: 7, write: 'partial.txt' } });
  s.store.writeTasks([s.task()]);
  const base = s.git('rev-parse', 'HEAD');
  await runTask('task-0001', s.options);
  s.setCli({ write: 'final.txt' });
  await runTask('task-0001', { ...s.options, retry: true });
  const [first, second] = s.store.readState('task-0001').history;
  assert.deepEqual([first.ok, first.kind, first.commits, first.error], [false, 'error', 1, 'The CLI ended with exit code 7.']);
  assert.deepEqual([second.base, second.baseBranch, second.files, second.commits], [base, 'main', 2, 2]);
});

test('an error in the result of the CLI is a failure even when it exits 0', async t => {
  const s = sandbox(t, { cli: { output: jsonl([{ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Reached maximum number of turns (60)'] }]) } });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 1);
  assert.match(s.store.readState('task-0001').lastError, /maximum number of turns/);
});

test('the agent cannot push, but the runner sends its work and opens a pull request', async t => {
  const s = sandbox(t);
  const gh = s.github();
  s.setCli({ write: 'new.txt', output: REPORT, tolerant: 'git push origin HEAD:refs/heads/stolen', script: 'git fetch origin' });
  s.store.writeTasks([s.task({ github: true, name: 'Private name' })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const state = s.store.readState('task-0001');
  const { publish, branch, commits } = state.history[0];
  assert.equal(commits, 1);
  assert.equal(publish.status, 'published', publish.message);
  assert.equal(gh.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort().join(), [branch, 'main'].sort().join());
  assert.equal(gh.git('rev-parse', branch), publish.commit);
  assert.equal(gh.git('rev-list', '--count', 'main'), '1');
  assert.match(fs.readFileSync(path.join(s.store.logsDir, state.logFile), 'utf8'), /GitHub: pull request opened: https:\/\/github\.com\/test\/repo\/pull\/12/);
});

test('success is saved before publishing, and a failed publish does not change it', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  const gh = s.github({ fail: { 'repo view': 'error connecting to api.github.com' } });
  // The fake gh copies the state as it is when publishing starts.
  const seen = path.join(s.root, 'seen.json');
  const spy = path.join(s.root, 'spy.js');
  fs.writeFileSync(spy, `require('fs').copyFileSync(${JSON.stringify(path.join(s.dataDir, 'state', 'task-0001.json'))}, ${JSON.stringify(seen)}); require(${JSON.stringify(s.env.CLAUDE_SCHEDULER_GH)});`);
  s.store.writeTasks([s.task({ github: true })]);
  assert.equal(await runTask('task-0001', { ...s.options, env: { ...s.env, CLAUDE_SCHEDULER_GH: spy } }), 0);
  const during = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.deepEqual([during.status, during.done, during.history[0].publish.status], ['succeeded', true, 'publishing']);
  const after = s.store.readState('task-0001');
  assert.deepEqual([after.status, after.done, after.lastExitCode], ['succeeded', true, 0]);
  assert.deepEqual([after.history[0].publish.status, after.history[0].publish.reason], ['failed', 'network']);
  assert.ok(gh.calls().length > 0);
});

test('only successful scheduled runs of tasks with GitHub on are sent', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  const gh = s.github();
  const last = () => s.store.readState('task-0001').history.at(-1);
  s.store.writeTasks([s.task({ repeat: true })]);
  await runTask('task-0001', s.options);
  assert.equal(last().publish, null);
  s.store.writeTasks([s.task({ github: true, repeat: true })]);
  await runTask('task-0001', { ...s.options, manual: true });
  assert.equal(last().publish, null);
  s.setCli({ write: 'new.txt', code: 3 });
  await runTask('task-0001', s.options);
  assert.equal(last().publish, null);
  s.setCli({});
  s.store.writeTasks([s.task({ github: true, repeat: true, branch: '' })]);
  await runTask('task-0001', s.options);
  assert.deepEqual([last().publish, last().noChanges], [null, true]);
  assert.equal(gh.calls().length, 0);
});

test('a fixed branch updates its pull request, and is not sent again without new work', async t => {
  const s = sandbox(t, { cli: { write: 'one.txt' } });
  const gh = s.github();
  s.store.writeTasks([s.task({ github: true, repeat: true, branch: 'my/branch' })]);
  const last = () => s.store.readState('task-0001').history.at(-1);
  await runTask('task-0001', s.options);
  assert.equal(last().publish.status, 'published', last().publish.message);
  s.setCli({ write: 'two.txt' });
  await runTask('task-0001', s.options);
  assert.equal(last().publish.status, 'published', last().publish.message);
  assert.deepEqual([last().commits, last().files], [1, 1]);
  assert.equal(gh.prs().length, 1);
  assert.equal(gh.git('rev-list', '--count', 'main..my/branch'), '2');
  s.setCli({});
  await runTask('task-0001', s.options);
  assert.deepEqual([last().publish, last().noChanges], [null, true]);
});

test('other runs of the project may start while the work is being sent', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  s.github();
  const slow = path.join(s.root, 'slow.js');
  fs.writeFileSync(slow, `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); require(${JSON.stringify(s.env.CLAUDE_SCHEDULER_GH)});`);
  s.store.writeTasks([s.task({ github: true })]);
  const pending = runTask('task-0001', { ...s.options, env: { ...s.env, CLAUDE_SCHEDULER_GH: slow } });
  for (let i = 0; i < 600 && s.store.readState('task-0001').history[0]?.publish?.status !== 'publishing'; i++) await new Promise(r => setTimeout(r, 50));
  const release = await acquireLock(s.repo);
  assert.ok(release);
  assert.equal(await acquireLock(s.store.taskKey('task-0001')), null);
  await release();
  assert.equal(await pending, 0);
});

test('history is added only when the task asks for it, and problems with it do not stop the run', async t => {
  const s = sandbox(t);
  const session = { tool: 'claude', id: SID };
  s.store.writeTasks([s.task({ repeat: true }), s.task({ id: 'task-0002', context: true, session })]);
  await runTask('task-0001', s.options);
  assert.equal(s.calls()[0].prompt, 'olá, correção');
  assert.equal(await runTask('task-0002', s.options), 0);
  const call = s.calls().filter(c => c.prompt).at(-1);
  assert.match(call.prompt, /<project-history>[^]*init[^]*Task:\nolá, correção$/);
  assert.ok(!call.args.includes('--resume'));
  assert.match(s.store.readState('task-0002').warning, /chosen session no longer exists/);
});

test('an interrupted run stays in the history after the next one succeeds', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', trigger: 'schedule', attempts: 1 });
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0);
  assert.deepEqual(s.store.readState('task-0001').history.map(run => [run.ok, Boolean(run.interrupted)]), [[false, true], [true, false]]);
});

test('a run on a fixed branch counts only its own work', async t => {
  const s = sandbox(t, { cli: { write: 'one.txt' } });
  s.store.writeTasks([s.task({ repeat: true, branch: 'nightly' })]);
  await runTask('task-0001', s.options);
  s.setCli({});
  await runTask('task-0001', s.options);
  s.setCli({ write: 'three.txt' });
  await runTask('task-0001', s.options);
  assert.deepEqual(s.store.readState('task-0001').history.map(run => [run.files, run.commits, run.noChanges, run.baseBranch]),
    [[1, 1, false, 'main'], [0, 0, true, 'main'], [1, 1, false, 'main']]);
});

// The state a run leaves when it dies: its worktree is registered under a branch.
function interrupted(s, prepare) {
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(s.repo, `f${i}.txt`), 'x\n');
  s.git('add', '-A');
  s.git('commit', '-qm', 'files');
  const branch = 'auto/task-000-half';
  const tree = path.join(s.worktreesDir, 'task-000-half');
  s.git('worktree', 'add', '-q', ...prepare, '-b', branch, tree);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', trigger: 'schedule', attempts: 1, branch, lastBranch: branch, base: s.git('rev-parse', 'HEAD'), baseBranch: 'main' });
  return { branch, tree };
}

test('a worktree that was only half created is completed before the agent starts', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  const { branch, tree } = interrupted(s, ['--no-checkout']);
  fs.writeFileSync(path.join(tree, 'f1.txt'), 'x\n');
  fs.writeFileSync(path.join(s.repo, '.git', 'worktrees', 'task-000-half', 'index.lock'), '');
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0, s.store.readState('task-0001').lastError);
  assert.equal(s.git('diff', '--name-status', 'main', branch), 'A\tnew.txt');
});

// What a git command leaves when it is ended halfway.
const lockIndex = s => {
  const file = path.join(s.root, 'lock.js');
  fs.writeFileSync(file, "const fs = require('fs'); fs.writeFileSync(require('child_process').execSync('git rev-parse --absolute-git-dir').toString().trim() + '/index.lock', ''); fs.writeFileSync(require('child_process').execSync('git rev-parse --absolute-git-dir').toString().trim() + '/HEAD.lock', '');");
  return `"${process.execPath}" "${file}"`;
};

for (const repoName of ['repo', 'projeção']) test(`a stopped run commits despite the locks left in its worktree (${repoName})`, async t => {
  const s = sandbox(t, { repoName });
  s.setCli({ write: 'new.txt', script: lockIndex(s), sleep: 120000 });
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', { ...s.options, timeoutMs: 8000, tickMs: 100 });
  const state = s.store.readState('task-0001');
  assert.equal(state.lastErrorKind, 'timeout');
  assert.doesNotMatch(state.warning || '', /Worktree kept|may still be working/);
  assert.equal(s.git('show', `${state.branch}:new.txt`), 'made by agent');
});

test('a run that ended by itself keeps index.lock', async t => {
  const s = sandbox(t);
  s.setCli({ write: 'new.txt', script: lockIndex(s) });
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', s.options);
  assert.match(s.store.readState('task-0001').warning, /Worktree kept[\s\S]*index\.lock/);
});

test('a worktree in a folder with accents is removed after the run', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  const settings = path.join(s.store.dataDir, 'settings.json');
  const worktreesDir = path.join(s.root, 'cópias');
  fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, 'utf8')), worktreesDir }));
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.deepEqual(fs.readdirSync(worktreesDir), []);
});

test('an unclear mix of missing and changed files stops the run before the agent', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  const { branch, tree } = interrupted(s, ['--no-checkout']);
  fs.writeFileSync(path.join(tree, 'f1.txt'), 'half');
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 1);
  assert.match(s.store.readState('task-0001').lastError, /was not created completely/);
  assert.equal(s.calls().length, 0);
  assert.equal(s.git('rev-parse', branch), s.git('rev-parse', 'main'));
  assert.equal(fs.readFileSync(path.join(tree, 'f1.txt'), 'utf8'), 'half');
});

test('files the agent deleted before an interruption stay deleted', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const child = spawnRunner(s, { sleep: 60000, script: 'del a.txt' });
  t.after(() => child.kill());
  await untilCalled(s);
  child.kill();
  await new Promise(resolve => child.on('exit', resolve));
  s.setCli({ write: 'new.txt' });
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0, s.store.readState('task-0001').lastError);
  assert.equal(s.git('diff', '--name-status', 'main', s.store.readState('task-0001').branch), 'D\ta.txt\nA\tnew.txt');
});

// A run in its own process, so that it can die alone.
function spawnRunner(s, cli) {
  s.setCli(cli);
  const script = `const { createStore } = require(${JSON.stringify(path.resolve(__dirname, '../store'))});
    const none = async () => {};
    require(${JSON.stringify(path.resolve(__dirname, '../runner'))}).runTask('task-0001', { store: createStore(process.argv[1]), keepAwake: false, scheduler: { registerRetry: none, unregisterRetry: none, disable: none } });`;
  return spawn(process.execPath, ['-e', script, s.dataDir], { env: s.env, windowsHide: true, stdio: 'ignore' });
}
async function untilCalled(s) {
  for (let i = 0; i < 1200 && !s.calls().length; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(s.calls().length, 1);
  // The script of the fake runs after it records the call.
  await new Promise(r => setTimeout(r, 1500));
}
const isAlive = pid => { try { return process.kill(pid, 0); } catch { return false; } };
// Windows soon gives the number of an ended process to another program.
const isAgent = pid => execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8' }).includes('fake-cli.js');

test('an agent that survived its runner is ended before the next one starts', async t => {
  const s = sandbox(t);
  // Behind a .cmd file, as npm installs them, the agent survives.
  const shim = path.join(s.root, 'shim.cmd');
  fs.writeFileSync(shim, `@"${process.execPath}" "${path.join(__dirname, 'helpers', 'fake-cli.js')}" %*\r\n`);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ worktreesDir: s.worktreesDir, tools: { claude: { path: shim } } }));
  s.store.writeTasks([s.task()]);
  const child = spawnRunner(s, { sleep: 120000 });
  await untilCalled(s);
  const [{ pid, at }] = s.calls();
  t.after(() => { child.kill(); if (isAgent(pid)) process.kill(pid); });
  const agent = () => JSON.parse(fs.readFileSync(path.join(s.dataDir, 'state', 'task-0001.json'), 'utf8')).agent;
  for (let i = 0; i < 400 && agent().to < at; i++) await new Promise(r => setTimeout(r, 50));
  child.kill();
  await new Promise(resolve => child.on('exit', resolve));
  assert.equal(isAgent(pid), true);
  s.setCli({});
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0, s.store.readState('task-0001').lastError);
  assert.equal(isAgent(pid), false);
  assert.equal(s.store.readState('task-0001').agent, null);
});

test('a process that may or may not be the old agent is never ended', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task({ repeat: true })]);
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  t.after(() => other.kill());
  // The same number, but no start time: it cannot be told apart.
  s.store.writeState('task-0001', { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', attempts: 1, agent: { pid: other.pid } });
  assert.equal(await runTask('task-0001', s.options), 1);
  assert.match(s.store.readState('task-0001').lastError, new RegExp(`process ${other.pid}(, node\\.exe)?\\)`));
  assert.equal(s.calls().length, 0);
  // Another start time: the number was given to another program, and the old agent is gone.
  s.store.writeState('task-0001', { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', attempts: 1, agent: { pid: other.pid, from: 1000, to: 2000 } });
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.equal(isAlive(other.pid), true);
});

test('a finish time in the future does not skip runs', async t => {
  const s = sandbox(t);
  const later = new Date(Date.now() + 26 * 3600000).toISOString();
  s.store.writeTasks([s.task({ repeat: true })]);
  s.store.writeState('task-0001', { status: 'succeeded', done: true, trigger: 'schedule', startedAt: later, finishedAt: later });
  await runTask('task-0001', s.options);
  s.store.writeState('task-0001', { status: 'failed', attempts: 1, trigger: 'schedule', startedAt: later, finishedAt: later, nextRetryAt: later });
  await runTask('task-0001', { ...s.options, retry: true });
  assert.equal(s.calls().filter(c => c.prompt).length, 2);
});

test('a process left in the worktree does not make finished work incomplete', async t => {
  const s = sandbox(t);
  // It must outlast every attempt to delete the folder, however slow the computer is.
  const orphanFile = path.join(s.root, 'orphan.txt');
  s.setCli({ write: 'new.txt', orphanMs: 300000, orphanHere: true, orphanFile });
  s.github();
  s.store.writeTasks([s.task({ github: true })]);
  try { assert.equal(await runTask('task-0001', s.options), 0); } finally { process.kill(Number(fs.readFileSync(orphanFile, 'utf8'))); }
  const [run] = s.store.readState('task-0001').history;
  assert.match(run.warning, /could not be deleted/);
  assert.equal(run.incomplete, false);
  assert.equal(run.publish.status, 'published', run.publish.message);
});

test('two warnings are both shown, and only missing work blocks publishing', async t => {
  const inner = 'git init -q inner && cd inner && git -c user.name=a -c user.email=a@example.invalid commit -q --allow-empty -m x && echo hi> f.txt';
  const s = sandbox(t, { cli: { write: 'new.txt', script: inner } });
  const hub = s.github();
  s.store.writeTasks([s.task({ github: true, session: { tool: 'claude', id: SID } })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const [run] = s.store.readState('task-0001').history;
  assert.match(run.warning, /Worktree kept[^]*session no longer exists/);
  assert.deepEqual([run.incomplete, run.publish.status, run.publish.reason], [true, 'blocked', 'incomplete']);
  assert.equal(hub.calls().length, 0);
});

test('a folder link to files outside the project does not bring them into the branch', async t => {
  const s = sandbox(t);
  const outside = path.join(s.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
  s.setCli({ junction: outside, write: 'new.txt' });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.equal(s.git('diff', '--name-only', 'main', s.store.readState('task-0001').branch), 'new.txt');
  assert.equal(fs.readFileSync(path.join(outside, 'private.txt'), 'utf8'), 'private');
});

test('a state file that cannot be read postpones the run instead of starting over', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const store = { ...s.store, readState: () => { throw new Error('Cannot read task-0001.json: EBUSY'); } };
  assert.equal(await runTask('task-0001', { ...s.options, store }), 3);
  assert.deepEqual([s.calls().length, s.scheduled.map(x => x[0])], [0, ['retry']]);
});
});

test('a task with invalid values fails before the agent starts', async t => {
  const s = sandbox(t);
  for (const [change, message] of [[{ model: '--foo' }, /Invalid MODEL/], [{ effort: 'insane' }, /Invalid EFFORT/], [{ prompt: ' ' }, /Enter what the task should do/], [{ tool: 'x' }, /Invalid TOOL/]]) {
    s.store.writeTasks([s.task({ enabled: false, ...change })]);
    assert.notEqual(await runTask('task-0001', { ...s.options, manual: true }), 0);
    assert.match(s.store.readState('task-0001').lastError, message);
  }
  assert.equal(s.calls().length, 0);
});

test('a run records signs of life and which start of Windows it was', async t => {
  const s = sandbox(t, { cli: { sleep: 400 } });
  s.store.writeTasks([s.task()]);
  const options = { ...s.options, aliveMs: 50, env: { ...s.env, CLAUDE_SCHEDULER_LAUNCH: 'L1' } };
  assert.equal(await runTask('task-0001', options), 0);
  const state = s.store.readState('task-0001');
  assert.equal(state.launch, 'L1');
  const alive = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'state', 'task-0001.alive'), 'utf8'));
  assert.equal(alive.startedAt, state.startedAt);
  assert.ok(Date.parse(alive.seen) - Date.parse(state.startedAt) >= 300);
});

test('a late start is a warning', async t => {
  const s = sandbox(t);
  const planned = new Date(Date.now() - 30 * 60000);
  s.store.writeTasks([s.task({ triggerTime: planned.toTimeString().slice(0, 5) })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const state = s.store.readState('task-0001');
  assert.match(state.warning, /^Started (29|30|31) minutes late; .*asleep or off/);
  assert.equal(state.history[0].warning, state.warning);
  assert.equal(state.status, 'succeeded');
});

for (const kind of ['uncaughtException', 'unhandledRejection'])
  test(`an ${kind} reaches the log, and the exit code is not 0`, async t => {
    const s = sandbox(t, { cli: { sleep: 3000 } });
    s.store.writeTasks([s.task()]);
    // No test may ask this computer to stay awake.
    const preload = path.join(s.root, 'crash.js');
    fs.writeFileSync(preload, `
      require(${JSON.stringify(path.resolve(__dirname, '../cli'))}).keepAwake = () => () => {};
      const fs = require('fs');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(path.join(s.root, 'calls.jsonl'))})) return;
        clearInterval(timer);
        ${kind === 'uncaughtException' ? "throw new Error('boom');" : "Promise.reject(new Error('boom'));"}
      }, 20);`);
    const child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../runner.js'), 'task-0001', '--data', s.dataDir, '--manual'],
      { env: s.env, windowsHide: true, stdio: 'ignore' });
    const code = await new Promise(resolve => child.on('close', resolve));
    assert.equal(code, 1);
    const [log] = fs.readdirSync(s.store.logsDir);
    assert.match(fs.readFileSync(path.join(s.store.logsDir, log), 'utf8'), /ERROR \(crash\): Error: boom[\s\S]* at /);
  });

test('booking a retry starts the helper that keeps the computer awake', async t => {
  const s = sandbox(t, { cli: { code: 1 } });
  s.store.writeTasks([s.task({ stayAwake: true })]);
  const seen = [];
  const startAwake = () => {
    const state = s.store.readState('task-0001', { held: true });
    seen.push(state.nextRetryAt || state.safetyRetryAt);
    throw new Error('it must not matter');
  };
  assert.equal(await runTask('task-0001', { ...s.options, startAwake }), 1);
  assert.equal(seen.length, 2); // the safety retry, then the next attempt
  assert.ok(seen.every(Boolean));
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', { ...s.options, startAwake, retry: true });
  assert.equal(seen.length, 2);
});

// ---- the watch that continues an interrupted run

const names = s => s.scheduled.map(([name, , attempt]) => (typeof attempt === 'number' ? `${name} ${attempt}` : name));
const watched = s => ({ ...s.options, env: { ...s.env, CLAUDE_SCHEDULER_WATCH: '1' } });
const interrupted = changes => ({ status: 'running', startedAt: '2026-12-22T05:00:00.000Z', trigger: 'schedule', attempts: 1, history: [], ...changes });

test('a run books the watch beside the safety retry and removes both at its normal end', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  s.store.writeTasks([s.task()]);
  assert.equal(await runTask('task-0001', watched(s)), 0);
  assert.deepEqual(names(s), ['retry 1', 'watch', 'unretry 1', 'unwatch', 'disable']);
});

test('a manual run, the last attempt, and a VBS that cannot watch book none', async t => {
  const s = sandbox(t, { cli: { code: 7 } });
  s.store.writeTasks([s.task()]);
  await runTask('task-0001', { ...watched(s), manual: true });
  s.store.writeState('task-0001', { status: 'failed', done: false, attempts: 3 });
  await runTask('task-0001', { ...watched(s), retry: true });
  s.store.deleteState('task-0001');
  await runTask('task-0001', s.options);
  assert.ok(!names(s).includes('watch'));
});

test('watch does nothing while the run is alive', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', interrupted());
  const release = await acquireLock(s.store.taskKey('task-0001'));
  assert.equal(await runTask('task-0001', { ...watched(s), watch: true, lockWaitMs: 300, lockPollMs: 50 }), 0);
  await release();
  assert.deepEqual([s.scheduled, s.calls(), fs.existsSync(s.store.logsDir)], [[], [], false]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'state', 'task-0001.json'))).status, 'running');
});

test('watch continues on the branch, keeping uncommitted files', async t => {
  const s = sandbox(t, { cli: { write: 'second.txt' } });
  s.store.writeTasks([s.task()]);
  const branch = 'auto/task-000-interrupted';
  const left = path.join(s.worktreesDir, 'left');
  s.git('worktree', 'add', '-q', '-b', branch, left);
  fs.writeFileSync(path.join(left, 'first.txt'), 'not committed');
  s.store.writeState('task-0001', interrupted({ branch, lastBranch: branch, base: s.git('rev-parse', 'HEAD'), baseBranch: 'main' }));
  assert.equal(await runTask('task-0001', { ...watched(s), watch: true }), 0);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.attempts, state.trigger, state.branch], ['succeeded', 2, 'retry', branch]);
  assert.equal(s.git('show', `${branch}:first.txt`), 'not committed');
  assert.equal(s.git('show', `${branch}:second.txt`), 'made by agent');
  assert.deepEqual(state.history.map(run => Boolean(run.interrupted)), [true, false]);
  // The safety retry of the interrupted run goes once the new one is booked. The watch is this very
  // start, so it is left for its next one to remove.
  assert.deepEqual(names(s), ['retry 2', 'unretry 1', 'unretry 2', 'disable']);
  s.scheduled.length = 0;
  assert.equal(await runTask('task-0001', { ...watched(s), watch: true }), 0);
  assert.deepEqual(names(s), ['unwatch']);
  assert.equal(s.calls().filter(call => call.prompt).length, 1);
});

test('the safety retry is unchanged while the new one cannot be booked', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', interrupted());
  s.scheduler.registerRetry = async () => { throw new Error('no'); };
  assert.equal(await runTask('task-0001', { ...watched(s), watch: true }), 0);
  assert.ok(!names(s).includes('unretry 1'));
});

for (const [name, task, state] of [
  ['the run ended', {}, { status: 'failed', attempts: 1 }],
  ['no attempts are left', {}, interrupted({ attempts: 4 })],
  ['the task is disabled', { enabled: false }, interrupted()],
  ['it was a manual run', {}, interrupted({ trigger: 'manual' })]
]) test(`watch removes itself and runs nothing when ${name}`, async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task(task)]);
  s.store.writeState('task-0001', state);
  assert.equal(await runTask('task-0001', { ...watched(s), watch: true }), 0);
  assert.deepEqual([names(s), s.calls()], [['unwatch'], []]);
});

test('watch never starts beside an agent it cannot end', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true });
  t.after(() => other.kill());
  s.store.writeState('task-0001', interrupted({ agent: { pid: other.pid } }));
  assert.equal(await runTask('task-0001', { ...watched(s), watch: true }), 0);
  assert.deepEqual([s.scheduled, s.calls()], [[], []]);
  assert.equal(s.store.readState('task-0001', { held: true }).attempts, 1);
});

// ---- the usage limit, when there was no work

const limitResult = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit" });
const once = { days: [], runDate: '2099-01-01' };
const hoursFromNow = iso => Math.round((new Date(iso) - Date.now()) / 3600000);

for (const [name, hours, week, wait] of [['5-hour', 0.92, 0.2, 5], ['weekly', 0.95, 0.92, 24]]) {
  test(`starting above the ${name} limit is not done and is booked later`, { timeout: 60000 }, async t => {
    const s = sandbox(t, { cli: { output: usageLine(hours, week), silent: true, sleep: 50000 } });
    s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
    assert.equal(await runTask('task-0001', { ...s.options, tickMs: 100 }), 0);
    const state = s.store.readState('task-0001');
    assert.deepEqual([state.status, state.done, state.attempts, state.lastError], ['pending', false, 0, null]);
    assert.equal(state.warning, `Did not run: the ${name} limit was already at 92%.`);
    assert.equal(hoursFromNow(state.nextRetryAt), wait);
    assert.deepEqual(names(s), ['retry 1', 'retry 0', 'unretry 1']);
    const [run] = state.history;
    assert.deepEqual([run.ok, run.notRun, run.error, run.publish], [false, true, null, null]);
  });
}

test('a repeating task above the limit waits for its next date, and a manual run books nothing', async t => {
  const s = sandbox(t, { cli: { output: `${usageLine(0.93, 0.2)}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ usageLimit: 90, repeat: true })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  let state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, state.attempts, state.nextRetryAt], ['pending', false, 0, null]);
  assert.deepEqual(names(s), ['retry 1', 'unretry 1']);
  s.scheduled.length = 0;
  s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
  assert.equal(await runTask('task-0001', { ...s.options, manual: true }), 0);
  state = s.store.readState('task-0001');
  assert.deepEqual([state.done, state.nextRetryAt, names(s)], [false, null, []]);
  assert.match(state.warning, /^Did not run/);
});

test('a later attempt above the limit uses no attempt, and stays on its branch', async t => {
  const s = sandbox(t, { cli: { output: `${usageLine(0.93, 0.2)}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
  s.git('branch', 'auto/earlier');
  s.store.writeState('task-0001', { status: 'failed', done: false, attempts: 2, branch: 'auto/earlier' });
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.attempts, state.branch], [2, 'auto/earlier']);
  assert.ok(state.nextRetryAt);
  assert.deepEqual(names(s), ['retry 3', 'retry 2', 'unretry 3']);
});

test('the safety retry stays when the start after the limit cannot be booked', async t => {
  const s = sandbox(t, { cli: { output: limitResult, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
  const book = s.scheduler.registerRetry;
  s.scheduler.registerRetry = async (...args) => { if (args[1] === 0) throw new Error('no'); return book(...args); };
  await runTask('task-0001', s.options);
  const state = s.store.readState('task-0001');
  assert.equal(hoursFromNow(state.nextRetryAt), 6);
  assert.deepEqual(names(s), ['retry 1']);
});

test('the limit of the CLI without any change did not run', async t => {
  const s = sandbox(t, { cli: { output: `${usageLine(0.89, 0.2)}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
  await runTask('task-0001', s.options);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, hoursFromNow(state.nextRetryAt)], ['pending', false, 5]);
  assert.equal(state.warning, 'Did not run: the usage limit was reached.');
});

test('the real limit between two checks, after some work, is a success without retry', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', output: `${usageLine(0.89, 0.2)}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
  assert.equal(await runTask('task-0001', s.options), 0);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, state.nextRetryAt, state.lastError], ['succeeded', true, null, null]);
  assert.match(state.warning, /reached the usage limit.*may not be finished/);
  assert.equal(s.git('show', `${state.lastBranch}:new.txt`), 'made by agent');
});

test('no usage readings warns', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt' } });
  s.store.writeTasks([s.task({ usageLimit: 90 })]);
  await runTask('task-0001', s.options);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done], ['succeeded', true]);
  assert.match(state.warning, /No usage readings/);
});

test('without git, the limit of the CLI after no work did not run', async t => {
  const s = sandbox(t, { cli: { output: `${usageLine(0.7, 0.2)}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 80, isolation: 'none' })]);
  await runTask('task-0001', s.options);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, hoursFromNow(state.nextRetryAt)], ['pending', false, 5]);
});

test('without git, a run that used a tool and then met the limit is done', async t => {
  const used = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } });
  const s = sandbox(t, { cli: { output: `${usageLine(0.7, 0.2)}\n${used}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 80, isolation: 'none' })]);
  await runTask('task-0001', s.options);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, state.nextRetryAt], ['succeeded', true, null]);
});

test('a limit message in plain text after events is the usage limit', async t => {
  const s = sandbox(t, { cli: { write: 'new.txt', output: `${usageLine(0.7, 0.2)}\nYou've hit your session limit · resets 5pm`, silent: true, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 80 })]);
  await runTask('task-0001', s.options);
  const state = s.store.readState('task-0001');
  assert.deepEqual([state.status, state.done, state.nextRetryAt], ['succeeded', true, null]);
  assert.match(state.warning, /reached the usage limit/);
});

test('a watch that cannot continue records why, for the page', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true });
  t.after(() => other.kill());
  s.store.writeState('task-0001', interrupted({ agent: { pid: other.pid } }));
  await runTask('task-0001', { ...watched(s), watch: true });
  const state = s.store.readState('task-0001');
  assert.match(state.warning, new RegExp(`cannot continue yet.*process ${other.pid}\\b`));
  assert.equal(state.history.at(-1).warning, undefined);
});

test('did not run says that the branch holds work of an earlier attempt', async t => {
  const s = sandbox(t, { cli: { output: `${usageLine(0.93, 0.2)}\n${limitResult}`, code: 1 } });
  s.store.writeTasks([s.task({ ...once, usageLimit: 90 })]);
  const base = s.git('rev-parse', 'HEAD');
  s.git('branch', 'auto/earlier', s.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'earlier work'));
  s.store.writeState('task-0001', { status: 'failed', done: false, attempts: 1, branch: 'auto/earlier', base, baseBranch: 'main' });
  await runTask('task-0001', { ...s.options, retry: true });
  assert.equal(s.store.readState('task-0001').warning, 'Did not run: the 5-hour limit was already at 93%. The branch holds work already done.');
});
