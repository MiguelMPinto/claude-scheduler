'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { acquireLock } = require('../store');
const { sandbox } = require('./helpers/sandbox');
const { runTask } = require('../runner');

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
    assert.equal(await runTask('task-0001', s.options), 0);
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
  await runTask('task-0001', s.options);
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
  const s = sandbox(t, { cli: { sleep: 30000 } });
  s.store.writeTasks([s.task()]);
  const started = Date.now();
  assert.notEqual(await runTask('task-0001', { ...s.options, timeoutMs: 800, tickMs: 100 }), 0);
  assert.ok(Date.now() - started < 15000);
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
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ tools: { claude: { path: 'C:\\nope\\claude.exe' }, codex: { path: path.join(__dirname, 'helpers', 'fake-cli.js') } } }));
  s.store.writeTasks([s.task(), s.task({ id: 'task-0002', tool: 'codex', model: '' })]);
  assert.notEqual(await runTask('task-0001', s.options), 0);
  assert.match(s.store.readState('task-0001').lastError, /not found/);
  assert.equal(await runTask('task-0002', s.options), 0);
});

test('runs npm-style .cmd shims, with spaces and quotes in the arguments', async t => {
  const s = sandbox(t);
  const shim = path.join(s.root, 'my shim.cmd');
  fs.writeFileSync(shim, `@"${process.execPath}" "${path.join(__dirname, 'helpers', 'fake-cli.js')}" %*\r\n`);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ tools: { claude: { path: shim } } }));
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

test('the finished schedule is disabled before the task is reported as done', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  let status;
  s.scheduler.disable = async () => { status = s.store.readState('task-0001').status; };
  await runTask('task-0001', s.options);
  assert.equal(status, 'running');
});

test('a process left behind by the CLI does not block the result', async t => {
  const s = sandbox(t, { cli: { orphanMs: 20000, output: 'ok' } });
  s.store.writeTasks([s.task()]);
  const started = Date.now();
  assert.equal(await runTask('task-0001', s.options), 0);
  assert.ok(Date.now() - started < 15000);
});

test('a missing CLI is not retried', async t => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify({ tools: { claude: { path: 'C:\\nope\\claude.exe' } } }));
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

test('an interrupted run stays in the history after the next one succeeds', async t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task()]);
  s.store.writeState('task-0001', { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', trigger: 'schedule', attempts: 1 });
  assert.equal(await runTask('task-0001', { ...s.options, retry: true }), 0);
  assert.deepEqual(s.store.readState('task-0001').history.map(run => [run.ok, Boolean(run.interrupted)]), [[false, true], [true, false]]);
});
});
