'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { acquireLock } = require('../store');
const { sandbox } = require('./helpers/sandbox');
const { createApp } = require('../app');

const TOKEN = 'test-token';

async function server(t, { fail = {}, pickFolder } = {}) {
  const s = sandbox(t);
  const windows = new Map(); // what Task Scheduler would hold
  const step = (name, action) => async (...args) => {
    if (fail[name]) throw new Error(`${name} failed`);
    return action(...args);
  };
  const scheduler = {
    register: step('register', task => { windows.set(task.taskSchedulerName, `${task.triggerTime} ${task.days} ${task.runDate || ''}`.trim()); }),
    unregister: step('unregister', task => { for (const n of [...windows.keys()]) if (n === task.taskSchedulerName || n.startsWith(`${task.taskSchedulerName}-retry`)) windows.delete(n); }),
    unregisterRetries: step('unregisterRetries', task => { for (const n of [...windows.keys()]) if (n.startsWith(`${task.taskSchedulerName}-retry`)) windows.delete(n); }),
    registerRetry: step('registerRetry', (task, attempt, at) => { windows.set(`${task.taskSchedulerName}-retry${attempt}`, at.toISOString()); }),
    remove: step('remove', name => { windows.delete(name); }),
    list: async () => [...windows.keys()].map(name => ({ name, state: 'Ready' }))
  };
  const started = [];
  const app = createApp({ store: s.store, scheduler, token: TOKEN, startRunner: id => started.push(id), pickFolder, now: () => new Date(2026, 11, 22, 12, 0) });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const { port } = listener.address();
  const request = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: url,
      headers: { 'X-Scheduler-Token': TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }
    }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => {
        const events = text.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)));
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json, task: events.find(e => e.done)?.task, error: events.find(e => e.type === 'error')?.msg });
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  const input = (x = {}) => ({
    name: 'T', projectDir: s.repo, triggerTime: '05:00', tool: 'claude', model: 'claude-sonnet-4-6',
    days: ['daily'], isolation: 'worktree', branch: '', repeat: false, prompt: 'p', enabled: true, ...x
  });
  return { ...s, scheduler, windows, fail, started, request, input, port };
}

test('creating a task registers it and stores it', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  assert.equal(s.windows.get(task.taskSchedulerName), '05:00 daily');
  assert.equal(s.store.readTasks().length, 1);
  assert.ok(fs.existsSync(s.store.vbsPath(task.id)));
  const [listed] = (await s.request('GET', '/api/tasks')).json;
  assert.equal(listed.done, false);
  assert.equal(listed.status, 'pending');
});

test('a one-time task without a date gets tomorrow', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input({ days: [] }));
  assert.equal(task.runDate, '2026-12-23');
});

test('a folder that is not a git repository is refused unless isolation is off', async t => {
  const s = await server(t);
  const plain = path.join(s.root, 'plain');
  fs.mkdirSync(plain);
  assert.match((await s.request('POST', '/api/tasks', s.input({ projectDir: plain }))).error, /git/);
  assert.ok((await s.request('POST', '/api/tasks', s.input({ projectDir: plain, isolation: 'none' }))).task);
});

test('a failed creation leaves nothing behind', async t => {
  const s = await server(t, { fail: { register: true } });
  const res = await s.request('POST', '/api/tasks', s.input());
  assert.match(res.error, /register failed/);
  assert.equal(s.store.readTasks().length, 0);
  assert.ok(!fs.readdirSync(s.dataDir).some(f => f.endsWith('.vbs')));
});

test('a failed update keeps the previous schedule and data', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.fail.register = true;
  assert.ok((await s.request('PUT', `/api/tasks/${task.id}`, { ...task, triggerTime: '09:00' })).error);
  assert.equal(s.windows.get(task.taskSchedulerName), '05:00 daily');
  assert.equal(s.store.readTasks()[0].triggerTime, '05:00');
});

test('a task can be disabled after its project folder is gone', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  fs.rmSync(s.repo, { recursive: true, force: true });
  const res = await s.request('PUT', `/api/tasks/${task.id}`, { ...task, enabled: false });
  assert.equal(res.task.enabled, false);
  assert.equal(s.windows.size, 0);
});

test('renaming a finished one-time task does not schedule it again', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input({ days: [], runDate: '2026-12-24' }));
  s.store.writeState(task.id, { status: 'succeeded', done: true });
  s.windows.clear();
  assert.equal((await s.request('PUT', `/api/tasks/${task.id}`, { ...task, name: 'New name' })).task.name, 'New name');
  assert.equal(s.windows.size, 0);
  assert.equal(s.store.readState(task.id).done, true);
});

