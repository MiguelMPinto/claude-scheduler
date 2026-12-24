'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { acquireLock } = require('../store');
const { sandbox } = require('./helpers/sandbox');
const { TOOLS } = require('../lib');
const { createApp } = require('../app');

const TOKEN = 'test-token';
const SESSION = { tool: 'claude', id: '11111111-2222-4333-8444-555555555555' };
const RUN = '2026-12-22T05:00:00.000Z';
const PUBLISHED = { status: 'published', reason: null, repo: 'test/repo', prNumber: 7, prUrl: 'https://github.com/test/repo/pull/7', commit: 'c1', at: RUN };

// Nothing here depends on the tools, sessions or GitHub account of this computer.
function fakes() {
  const f = {
    now: new Date(2026, 11, 22, 12, 0),
    installed: { claude: '2.1.0', codex: '0.9.0' },
    knownSessions: [SESSION.id],
    calls: [],
    publish: async () => PUBLISHED,
    checks: { state: 'passed', failed: [], total: 1 }
  };
  const note = (name, ...args) => f.calls.push([name, ...args]);
  const missing = tool => `${TOOLS[tool].label} is not installed.`;
  f.tools = {
    findTool: async tool => {
      if (!f.installed[tool]) throw Object.assign(new Error(missing(tool)), { kind: 'missing-cli', retry: false });
      return { file: 'fake', version: f.installed[tool] };
    },
    probeTools: async () => { note('probe'); return Object.fromEntries(Object.keys(TOOLS).map(id => {
      const version = f.installed[id] || '';
      return [id, { installed: Boolean(version), version, problem: version ? null : missing(id) }];
    })); }
  };
  f.github = {
    inspectProject: async dir => { note('inspect', dir); return { path: dir, error: null, git: true }; },
    publishRun: async options => { note('publish', options); return f.publish(options); },
    readChecks: async publish => { note('checks', publish); return f.checks; },
    workflowProposal: async dir => { note('proposal', dir); return { exists: false, proposal: null, reason: 'x' }; },
    proposeWorkflow: async dir => { note('propose', dir); return { prUrl: 'https://github.com/test/repo/pull/8' }; }
  };
  f.sessions = {
    hasSession: async ({ id }) => f.knownSessions.includes(id),
    listSessions: async ({ projectDir }) => { note('sessions', projectDir); return { sessions: [SESSION], unsupported: [] }; },
    recentProjects: async () => f.projects || []
  };
  f.called = name => f.calls.filter(call => call[0] === name).map(call => call[1]);
  return f;
}

async function server(t, { fail = {}, ready, startAwake } = {}) {
  const s = sandbox(t);
  const f = fakes();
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
    list: step('list', () => { f.calls.push(['list']); return [...windows.keys()].map(name => ({ name, state: 'Ready', nextRun: null, lastRun: null, lastResult: null })); })
  };
  const started = [];
  const app = createApp({
    store: s.store, scheduler, token: TOKEN, startRunner: id => started.push(id), ready, now: () => f.now,
    github: f.github, sessions: f.sessions, tools: f.tools, startAwake
  });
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
        resolve({ status: res.statusCode, headers: res.headers, text, json, task: events.find(e => e.done)?.task, error: events.find(e => e.type === 'error')?.msg });
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  const input = (x = {}) => ({
    name: 'T', projectDir: s.repo, triggerTime: '05:00', tool: 'claude', model: 'claude-sonnet-4-6',
    days: ['daily'], isolation: 'worktree', branch: '', repeat: false, prompt: 'p', enabled: true, ...x
  });
  return { ...s, app, fakes: f, scheduler, windows, fail, started, request, input, port };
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
  assert.deepEqual((await s.request('GET', '/api/schedule')).json.entries.filter(x => !x.taskId).map(x => x.name), ['Claude Auto Plan Execute']);
  assert.equal((await s.request('DELETE', `/api/orphans/${encodeURIComponent(task.taskSchedulerName)}`)).status, 404);
  assert.equal((await s.request('DELETE', '/api/orphans/Claude%20Auto%20Plan%20Execute')).json.ok, true);
  assert.ok(!s.windows.has('Claude Auto Plan Execute'));
  assert.ok((await s.request('GET', '/api/schedule')).json.entries.every(x => x.taskId));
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
  await migrateLegacy({ store: s.store, scheduler: schedulerOf(s), tools: s.fakes.tools, sessions: s.fakes.sessions });
  const [task] = s.store.readTasks();
  assert.equal(task.enabled, true);
  assert.equal(task.prompt, 'olá');
  assert.equal(task.repeat, true);
  assert.equal(task.github, false);
  assert.equal(task.context, false);
  assert.deepEqual([...s.windows.keys()], [task.taskSchedulerName]);
});

test('a migration that cannot be scheduled leaves the task visibly disabled', async t => {
  const s = await server(t);
  fs.writeFileSync(path.join(s.dataDir, 'config.json'), JSON.stringify({ projectDir: 'C:\\nope', triggerTime: '06:00' }));
  const { migrateLegacy } = require('../app');
  await migrateLegacy({ store: s.store, scheduler: schedulerOf(s), tools: s.fakes.tools, sessions: s.fakes.sessions });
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
  await upgradeTasks({ store: s.store, scheduler: schedulerOf(s), tools: s.fakes.tools, sessions: s.fakes.sessions, now: () => new Date(2026, 11, 22, 12, 0) });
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
  await upgradeTasks({ store: s.store, scheduler: schedulerOf(s), tools: s.fakes.tools, sessions: s.fakes.sessions, now: () => new Date(2026, 11, 22, 12, 0) });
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
  assert.match((await s.request('POST', '/api/tasks', s.input({ days: [], runDate: '' }))).error, /Choose a valid date/);
  assert.equal(s.windows.size, 0);
});

