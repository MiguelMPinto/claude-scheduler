'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { acquireLock } = require('../store');
const { sandbox } = require('./helpers/sandbox');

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