test('changing the prompt of a finished task makes it pending again', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.store.writeState(task.id, { status: 'succeeded', done: true, history: [{ ok: true }] });
  s.windows.clear();
  await s.request('PUT', `/api/tasks/${task.id}`, { ...task, prompt: 'something else' });
  assert.equal(s.store.readState(task.id).done, false);
  assert.equal(s.store.readState(task.id).history.length, 1);
  assert.equal(s.windows.size, 1);
});

test('reset makes a finished task run again; one whose date has passed starts in two minutes', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.store.writeState(task.id, { status: 'succeeded', done: true });
  s.windows.clear();
  assert.equal((await s.request('POST', `/api/tasks/${task.id}/reset`)).json.ok, true);
  assert.equal(s.store.readState(task.id).done, false);
  assert.equal(s.windows.size, 1);
  s.store.writeTasks([{ ...task, days: [], runDate: '2026-12-01' }]);
  s.store.writeState(task.id, { status: 'succeeded', done: true });
  s.windows.clear();
  assert.equal((await s.request('POST', `/api/tasks/${task.id}/reset`)).json.ok, true);
  assert.equal(s.windows.get(`${task.taskSchedulerName}-retry0`), new Date(2026, 11, 22, 12, 2).toISOString());
  assert.ok(s.store.readState(task.id).nextRetryAt);
});

test('test run starts the runner without a window and refuses to overlap', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input({ name: 'A & echo x>marker.txt & rem' }));
  assert.equal((await s.request('POST', `/api/tasks/${task.id}/run`)).json.ok, true);
  assert.deepEqual(s.started, [task.id]);
  s.store.writeState(task.id, { status: 'running', startedAt: new Date().toISOString() });
  const release = await acquireLock(s.store.taskKey(task.id));
  t.after(release);
  assert.equal((await s.request('POST', `/api/tasks/${task.id}/run`)).status, 409);
});

test('the log of the last run can be read', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  fs.mkdirSync(s.store.logsDir, { recursive: true });
  fs.writeFileSync(path.join(s.store.logsDir, 'x.log'), 'hello log');
  s.store.writeState(task.id, { status: 'failed', logFile: 'x.log' });
  assert.equal((await s.request('GET', `/api/tasks/${task.id}/log`)).json.text, 'hello log');
});

test('deleting a task removes its schedule, files and state', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.store.writeState(task.id, { status: 'failed' });
  assert.equal((await s.request('DELETE', `/api/tasks/${task.id}`)).json.ok, true);
  assert.equal(s.windows.size, 0);
  assert.ok(!fs.existsSync(s.store.vbsPath(task.id)));
  assert.equal(s.store.readState(task.id).status, 'pending');
});

test('scheduled tasks unknown to the app are listed and can be removed', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.windows.set(`${task.taskSchedulerName}-retry1`, '');
  s.windows.set('Claude Auto Plan Execute', '');
  assert.deepEqual((await s.request('GET', '/api/orphans')).json.map(x => x.name), ['Claude Auto Plan Execute']);
  assert.equal((await s.request('DELETE', `/api/orphans/${encodeURIComponent(task.taskSchedulerName)}`)).status, 404);
  assert.equal((await s.request('DELETE', '/api/orphans/Claude%20Auto%20Plan%20Execute')).json.ok, true);
  assert.ok(!s.windows.has('Claude Auto Plan Execute'));
});