test('a tool that is not installed is refused when saving and marked in the list', async t => {
  const s = await server(t);
  assert.match((await s.request('POST', '/api/tasks', s.input({ tool: 'gemini', model: '' }))).error, /Gemini CLI is not installed/);
  assert.equal(s.windows.size, 0);
  const { tools } = (await s.request('GET', '/api/meta')).json;
  assert.deepEqual(tools.map(tool => [tool.id, tool.installed]), [['claude', true], ['codex', true], ['copilot', false], ['antigravity', false], ['gemini', false]]);
  const [claude, , copilot] = tools;
  assert.equal(claude.version, '2.1.0');
  assert.equal(claude.problem, null);
  assert.equal(claude.canFork, true);
  assert.ok(claude.efforts.includes('high'));
  assert.equal(copilot.version, '');
  assert.equal(copilot.problem, 'GitHub Copilot is not installed.');
  assert.match(copilot.install.command, /@github\/copilot/);
  assert.match(copilot.install.url, /^https:/);
  assert.deepEqual(Object.keys(copilot).sort(), ['canFork', 'defaultModel', 'efforts', 'id', 'install', 'installed', 'label', 'models', 'permissions', 'problem', 'reportsUsage', 'version']);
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

async function until(ready) {
  for (let i = 0; !ready(); i++) {
    if (i === 500) throw new Error('Waited too long');
    await new Promise(r => setTimeout(r, 10));
  }
}
const create = async (s, x) => (await s.request('POST', '/api/tasks', s.input(x))).task;
const withRuns = (s, id, ...history) => s.store.writeState(id, { status: 'succeeded', done: true, history });
const publishRequest = (s, id, body = { run: RUN }) => s.request('POST', `/api/tasks/${id}/publish`, body);

test('a new task sends its work to GitHub and reads the history; without its own branch it cannot', async t => {
  const s = await server(t);
  const task = await create(s);
  assert.deepEqual([task.github, task.context, task.session, task.effort], [true, true, null, '']);
  const plain = await create(s, { isolation: 'none', github: true });
  assert.deepEqual([plain.github, plain.context], [false, true]);
  const off = await create(s, { github: false, context: false, effort: 'high' });
  assert.deepEqual([off.github, off.context, off.effort], [false, false, 'high']);
});

test('a task saved before GitHub and history existed keeps them off when it is renamed', async t => {
  const s = await server(t);
  const { github, context, session, effort, ...old } = await create(s);
  s.store.writeTasks([old]);
  const { task } = await s.request('PUT', `/api/tasks/${old.id}`, { name: 'New' });
  assert.deepEqual([task.github, task.context, task.session, task.effort], [false, false, null, '']);
});

test('values that are not valid are refused, not guessed', async t => {
  const s = await server(t);
  assert.match((await s.request('POST', '/api/tasks', s.input({ github: 'false' }))).error, /Invalid GITHUB/);
  assert.match((await s.request('POST', '/api/tasks', s.input({ context: 1 }))).error, /Invalid CONTEXT/);
  assert.match((await s.request('POST', '/api/tasks', s.input({ effort: 'huge' }))).error, /Invalid EFFORT/);
  assert.match((await s.request('POST', '/api/tasks', s.input({ session: { tool: 'claude', id: '..\\x' } }))).error, /Invalid SESSION/);
  assert.equal(s.store.readTasks().length, 0);
});

test('changing the tool forgets the effort of the old one, unless a new one is sent', async t => {
  const s = await server(t);
  const { id } = await create(s, { effort: 'high' });
  const put = async body => (await s.request('PUT', `/api/tasks/${id}`, body)).task.effort;
  assert.equal(await put({ name: 'New' }), 'high');
  assert.equal(await put({ tool: 'codex', model: '' }), '');
  assert.equal(await put({ tool: 'claude', model: 'sonnet', effort: 'low' }), 'low');
});

test('a task keeps its permission mode, and another tool starts with its own default', async t => {
  const s = await server(t);
  assert.equal((await create(s)).permissions, 'bypass');
  const { id } = await create(s, { permissions: 'auto' });
  const put = async body => (await s.request('PUT', `/api/tasks/${id}`, body)).task.permissions;
  assert.equal(await put({ name: 'New' }), 'auto');
  assert.equal(await put({ tool: 'codex', model: '' }), 'sandbox');
  assert.equal(await put({ tool: 'claude', model: 'sonnet', permissions: 'plan' }), 'plan');
  assert.match((await s.request('PUT', `/api/tasks/${id}`, { permissions: 'all' })).error, /Invalid PERMISSIONS/);
});

test('a task keeps its usage limit, but not with a tool that does not report the usage', async t => {
  const s = await server(t);
  assert.equal((await create(s)).usageLimit, 0);
  const { id } = await create(s, { usageLimit: 90 });
  const put = async body => (await s.request('PUT', `/api/tasks/${id}`, body)).task.usageLimit;
  assert.equal(await put({ name: 'New' }), 90);
  assert.match((await s.request('PUT', `/api/tasks/${id}`, { usageLimit: '90' })).error, /Invalid USAGELIMIT/);
  assert.equal(await put({ tool: 'codex', model: '' }), 0);
});

test('a new session must exist; one that vanished later does not block a rename and can be cleared', async t => {
  const s = await server(t);
  s.fakes.knownSessions = [];
  assert.match((await s.request('POST', '/api/tasks', s.input({ session: SESSION }))).error, /The chosen session no longer exists/);
  assert.match((await s.request('POST', '/api/tasks', s.input({ session: SESSION, enabled: false }))).error, /The chosen session no longer exists/);
  assert.equal(s.windows.size, 0);
  s.fakes.knownSessions = [SESSION.id];
  const task = await create(s, { session: { ...SESSION, title: 'Private title' } });
  assert.deepEqual(task.session, SESSION);
  s.fakes.knownSessions = [];
  const { task: renamed } = await s.request('PUT', `/api/tasks/${task.id}`, { name: 'New' });
  assert.equal(renamed.name, 'New');
  assert.deepEqual(renamed.session, SESSION);
  assert.equal((await s.request('PUT', `/api/tasks/${task.id}`, { session: null })).task.session, null);
});

test('the list of tasks carries the last run in full and a light history', async t => {
  const s = await server(t);
  const { id } = await create(s);
  assert.equal((await s.request('GET', '/api/tasks')).json[0].lastRun, null);
  const run = { startedAt: RUN, finishedAt: RUN, ok: true, interrupted: false, trigger: 'schedule', branch: 'auto/x', summary: 'long text', tokens: { input: 1, output: 2 }, publish: PUBLISHED };
  withRuns(s, id, { startedAt: 'older', ok: false }, run);
  const [listed] = (await s.request('GET', '/api/tasks')).json;
  assert.deepEqual(listed.lastRun, run);
  assert.deepEqual(listed.history, [{ startedAt: 'older', ok: false }, { startedAt: RUN, finishedAt: RUN, ok: true, interrupted: false, trigger: 'schedule', branch: 'auto/x' }]);
  const { runs } = (await s.request('GET', `/api/tasks/${id}/runs`)).json;
  assert.deepEqual(runs, [run, { startedAt: 'older', ok: false }]);
  assert.equal((await s.request('GET', '/api/tasks/nope/runs')).status, 404);
});

test('the log of an earlier run can be read by its start time', async t => {
  const s = await server(t);
  const { id } = await create(s);
  fs.mkdirSync(s.store.logsDir, { recursive: true });
  fs.writeFileSync(path.join(s.store.logsDir, 'old.log'), 'old text');
  withRuns(s, id, { startedAt: RUN, logFile: '..\\logs\\old.log' }, { startedAt: 'interrupted' });
  const log = run => s.request('GET', `/api/tasks/${id}/log?run=${encodeURIComponent(run)}`);
  assert.equal((await log(RUN)).json.text, 'old text');
  assert.deepEqual((await log('interrupted')).json, { name: '', text: '' });
  assert.equal((await log('nope')).status, 404);
});

test('sending a run to GitHub changes only that run and holds the task lock', async t => {
  const s = await server(t);
  const { id, prompt } = await create(s);
  const runs = [{ startedAt: 'a', branch: 'auto/a' }, { startedAt: RUN, branch: 'auto/b', base: 'b1' }, { startedAt: 'c', branch: 'auto/c' }];
  withRuns(s, id, ...runs);
  let finish;
  s.fakes.publish = () => new Promise(resolve => { finish = resolve; });
  const sending = publishRequest(s, id, { run: RUN, allow: ['unpushed-commits', 'secrets'], commit: 'c1' });
  await until(() => finish);

  assert.equal(await acquireLock(s.store.taskKey(id)), null);
  const [listed] = (await s.request('GET', '/api/tasks')).json;
  assert.equal(listed.done, true);
  assert.equal((await s.request('GET', `/api/tasks/${id}/runs`)).json.runs[1].publish.status, 'publishing');
  assert.ok((await s.request('PUT', `/api/tasks/${id}`, { name: 'Renamed meanwhile' })).task);
  assert.ok(await create(s, { name: 'Another' }));
  const run = await s.request('POST', `/api/tasks/${id}/run`);
  assert.equal(run.status, 409);
  assert.match(run.json.error, /still sending its work to GitHub/);
  assert.equal((await publishRequest(s, id)).status, 409);
  assert.equal((await s.request('DELETE', `/api/tasks/${id}`)).status, 409);

  finish(PUBLISHED);
  assert.deepEqual((await sending).json, { ok: true, publish: PUBLISHED });
  assert.deepEqual(s.store.readState(id).history, [runs[0], { ...runs[1], publish: PUBLISHED }, runs[2]]);
  const [options] = s.fakes.called('publish');
  assert.equal(options.task.prompt, prompt);
  assert.deepEqual(options.run, runs[1]);
  assert.deepEqual(options.allow, ['unpushed-commits', 'secrets']);
  assert.equal(options.commit, 'c1');
  assert.equal((await s.request('POST', `/api/tasks/${id}/run`)).status, 200);
});

test('disabling a task while its work is sent does not lose the result', async t => {
  const s = await server(t);
  const { id } = await create(s);
  s.store.writeState(id, { status: 'failed', nextRetryAt: 'x', history: [{ startedAt: RUN, branch: 'auto/b' }] });
  let finish;
  s.fakes.publish = () => new Promise(resolve => { finish = resolve; });
  const sending = publishRequest(s, id);
  await until(() => finish);
  const unregister = s.scheduler.unregister;
  s.scheduler.unregister = async task => { finish(PUBLISHED); await sending; return unregister(task); };
  await s.request('PUT', `/api/tasks/${id}`, { enabled: false });
  const state = s.store.readState(id);
  assert.equal(state.nextRetryAt, null);
  assert.equal(state.history[0].publish.status, 'published');
});

test('sending explains what cannot be sent, and a failure leaves the run as it was', async t => {
  const s = await server(t);
  const { id } = await create(s);
  withRuns(s, id, { startedAt: RUN, branch: 'auto/b' }, { startedAt: 'empty', branch: '' });
  assert.equal((await publishRequest(s, id, { run: 'nope' })).status, 404);
  assert.equal((await publishRequest(s, id, {})).status, 404);
  assert.equal((await publishRequest(s, id, { run: 'empty' })).status, 400);
  assert.equal((await publishRequest(s, id, { run: RUN, allow: ['force'] })).status, 400);
  assert.equal((await publishRequest(s, id, { run: RUN, allow: 'secrets' })).status, 400);
  assert.equal((await publishRequest(s, id, { run: RUN, allow: ['incomplete'] })).status, 400);
  assert.equal((await publishRequest(s, id, { run: RUN, commit: ['c1'] })).status, 400);
  const blind = await publishRequest(s, id, { run: RUN, allow: ['secrets'] });
  assert.equal(blind.status, 400);
  assert.match(blind.json.error, /reload/i);
  assert.equal((await publishRequest(s, 'nope')).status, 404);
  assert.equal(s.fakes.called('publish').length, 0);
  s.fakes.publish = async () => ({ status: 'blocked', reason: 'secrets', files: ['.env'] });
  const blocked = await publishRequest(s, id);
  assert.equal(blocked.status, 200);
  assert.equal(blocked.json.publish.reason, 'secrets');
  assert.deepEqual(s.fakes.called('publish')[0].allow, []);
  s.fakes.publish = async () => { throw new Error('broken'); };
  assert.equal((await publishRequest(s, id)).status, 500);
  assert.equal(s.store.readState(id).history[0].publish.reason, 'secrets');
  const release = await acquireLock(s.store.taskKey(id));
  assert.ok(release);
  await release();
});

test('a task whose runner is still sending cannot start a test run', async t => {
  const s = await server(t);
  const { id } = await create(s);
  withRuns(s, id, { startedAt: RUN, branch: 'auto/b', publish: { status: 'publishing' } });
  const release = await acquireLock(s.store.taskKey(id));
  const refused = await s.request('POST', `/api/tasks/${id}/run`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /still sending its work to GitHub/);
  await release();
  assert.deepEqual(s.started, []);
});

test('checks are cached for as long as their state deserves', async t => {
  const s = await server(t);
  const { id } = await create(s);
  withRuns(s, id, { startedAt: RUN, publish: PUBLISHED }, { startedAt: 'newer', publish: { ...PUBLISHED, commit: 'c2', at: 'later' } }, { startedAt: 'unsent', publish: { status: 'failed' } });
  const checks = (query = '', run = RUN) => s.request('GET', `/api/tasks/${id}/checks?run=${encodeURIComponent(run)}${query}`);
  const count = () => s.fakes.called('checks').length;
  const later = seconds => { s.fakes.now = new Date(s.fakes.now.getTime() + seconds * 1000); };
  assert.equal((await checks('', 'unsent')).status, 409);
  assert.equal((await checks('', 'nope')).status, 404);
  assert.equal(count(), 0);
  let expected = 0;
  for (const [state, seconds] of [['pending', 30], ['unknown', 60], ['passed', 600], ['failed', 600], ['none', 600]]) {
    s.fakes.checks = { state };
    assert.equal((await checks('&refresh=1')).json.state, state);
    expected++;
    later(seconds - 1);
    await checks();
    assert.equal(count(), expected, `${state} is still cached`);
    later(2);
    await checks();
    assert.equal(count(), ++expected, `${state} expired`);
  }
  // Two runs of a fixed branch share a pull request, but only one of them is its latest commit.
  await checks('', 'newer');
  assert.equal(s.fakes.called('checks').at(-1).commit, 'c2');
});

test('requests for the same checks share one answer', async t => {
  const s = await server(t);
  const { id } = await create(s);
  withRuns(s, id, { startedAt: RUN, publish: PUBLISHED });
  let finish;
  s.fakes.github.readChecks = () => { s.fakes.calls.push(['checks']); return new Promise(resolve => { finish = resolve; }); };
  const url = `/api/tasks/${id}/checks?run=${RUN}`;
  const answers = [s.request('GET', url), s.request('GET', `${url}&refresh=1`), s.request('GET', url)];
  await new Promise(r => setTimeout(r, 100));
  finish({ state: 'passed' });
  assert.deepEqual((await Promise.all(answers)).map(x => x.json.state), ['passed', 'passed', 'passed']);
  assert.equal(s.fakes.called('checks').length, 1);
});

test('at most three checks are read from GitHub at once, and a failed one makes room', async t => {
  const s = await server(t);
  const { id } = await create(s);
  const runs = Array.from({ length: 10 }, (_, i) => ({ startedAt: `run-${i}`, publish: { ...PUBLISHED, commit: `c${i}` } }));
  withRuns(s, id, ...runs);
  let active = 0;
  let most = 0;
  s.fakes.github.readChecks = async ({ commit }) => {
    most = Math.max(most, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    if (commit < 'c4') throw new Error('gh broke');
    return { state: 'passed', commit };
  };
  const answers = await Promise.all(runs.map(run => s.request('GET', `/api/tasks/${id}/checks?run=${run.startedAt}`)));
  assert.equal(most, 3);
  assert.deepEqual(answers.map(x => x.status), [500, 500, 500, 500, 200, 200, 200, 200, 200, 200]);
  assert.deepEqual(answers.slice(4).map(x => x.json.commit), ['c4', 'c5', 'c6', 'c7', 'c8', 'c9']);
});

test('the schedule shows tasks, retries and leftovers, and every change reads it again', async t => {
  const s = await server(t);
  const task = await create(s);
  const name = task.taskSchedulerName;
  s.windows.set(`${name}-retry1`, '');
  s.windows.set(`${name}x`, '');
  s.windows.set('Claude-Auto-gone-retry2', '');
  const read = async (query = '') => (await s.request('GET', `/api/schedule${query}`)).json;
  const count = () => s.fakes.called('list').length;
  const { entries, readAt } = await read();
  assert.deepEqual(entries.map(e => [e.name, e.taskId, e.retry]), [
    [name, task.id, false], [`${name}-retry1`, task.id, true], [`${name}x`, null, false], ['Claude-Auto-gone-retry2', null, true]
  ]);
  assert.equal(entries[0].state, 'Ready');
  assert.equal(readAt, s.fakes.now.toISOString());
  await read();
  assert.equal(count(), 1);
  await read('?refresh=1');
  assert.equal(count(), 2);
  s.fakes.now = new Date(s.fakes.now.getTime() + 31000);
  await read();
  assert.equal(count(), 3);
  for (const change of [
    () => s.request('PUT', `/api/tasks/${task.id}`, { triggerTime: '07:00' }),
    () => s.request('POST', `/api/tasks/${task.id}/reset`),
    () => s.request('DELETE', `/api/tasks/${task.id}`)
  ]) {
    const before = count();
    await change();
    await read();
    assert.equal(count(), before + 1);
  }
  s.fail.list = true;
  const broken = await s.request('GET', '/api/schedule?refresh=1');
  assert.equal(broken.status, 500);
  assert.match(broken.json.error, /list failed/);
  s.fail.list = false;
  assert.equal((await s.request('GET', '/api/schedule')).status, 200);
});

test('a schedule read that a change overtook is not kept', async t => {
  const s = await server(t);
  const task = await create(s);
  let finish;
  const list = s.scheduler.list;
  s.scheduler.list = () => new Promise(resolve => { finish = resolve; });
  const slow = s.request('GET', '/api/schedule');
  await until(() => finish);
  await s.request('DELETE', `/api/tasks/${task.id}`);
  finish([{ name: task.taskSchedulerName, state: 'Ready' }]);
  await slow;
  s.scheduler.list = list;
  assert.deepEqual((await s.request('GET', '/api/schedule')).json.entries, []);
});

test('routes that read folders or start programs need the token even for GET', async t => {
  const s = await server(t);
  const query = `?path=${encodeURIComponent(s.repo)}`;
  for (const route of ['/api/folders', '/api/projects', '/api/project', '/api/sessions', '/api/project/workflow', '/api/meta']) {
    for (const url of [route + query, `${route}/${query}`, route.toUpperCase() + query]) {
      for (const token of ['', 'wrong']) {
        assert.equal((await s.request('GET', url, null, { 'X-Scheduler-Token': token })).status, 403, url);
        assert.equal((await s.request('HEAD', url, null, { 'X-Scheduler-Token': token })).status, 403, url);
      }
    }
    assert.equal((await s.request('GET', route + query)).status, 200, route);
  }
});

test('only the files of the page are served, never cached, under a strict policy', async t => {
  const s = await server(t);
  const page = await s.request('GET', '/');
  assert.equal(page.headers['content-security-policy'],
    "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  assert.equal(page.headers['cache-control'], 'no-store');
  const script = await s.request('GET', '/schedule.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
  assert.equal(script.headers['cache-control'], 'no-store');
  for (const url of ['/app.js', '/index.html', '/tasks.json', '/settings.json', '/package.json', '/lib.js', '/..%5capp.js', '/icon.ico/..%2fapp.js']) {
    assert.equal((await s.request('GET', url)).status, 404, url);
  }
});

test('the old folder window and the old list of leftovers are gone', async t => {
  const s = await server(t);
  assert.equal((await s.request('POST', '/api/browse', {})).status, 404);
  assert.equal((await s.request('GET', '/api/orphans')).status, 404);
});

test('folders and projects are listed', async t => {
  const s = await server(t);
  const at = dir => `?path=${encodeURIComponent(dir)}`;
  const { folders } = (await s.request('GET', `/api/folders${at(s.root)}`)).json;
  assert.equal(folders.find(folder => folder.name === 'repo').git, true);
  const missing = await s.request('GET', `/api/folders${at(path.join(s.root, 'nope'))}`);
  assert.equal(missing.status, 200);
  assert.equal(missing.json.error.code, 'missing');
  assert.equal((await s.request('GET', '/api/folders')).json.parent, null);

  s.fakes.projects = [{ path: s.repo, source: 'task', lastUsed: RUN }, { path: s.root, source: 'codex', lastUsed: null }];
  assert.deepEqual((await s.request('GET', '/api/projects')).json.projects, [
    { path: s.repo, name: 'repo', git: true, source: 'task', lastUsed: RUN },
    { path: s.root, name: path.basename(s.root), git: false, source: 'codex', lastUsed: null }
  ]);
});

test('sessions and workflows need a folder that exists', async t => {
  const s = await server(t);
  const nope = `?path=${encodeURIComponent(path.join(s.root, 'nope'))}`;
  for (const url of [`/api/sessions${nope}`, '/api/sessions', '/api/sessions?path=app', `/api/project/workflow${nope}`]) {
    const refused = await s.request('GET', url);
    assert.equal(refused.status, 400, url);
    assert.ok(refused.json.error);
  }
  assert.equal((await s.request('POST', '/api/project/workflow', { path: 'app' })).status, 400);
  assert.equal(s.fakes.calls.length, 0);
  const here = `?path=${encodeURIComponent(s.repo)}`;
  assert.deepEqual((await s.request('GET', `/api/sessions${here}`)).json.sessions, [SESSION]);
  assert.equal((await s.request('GET', `/api/project/workflow${here}`)).json.reason, 'x');
  assert.equal((await s.request('GET', `/api/project${here}`)).json.path, s.repo);
});

test('a workflow is proposed once, even after a double click', async t => {
  const s = await server(t);
  let finish;
  s.fakes.github.proposeWorkflow = (dir, options) => { s.fakes.calls.push(['propose', options]); return new Promise(resolve => { finish = resolve; }); };
  const first = s.request('POST', '/api/project/workflow', { path: s.repo, content: 'shown' });
  await until(() => finish);
  assert.equal((await s.request('POST', '/api/project/workflow', { path: `${s.repo.toUpperCase()}\\`, content: 'shown' })).status, 409);
  // The folder chosen in settings.json counts here too.
  assert.equal(s.fakes.called('propose')[0].worktreesDir, s.worktreesDir);
  assert.equal(s.fakes.called('propose')[0].content, 'shown');
  finish({ prUrl: 'https://github.com/test/repo/pull/8' });
  assert.deepEqual((await first).json, { ok: true, prUrl: 'https://github.com/test/repo/pull/8' });
  s.fakes.github.proposeWorkflow = async () => { throw new Error('No access'); };
  const send = body => s.request('POST', '/api/project/workflow', { path: s.repo, ...body });
  assert.equal((await send({ content: 'shown' })).json.error, 'No access');
  const old = await send({});
  assert.deepEqual([old.status, /out of date/.test(old.json.error)], [400, true]);
  const proposal = { name: 'Tests', file: 'x.yml', content: 'new' };
  s.fakes.github.proposeWorkflow = async () => { throw Object.assign(new Error('Another one'), { status: 409, proposal }); };
  const changed = await send({ content: 'shown' });
  assert.deepEqual([changed.status, changed.json], [409, { ok: false, error: 'Another one', proposal }]);
});

test('a run recorded without a start time is not taken for one being sent', async t => {
  const s = await server(t);
  const { id } = await create(s);
  withRuns(s, id, { ok: true });
  assert.deepEqual((await s.request('GET', '/api/tasks')).json[0].lastRun, { ok: true });
  assert.equal((await s.request('POST', `/api/tasks/${id}/run`)).status, 200);
});

test('a damaged settings file is reported as the problem of every tool', async t => {
  const s = await server(t);
  fs.writeFileSync(path.join(s.dataDir, 'settings.json'), '{');
  const { status, json } = await s.request('GET', '/api/meta');
  assert.equal(status, 200);
  for (const tool of json.tools) {
    assert.equal(tool.installed, false);
    assert.match(tool.problem, /Cannot read settings\.json/);
  }
});

test('a request without the token has no effect, on any route', async t => {
  const s = await server(t);
  const open = ['/', '/schedule.js', '/page.js', '/picker.js', '/page.css', '/icon.ico', '/favicon.ico', '/api/health', '/api/tasks', '/api/awake', '/api/tasks/:id/runs', '/api/tasks/:id/log', '/api/tasks/:id/checks', '/api/schedule'];
  const { id } = await create(s);
  withRuns(s, id, { startedAt: RUN, branch: 'auto/b' });
  const before = JSON.stringify([s.store.readTasks(), s.store.readState(id), [...s.windows]]);
  s.fakes.calls.length = 0;
  const routes = s.app._router.stack.filter(layer => layer.route).flatMap(({ route }) => Object.keys(route.methods).map(method => [method.toUpperCase(), route.path]));
  assert.ok(routes.length > 20);
  for (const [method, route] of routes) {
    const url = route.replace(':id', id).replace(':name', 'x');
    const other = await s.request(method, url, null, { Host: `evil.example:${s.port}` });
    assert.equal(other.status, 403, `${method} ${route} for another host`);
    if (method === 'GET' && open.includes(route)) continue;
    for (const headers of [{ 'X-Scheduler-Token': '' }, { 'X-Scheduler-Token': '', Origin: 'null' }, { 'X-Scheduler-Token': `${TOKEN}, ${TOKEN}` }]) {
      const { status, headers: answer } = await s.request(method, url, null, headers);
      assert.equal(status, 403, `${method} ${route}`);
      assert.ok(!Object.keys(answer).some(name => name.startsWith('access-control')));
    }
  }
  assert.equal((await s.request('GET', '/api/schedule?refresh=1', null, { 'X-Scheduler-Token': '' })).status, 403);
  assert.equal((await s.request('GET', '/api/schedule', null, { 'X-Scheduler-Token': '' })).status, 200);
  assert.deepEqual(s.fakes.calls, [['list']]);
  assert.deepEqual(s.started, []);
  assert.equal(JSON.stringify([s.store.readTasks(), s.store.readState(id), [...s.windows]]), before);
});

test('many requests at once look for the tools and read the schedule only once', async t => {
  const s = await server(t);
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const { probeTools } = s.fakes.tools;
  const { list } = s.scheduler;
  s.fakes.tools.probeTools = async () => { const found = await probeTools(); await wait; return found; };
  s.scheduler.list = async () => { const found = await list(); await wait; return found; };
  const answers = Array.from({ length: 20 }, () => [s.request('GET', '/api/meta'), s.request('GET', '/api/schedule?refresh=1')]).flat();
  await until(() => s.fakes.called('probe').length && s.fakes.called('list').length);
  assert.equal((await s.request('GET', '/api/health')).status, 200);
  await new Promise(r => setTimeout(r, 200));
  finish();
  assert.ok((await Promise.all(answers)).every(x => x.status === 200));
  assert.equal(s.fakes.called('probe').length, 1);
  assert.equal(s.fakes.called('list').length, 1);
  // "Check again" must look again.
  await s.request('GET', '/api/meta');
  assert.equal(s.fakes.called('probe').length, 2);
});

test('booking a task again never claims a booking that Windows does not have', async t => {
  const s = await server(t);
  const again = id => s.request('PUT', `/api/tasks/${id}`, { enabled: true });
  const past = await create(s, { days: [], runDate: '2026-12-24' });
  s.store.writeTasks([{ ...past, runDate: '2026-12-21' }]);
  assert.ok((await again(past.id)).task, 'Windows still has it');
  s.windows.clear();
  const lost = await again(past.id);
  assert.match(lost.error, /date has passed.*new date.*Run Again/);
  const renamed = await s.request('PUT', `/api/tasks/${past.id}`, { name: 'New' });
  assert.equal(renamed.task.name, 'New');
  assert.match(renamed.text, /Nothing to schedule: its date has passed/);
  s.fail.list = true;
  assert.match((await again(past.id)).error, /list failed/);
  assert.ok((await s.request('PUT', `/api/tasks/${past.id}`, { name: 'Newer' })).task);
  s.fail.list = false;

  const daily = await create(s);
  s.windows.clear();
  assert.ok((await again(daily.id)).task);
  assert.ok(s.windows.has(daily.taskSchedulerName));
  s.store.writeState(daily.id, { status: 'succeeded', done: true });
  s.windows.clear();
  assert.match((await again(daily.id)).error, /finished.*Run Again/);
  assert.equal(s.windows.size, 0);
});

test('a save that fails keeps the retry that was booked', async t => {
  const s = await server(t);
  const nextRetryAt = new Date(s.fakes.now.getTime() + 60 * 60000).toISOString();
  for (const x of [{}, { days: [], runDate: '2026-12-22', triggerTime: '12:30' }]) {
    const { id, taskSchedulerName } = await create(s, x);
    s.store.writeState(id, { status: 'failed', done: false, attempts: 2, nextRetryAt });
    const retry = `${taskSchedulerName}-retry2`;
    s.windows.set(retry, nextRetryAt);
    for (const body of [{ prompt: 'new' }, { enabled: false }]) {
      const real = s.store.writeTasks;
      s.store.writeTasks = () => { s.store.writeTasks = real; throw new Error('writeTasks failed'); };
      assert.ok((await s.request('PUT', `/api/tasks/${id}`, body)).error);
      assert.equal(s.store.readState(id).nextRetryAt, nextRetryAt);
      assert.equal(s.windows.get(retry), nextRetryAt, JSON.stringify([x, body]));
    }
  }
});

test('a save that cannot be stored completely changes nothing', async t => {
  const s = await server(t);
  const { id, taskSchedulerName } = await create(s);
  const stored = () => s.store.readTasks().find(task => task.id === id);
  const put = body => s.request('PUT', `/api/tasks/${id}`, body);
  const breakOnce = name => {
    const real = s.store[name];
    s.store[name] = () => { s.store[name] = real; throw new Error(`${name} failed`); };
  };
  for (const name of ['writeTasks', 'writeState']) {
    breakOnce(name);
    assert.match((await put({ prompt: 'new', triggerTime: '09:00' })).error, new RegExp(`${name} failed`));
    assert.equal(stored().prompt, 'p');
    assert.equal(s.windows.get(taskSchedulerName), '05:00 daily');
  }
  s.store.writeState(id, { status: 'succeeded', done: true });
  s.windows.clear();
  breakOnce('writeState');
  assert.ok((await put({ prompt: 'new' })).error);
  assert.equal(stored().prompt, 'p');
  assert.equal(s.store.readState(id).done, true);
  assert.equal(s.windows.size, 0);
  breakOnce('writeTasks');
  assert.ok((await s.request('POST', '/api/tasks', s.input({ name: 'Another' }))).error);
  assert.equal(s.store.readTasks().length, 1);
  assert.equal(s.windows.size, 0);
});

test('an unreadable tasks.json is reported and never replaced', async t => {
  const s = await server(t);
  const { id } = await create(s);
  const file = path.join(s.dataDir, 'tasks.json');
  s.windows.clear();
  for (const text of ['', '[{"id": "x",}]', '[{"id": "x"', '{}', 'null']) {
    fs.writeFileSync(file, text);
    for (const [method, url] of [['GET', '/api/tasks'], ['GET', '/api/schedule'], ['DELETE', `/api/tasks/${id}`]]) {
      const { status, json } = await s.request(method, url);
      assert.equal(status, 500, `${method} ${url} with ${text}`);
      assert.match(json.error, /tasks\.json/);
    }
    assert.match((await s.request('POST', '/api/tasks', s.input())).error, /tasks\.json/);
    assert.match((await s.request('PUT', `/api/tasks/${id}`, { name: 'x' })).error, /tasks\.json/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(s.windows.size, 0);
  }
});

test('a server that stops while sending leaves the run as interrupted, and it can be sent again', async t => {
  const s = await server(t);
  const { id } = await create(s);
  // What a stopped server leaves behind. The run is not the last one, and nobody holds the lock.
  withRuns(s, id, { startedAt: RUN, branch: 'auto/b', publish: { status: 'publishing' } }, { startedAt: 'newer', branch: 'auto/c' });
  const publishOf = async () => (await s.request('GET', `/api/tasks/${id}/runs`)).json.runs[1].publish;
  assert.deepEqual(await publishOf(), { status: 'failed', reason: 'interrupted', message: 'Sending to GitHub was interrupted.' });
  let during;
  s.fakes.publish = async () => {
    during = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'state', `${id}.json`), 'utf8')).history[0].publish.status;
    return PUBLISHED;
  };
  assert.equal((await publishRequest(s, id)).json.ok, true);
  assert.equal(during, 'publishing');
  assert.deepEqual(await publishOf(), PUBLISHED);
});

test('a project path that cannot be opened is answered without git', async t => {
  const s = await server(t);
  for (const bad of ['', 'app', '//?/C:/', '\\\\.\\pipe\\x', path.join(s.root, 'nope')]) {
    const { status, json } = await s.request('GET', `/api/project?path=${encodeURIComponent(bad)}`);
    assert.equal(status, 200);
    assert.ok(json.error, bad);
    assert.equal(json.git, false);
    assert.equal(json.github.available, false);
  }
  assert.equal(s.fakes.called('inspect').length, 0);
});

test('only true leftovers can be removed', async t => {
  const s = await server(t);
  const { taskSchedulerName: name } = await create(s);
  s.windows.set(`${name}-retry1`, '');
  s.windows.set('Claude-Auto-other', '');
  for (const target of [name, `${name}-retry1`, '*', 'Claude-Auto-*', '__proto__', '../x']) {
    assert.equal((await s.request('DELETE', `/api/orphans/${encodeURIComponent(target)}`)).status, 404, target);
  }
  assert.equal(s.windows.size, 3);
});

test('a state file that cannot be read now does not hide the other tasks', async t => {
  const s = await server(t);
  const { id } = await create(s);
  await create(s, { name: 'Other' });
  s.store.writeState(id, { status: 'succeeded', done: true });
  const { readState } = s.store;
  s.store.readState = (key, options) => {
    if (key === id) throw new Error('Cannot read x.json: EBUSY');
    return readState(key, options);
  };
  const { status, json } = await s.request('GET', '/api/tasks');
  assert.equal(status, 200);
  assert.deepEqual(json.map(task => [task.name, task.status, task.lastError || null]), [['T', 'interrupted', 'Cannot read x.json: EBUSY'], ['Other', 'pending', null]]);
  assert.deepEqual([json[0].history, json[0].lastRun], [[], null]);
  assert.match((await s.request('PUT', `/api/tasks/${id}`, { name: 'New' })).error, /Cannot read x\.json/);
  s.store.readState = readState;
  assert.equal(s.store.readState(id).done, true);
});

test('a disabled task with invalid values is not started by a test run', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input({ enabled: false, model: '--foo' }));
  const run = await s.request('POST', `/api/tasks/${task.id}/run`);
  assert.deepEqual([run.status, run.json.error], [400, 'Invalid MODEL']);
  assert.deepEqual(s.started, []);
});

test('values of another type are refused instead of converted', async t => {
  const s = await server(t);
  for (const [key, value] of [['repeat', 'false'], ['enabled', 'false'], ['name', {}], ['prompt', ['a']]]) {
    const res = await s.request('POST', '/api/tasks', s.input({ [key]: value }));
    assert.match(String(res.error), new RegExp(`Invalid ${key.toUpperCase()}`), key);
  }
  assert.equal(s.store.readTasks().length, 0);
});

test('a changed task is saved before its old retries are removed', async t => {
  let stored;
  let s;
  // Read when the retries are about to be removed: what stays if the server dies there.
  const fail = { get unregisterRetries() { stored = s.store.readTasks()[0]?.triggerTime; return false; } };
  s = await server(t, { fail });
  const { task } = await s.request('POST', '/api/tasks', s.input());
  await s.request('PUT', `/api/tasks/${task.id}`, { triggerTime: '06:30', prompt: 'new' });
  assert.equal(stored, '06:30');
});

test('an old form does not overwrite what another tab saved', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  const second = await s.request('PUT', `/api/tasks/${task.id}`, { ...task, prompt: 'from B' });
  const third = await s.request('PUT', `/api/tasks/${task.id}`, { ...task, name: 'from A' });
  assert.match(third.error, /changed in another tab/);
  assert.equal(s.store.readTasks()[0].prompt, 'from B');
  assert.ok((await s.request('PUT', `/api/tasks/${task.id}`, { ...second.task, name: 'from A' })).task);
});

