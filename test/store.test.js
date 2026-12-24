'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { acquireLock, createStore } = require('../store');
const { sandbox } = require('./helpers/sandbox');

// Node 24.13 deletes nothing, without an error, when fs.rmSync gets a path with accents.
test('files are deleted in folders with accents, so nothing uses fs.rmSync', t => {
  const dir = path.join(sandbox(t).root, 'configuração');
  fs.mkdirSync(dir);
  const store = createStore(dir);
  store.writeState('x', { status: 'failed' });
  store.deleteState('x');
  store.deleteState('x');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'state')), []);
  const app = path.join(__dirname, '..');
  for (const name of fs.readdirSync(app).filter(name => name.endsWith('.js'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(app, name), 'utf8'), /fs\.rmSync\(/, name);
  }
});

test('tasks and state round-trip and leave no temporary files', t => {
  const { store, dataDir } = sandbox(t);
  assert.deepEqual(store.readTasks(), []);
  store.writeTasks([{ id: 'x', name: 'João' }]);
  assert.equal(store.readTasks()[0].name, 'João');
  store.writeState('x', { status: 'failed' });
  assert.equal(store.readState('x').status, 'failed');
  assert.ok(!fs.readdirSync(dataDir).some(f => f.endsWith('.tmp')));
});

test('a run is in progress only while its process holds the task lock', async t => {
  const { store } = sandbox(t);
  store.writeState('x', { status: 'running' });
  assert.equal(store.readState('x').status, 'interrupted');
  const release = await acquireLock(store.taskKey('x'));
  assert.equal(store.readState('x').status, 'running');
  await release();
  assert.equal(store.readState('x').status, 'interrupted');
});

test('lock: exclusive and case-insensitive', async t => {
  const { repo } = sandbox(t);
  const release = await acquireLock(repo);
  assert.equal(await acquireLock(repo.toUpperCase()), null);
  const waiting = acquireLock(repo, { waitMs: 5000, pollMs: 20 });
  await release();
  await (await waiting)();
});

test('lock: only one of many processes gets it, and killing that process frees it', async t => {
  const { repo } = sandbox(t);
  const script = `require(${JSON.stringify(path.resolve(__dirname, '../store'))}).acquireLock(process.argv[1])
    .then(r => { console.log(r ? 'held' : 'busy'); setInterval(() => {}, 1000); })`;
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['-e', script, repo], { windowsHide: true }));
  t.after(() => children.forEach(child => child.kill()));
  const said = await Promise.all(children.map(child => new Promise(r => child.stdout.once('data', d => r(String(d).trim())))));
  assert.equal(said.filter(x => x === 'held').length, 1);
  assert.equal(await acquireLock(repo), null);
  children[said.indexOf('held')].kill();
  const release = await acquireLock(repo, { waitMs: 5000, pollMs: 50 });
  assert.ok(release);
  await release();
});

test('a damaged state file is set aside instead of blocking every task', t => {
  const { store, dataDir } = sandbox(t);
  store.writeState('x', { status: 'failed' });
  fs.writeFileSync(path.join(dataDir, 'state', 'x.json'), Buffer.alloc(20));
  assert.equal(store.readState('x').status, 'pending');
  assert.ok(fs.readdirSync(path.join(dataDir, 'state')).some(f => f.includes('damaged')));
  // The task may have finished already, so the user must know until there is a new record.
  assert.match(store.readState('x').warning, /record of this task was damaged/i);
  store.writeState('x', { status: 'succeeded', warning: null });
  assert.equal(store.readState('x').warning, null);
  assert.equal(store.readState('never-ran').warning, undefined);
});

test('worktrees live outside the app by default, so its CLAUDE.md is not picked up', t => {
  const { dataDir, worktreesDir, store } = sandbox(t);
  assert.equal(store.worktreesDir(), worktreesDir);
  fs.rmSync(path.join(dataDir, 'settings.json'));
  assert.ok(!store.worktreesDir().toLowerCase().startsWith(path.resolve(__dirname, '..').toLowerCase()));
  assert.ok(!store.worktreesDir().startsWith(dataDir));
});

test('an interrupted run shows its safety retry and enters the history once', t => {
  const { store } = sandbox(t);
  const later = new Date(Date.now() + 3600000).toISOString();
  store.writeState('x', { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', trigger: 'schedule', lastBranch: 'auto/x', safetyRetryAt: later, history: [] });
  const state = store.readState('x');
  assert.equal(state.status, 'interrupted');
  assert.equal(state.nextRetryAt, later);
  assert.deepEqual(state.history, [{ startedAt: '2026-12-22T05:00:00.000Z', finishedAt: null, ok: false, interrupted: true, trigger: 'schedule', branch: 'auto/x' }]);
  store.writeState('x', state);
  assert.equal(store.readState('x').history.length, 1);
});

test('an interrupted run keeps its log, the exit code and when it was last seen', t => {
  const { store, dataDir } = sandbox(t);
  const startedAt = '2026-12-22T05:00:00.000Z';
  const seen = '2026-12-22T05:07:00.000Z';
  store.writeState('x', { status: 'running', startedAt, trigger: 'schedule', logFile: 'a.log', launch: 'L1', history: [] });
  store.writeAlive('x', startedAt, new Date(seen));
  fs.writeFileSync(path.join(dataDir, 'state', 'x.exit'), 'L1\r\n1\r\n');
  const [run] = store.readState('x').history;
  assert.deepEqual([run.logFile, run.exitCode, run.lastSeen], ['a.log', 1, seen]);
  store.deleteState('x');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'state')), []);
});