test('requests from other sites are rejected', async t => {
  const s = await server(t);
  assert.equal((await s.request('GET', '/api/tasks', null, { Host: `evil.example:${s.port}` })).status, 403);
  assert.equal((await s.request('POST', '/api/tasks', s.input(), { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await s.request('POST', '/api/tasks', s.input(), { 'X-Scheduler-Token': 'wrong' })).status, 403);
  assert.equal(s.store.readTasks().length, 0);
  assert.equal((await s.request('GET', '/api/tasks', null, { Host: `localhost:${s.port}` })).status, 200);
});

test('health answers without a token and the page carries the token', async t => {
  const s = await server(t);
  assert.equal((await s.request('GET', '/api/health', null, { 'X-Scheduler-Token': '' })).json.app, 'claude-scheduler');
  const page = (await s.request('GET', '/')).text;
  assert.ok(page.includes(TOKEN));
  assert.ok(!page.includes('__SCHEDULER_TOKEN__'));
});

test('migration removes the old scheduled task and registers the new one', async t => {
  const s = await server(t);
  s.windows.set('Claude Auto Plan Execute', '');
  fs.writeFileSync(path.join(s.dataDir, 'config.json'), JSON.stringify({ projectDir: s.repo, triggerTime: '06:00', lastDeployed: 'x' }));
  fs.writeFileSync(path.join(s.dataDir, 'prompt.txt'), 'olá');
  const { migrateLegacy } = require('../app');
  await migrateLegacy({ store: s.store, scheduler: schedulerOf(s) });
  const [task] = s.store.readTasks();
  assert.equal(task.enabled, true);
  assert.equal(task.prompt, 'olá');
  assert.equal(task.repeat, true);
  assert.deepEqual([...s.windows.keys()], [task.taskSchedulerName]);
});

test('a migration that cannot be scheduled leaves the task visibly disabled', async t => {
  const s = await server(t);
  fs.writeFileSync(path.join(s.dataDir, 'config.json'), JSON.stringify({ projectDir: 'C:\\nope', triggerTime: '06:00' }));
  const { migrateLegacy } = require('../app');
  await migrateLegacy({ store: s.store, scheduler: schedulerOf(s) });
  const [task] = s.store.readTasks();
  assert.equal(task.enabled, false);
  assert.equal(task.lastDeployed, null);
});

function schedulerOf(s) {
  return {
    register: async task => { s.windows.set(task.taskSchedulerName, ''); },
    unregister: async task => { s.windows.delete(task.taskSchedulerName); },
    unregisterRetries: async () => {},
    remove: async name => { s.windows.delete(name); }
  };
}

test('a running task cannot be deleted or given a new prompt, but can be disabled', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.store.writeState(task.id, { status: 'running', startedAt: new Date().toISOString() });
  const release = await acquireLock(s.store.taskKey(task.id));
  t.after(release);
  assert.equal((await s.request('DELETE', `/api/tasks/${task.id}`)).status, 409);
  assert.match((await s.request('PUT', `/api/tasks/${task.id}`, { ...task, prompt: 'x' })).error, /running/);
  assert.equal((await s.request('PUT', `/api/tasks/${task.id}`, { ...task, enabled: false })).task.enabled, false);
});

test('tasks saved by the previous version are upgraded and scheduled again', async t => {
  const s = await server(t);
  const old = { id: 'old-1', name: 'Old', projectDir: s.repo, triggerTime: '05:00', model: 'claude-sonnet-4-6', days: ['daily'], prompt: 'p', enabled: true, taskSchedulerName: 'Claude-Auto-old-1' };
  s.store.writeTasks([old, { ...old, id: 'old-2', projectDir: 'C:\\nope', taskSchedulerName: 'Claude-Auto-old-2' }]);
  s.windows.set('Claude-Auto-old-2', '');
  const { upgradeTasks } = require('../app');
  await upgradeTasks({ store: s.store, scheduler: schedulerOf(s), now: () => new Date(2026, 11, 22, 12, 0) });
  const [first, second] = s.store.readTasks();
  assert.equal(first.tool, 'claude');
  assert.equal(first.repeat, true);
  assert.equal(first.enabled, true);
  assert.equal(second.enabled, false);
  assert.deepEqual([...s.windows.keys()], ['Claude-Auto-old-1']);
});

test('a one-time task never repeats', async t => {
  const s = await server(t);
  assert.equal((await s.request('POST', '/api/tasks', s.input({ days: [], repeat: true }))).task.repeat, false);
});

test('renaming a one-time task that failed keeps its pending retry', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input({ days: [], runDate: '2026-12-24' }));
  s.store.writeTasks([{ ...task, runDate: '2026-12-21' }]);
  s.store.writeState(task.id, { status: 'failed', done: false, attempts: 1, nextRetryAt: 'x' });
  const retry = `${task.taskSchedulerName}-retry1`;
  s.windows.set(retry, '');
  assert.ok((await s.request('PUT', `/api/tasks/${task.id}`, { name: 'New' })).task);
  assert.ok(s.windows.has(retry));
});

test('new work cancels the retries of the old one', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.store.writeState(task.id, { status: 'failed', done: false, attempts: 1, nextRetryAt: 'x' });
  s.windows.set(`${task.taskSchedulerName}-retry1`, '');
  const { task: edited } = await s.request('PUT', `/api/tasks/${task.id}`, { prompt: 'new', triggerTime: '23:00' });
  assert.deepEqual([...s.windows.keys()], [task.taskSchedulerName]);
  assert.equal(s.store.readState(task.id).nextRetryAt, null);
  assert.equal(edited.prompt, 'new');
});