test('days of another type are refused', async t => {
  const s = await server(t);
  for (const days of ['monday', { length: 0 }]) assert.match(String((await s.request('POST', '/api/tasks', s.input({ days }))).error), /Invalid DAYS/);
});

test('changed work is no longer finished when its old retries are removed', async t => {
  let done;
  let s;
  let id;
  const fail = { get unregisterRetries() { done = id && s.store.readState(id).done; return false; } };
  s = await server(t, { fail });
  const { task } = await s.request('POST', '/api/tasks', s.input());
  ({ id } = task);
  s.store.writeState(id, { status: 'succeeded', done: true });
  await s.request('PUT', `/api/tasks/${id}`, { prompt: 'new' });
  assert.equal(done, false);
});

test('the record stays when the old retries cannot be removed', async t => {
  const fail = {};
  const s = await server(t, { fail });
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.store.writeState(task.id, { status: 'succeeded', done: true });
  fail.unregisterRetries = true;
  assert.ok((await s.request('PUT', `/api/tasks/${task.id}`, { prompt: 'new' })).error);
  assert.deepEqual([s.store.readState(task.id).done, s.store.readTasks()[0].prompt], [true, task.prompt]);
});

test('a project folder that does not answer does not stop the server', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  const { stat } = fs.promises;
  t.mock.method(fs.promises, 'stat', (dir, ...rest) => (String(dir).includes('dead') ? Promise.reject(Object.assign(new Error('x'), { code: 'TIMEOUT' })) : stat(dir, ...rest)));
  const sync = t.mock.method(fs, 'statSync');
  const reply = await s.request('PUT', `/api/tasks/${task.id}`, { projectDir: 'C:\\dead' });
  assert.match(reply.error, /took too long to answer/);
  assert.ok(!sync.mock.calls.some(call => String(call.arguments[0]).includes('dead')));
});