test('the records of an older run are not used', t => {
  const { store, dataDir } = sandbox(t);
  store.writeState('x', { status: 'running', startedAt: '2026-12-23T05:00:00.000Z', launch: 'L2', history: [] });
  store.writeAlive('x', '2026-12-22T05:00:00.000Z');
  fs.writeFileSync(path.join(dataDir, 'state', 'x.exit'), 'L1\r\n1\r\n');
  const read = () => store.readState('x').history[0];
  assert.deepEqual([read().exitCode, read().lastSeen], [undefined, undefined]);
  // Damaged records, or a run that was not started by Windows.
  fs.writeFileSync(path.join(dataDir, 'state', 'x.alive'), 'not json');
  fs.writeFileSync(path.join(dataDir, 'state', 'x.exit'), 'undefined\r\n');
  store.writeState('x', { status: 'running', startedAt: '2026-12-23T05:00:00.000Z', history: [] });
  assert.deepEqual([read().exitCode, read().lastSeen], [undefined, undefined]);
});

test('sending to GitHub that was cut short is read as failed, and the result stays', async t => {
  const { store } = sandbox(t);
  const run = publish => ({ startedAt: '2026-12-22T05:00:00.000Z', finishedAt: '2026-12-22T05:10:00.000Z', ok: true, publish });
  const publishing = { status: 'publishing', reason: null, message: null, files: [], branch: 'auto/x' };
  store.writeState('x', { status: 'succeeded', done: true, history: [run(null), run(publishing)] });
  const release = await acquireLock(store.taskKey('x'));
  assert.equal(store.readState('x').history[1].publish.status, 'publishing');
  assert.equal(store.readState('x', { held: true }).history[1].publish.status, 'failed');
  await release();
  const state = store.readState('x');
  assert.equal(state.done, true);
  assert.equal(state.status, 'succeeded');
  assert.equal(state.history[0].publish, null);
  assert.deepEqual(state.history[1].publish, { ...publishing, status: 'failed', reason: 'interrupted', message: 'Sending to GitHub was interrupted.' });
});

test('files with a byte order mark are read', t => {
  const { store, dataDir } = sandbox(t);
  const save = (name, value, encoding) => {
    fs.mkdirSync(path.dirname(path.join(dataDir, name)), { recursive: true });
    fs.writeFileSync(path.join(dataDir, name), `\ufeff${JSON.stringify(value)}`, encoding);
  };
  for (const encoding of ['utf8', 'utf16le']) {
    save('tasks.json', [{ id: 'x', name: 'João' }], encoding);
    save('settings.json', { worktreesDir: 'C:\\w' }, encoding);
    save('state/x.json', { status: 'succeeded', done: true }, encoding);
    assert.equal(store.readTasks()[0].name, 'João');
    assert.equal(store.worktreesDir(), 'C:\\w');
    assert.equal(store.readState('x').done, true);
  }
});

test('a file in use is read again, then reported, and never set aside', t => {
  const { store, dataDir } = sandbox(t);
  store.writeState('x', { status: 'succeeded', done: true });
  const { readFileSync } = fs;
  let failures = 3;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (String(args[0]).endsWith('x.json') && failures-- > 0) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    return readFileSync(...args);
  });
  assert.equal(store.readState('x').done, true);
  failures = Infinity;
  assert.throws(() => store.readState('x'), /Cannot read x\.json: EBUSY/);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'state')), ['x.json']);
});

test('a wrong entry in tasks.json is named', t => {
  const { store } = sandbox(t);
  const good = { id: 'one' };
  for (const [tasks, message] of [[[good, null], /entry 2 is not a task/], [[{ name: 'x' }], /entry 1 is not a task/], [[good, { id: '..\\..\\x' }], /entry 2 is not a task/], [[good, good], /entry 2 has the same id/], [{}, /not a list/]]) {
    store.writeTasks(tasks);
    assert.throws(() => store.readTasks(), message);
  }
});

test('wrong entries in a history are left out', t => {
  const { store } = sandbox(t);
  const run = { startedAt: 'x', ok: true };
  for (const [history, expected] of [[[null, run, 3], [run]], [null, []], [{}, []]]) {
    fs.mkdirSync(path.dirname(store.taskKey('one')), { recursive: true });
    fs.writeFileSync(store.taskKey('one'), JSON.stringify({ status: 'succeeded', history }));
    assert.deepEqual(store.readState('one').history, expected);
  }
});