test('disabling a task clears its next attempt; enabling a past one asks for a new date', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input({ days: [], runDate: '2026-12-24' }));
  s.store.writeTasks([{ ...task, runDate: '2026-12-21' }]);
  s.store.writeState(task.id, { status: 'failed', done: false, nextRetryAt: 'x' });
  await s.request('PUT', `/api/tasks/${task.id}`, { enabled: false });
  assert.equal(s.store.readState(task.id).nextRetryAt, null);
  assert.match((await s.request('PUT', `/api/tasks/${task.id}`, { enabled: true })).error, /past/);
});

test('a protected branch is refused even while the task is disabled', async t => {
  const s = await server(t);
  assert.match((await s.request('POST', '/api/tasks', s.input({ enabled: false, branch: 'main' }))).error, /protected/);
});

test('an old one-time task that already ran is not scheduled again by the upgrade', async t => {
  const s = await server(t);
  s.store.writeTasks([{ id: 'old-3', name: 'Old', projectDir: s.repo, triggerTime: '05:00', model: 'claude-sonnet-4-6', days: [], prompt: 'p', enabled: true, lastDeployed: '2026-12-01T10:00:00.000Z', taskSchedulerName: 'Claude-Auto-old-3' }]);
  const { upgradeTasks } = require('../app');
  await upgradeTasks({ store: s.store, scheduler: schedulerOf(s), now: () => new Date(2026, 11, 22, 12, 0) });
  const [task] = s.store.readTasks();
  assert.equal(task.runDate, '2026-12-02');
  assert.equal(task.enabled, false);
  assert.equal(s.windows.size, 0);
});

test('a run cannot start while new work is being saved', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  let locked;
  const register = s.scheduler.register;
  s.scheduler.register = async x => { locked = await acquireLock(s.store.taskKey(task.id)); return register(x); };
  await s.request('PUT', `/api/tasks/${task.id}`, { prompt: 'new' });
  assert.equal(locked, null);
});

test('a one-time task whose date was cleared is refused', async t => {
  const s = await server(t);
  assert.match((await s.request('POST', '/api/tasks', s.input({ days: [], runDate: '' }))).error, /RUN DATE/);
  assert.equal(s.windows.size, 0);
});

test('a tool that is not installed is refused when saving and marked in the list', async t => {
  const s = await server(t);
  const settings = s.store.readSettings();
  settings.tools.gemini = { path: 'C:\\nope\\gemini.exe' };
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), JSON.stringify(settings));
  assert.match((await s.request('POST', '/api/tasks', s.input({ tool: 'gemini', model: '' }))).error, /Gemini CLI not found/);
  assert.equal(s.windows.size, 0);
  const { tools } = (await s.request('GET', '/api/meta')).json;
  assert.deepEqual(tools.map(tool => [tool.id, tool.installed]), [['claude', true], ['codex', true], ['gemini', false]]);
});

test('only one folder window opens at a time, starting at the current path', async t => {
  const asked = [];
  let choose;
  const s = await server(t, { pickFolder: current => { asked.push(current); return new Promise(resolve => { choose = resolve; }); } });
  const first = s.request('POST', '/api/browse', { path: 'C:\\João' });
  while (!choose) await new Promise(r => setTimeout(r, 10));
  assert.equal((await s.request('POST', '/api/browse', { path: '' })).status, 409);
  choose('C:\\new');
  assert.equal((await first).json.path, 'C:\\new');
  assert.deepEqual(asked, ['C:\\João']);
  choose = null;
  const second = s.request('POST', '/api/browse', {});
  while (!choose) await new Promise(r => setTimeout(r, 10));
  choose('');
  assert.equal((await second).status, 200);
});

test('a request that is too large or malformed gets a readable error', async t => {
  const s = await server(t);
  const large = await s.request('POST', '/api/tasks', s.input({ prompt: 'a'.repeat(1200000) }));
  assert.equal(large.status, 413);
  assert.match(large.json.error, /too large/);
  const broken = await s.request('POST', '/api/tasks', 'not an object');
  assert.equal(broken.status, 400);
  assert.doesNotMatch(broken.text, /node_modules/);
  assert.equal(broken.json.ok, false);
});

test('reset and new work keep an interrupted run in the history and forget its retry', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  const interrupted = { status: 'running', startedAt: '2026-12-22T05:00:00.000Z', trigger: 'schedule', safetyRetryAt: new Date(Date.now() + 3600000).toISOString() };
  for (const change of [() => s.request('POST', `/api/tasks/${task.id}/reset`), () => s.request('PUT', `/api/tasks/${task.id}`, { prompt: 'new' }), () => s.request('PUT', `/api/tasks/${task.id}`, { enabled: false })]) {
    s.store.writeState(task.id, interrupted);
    await change();
    const state = s.store.readState(task.id);
    assert.equal(state.history.length, 1);
    assert.equal(state.nextRetryAt, null);
  }
});