test('deleting a task tells the helper, and the page can ask what it does', async t => {
  let starts = 0;
  const s = await server(t, { startAwake: () => { starts++; } });
  const { task } = await s.request('POST', '/api/tasks', s.input({ stayAwake: true }));
  assert.equal((await s.request('GET', '/api/awake')).json.state, 'off');
  starts = 0;
  await s.request('DELETE', `/api/tasks/${task.id}`);
  assert.equal(starts, 1);
  assert.equal((await s.request('GET', '/api/awake')).json.state, 'none');
});

test('saving starts the helper; a task without stayAwake means off', async t => {
  let starts = 0;
  const s = await server(t, { startAwake: () => { starts++; } });
  const { task } = await s.request('POST', '/api/tasks', s.input());
  assert.equal(task.stayAwake, false);
  assert.equal(starts, 1);
  const { task: saved } = await s.request('PUT', `/api/tasks/${task.id}`, { stayAwake: true });
  assert.equal(saved.stayAwake, true);
  assert.equal(starts, 2);
  await s.request('POST', `/api/tasks/${task.id}/reset`);
  assert.equal(starts, 3);
  assert.match((await s.request('PUT', `/api/tasks/${task.id}`, { stayAwake: 'yes' })).error, /STAYAWAKE/);
});

test('a helper that cannot start does not stop a save', async t => {
  const s = await server(t, { startAwake: () => { throw new Error('no'); } });
  assert.ok((await s.request('POST', '/api/tasks', s.input({ stayAwake: true }))).task);
});

test('the watch of a task is not a booking to show, nor a leftover', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  s.windows.set(`${task.taskSchedulerName}-retry-watch`, 'x');
  s.windows.set('Claude-Auto-gone-retry-watch', 'x');
  const { entries } = (await s.request('GET', '/api/schedule?refresh=1')).json;
  assert.deepEqual(entries.map(entry => [entry.name, entry.taskId]), [[task.taskSchedulerName, task.id], ['Claude-Auto-gone-retry-watch', null]]);
});

test('the time of a running watch is not a next start', async t => {
  const s = await server(t);
  const { task } = await s.request('POST', '/api/tasks', s.input());
  const name = `${task.taskSchedulerName}-retry-watch`;
  s.scheduler.list = async () => [{ name, state: 'Running', nextRun: '2099-01-01T05:10:00', lastRun: null, lastResult: null }];
  const { entries } = (await s.request('GET', '/api/schedule?refresh=1')).json;
  assert.deepEqual(entries.map(entry => [entry.taskId, entry.state, entry.nextRun]), [[task.id, 'Running', null]]);
});
