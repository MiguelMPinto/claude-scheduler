'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { randomBytes, randomUUID } = require('crypto');
const lib = require('./lib');
const { dateKey, isPending } = require('./schedule');
const { createStore, acquireLock } = require('./store');
const { createScheduler } = require('./scheduler');
const { inspectRepo } = require('./git');
const cli = require('./cli');
const defaultFolders = require('./folders');
const { startAwake, startupFolder, awakeStatus } = require('./awake');
const defaultGithub = require('./github');
const defaultSessions = require('./sessions');

const APP_DIR = __dirname;
const LOG_TAIL_BYTES = 64 * 1024;
const PORT_IN_USE_EXIT_CODE = 3; // launcher.bat turns this into a message
const PAGE_POLICY = "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const PAGE_FILES = { '/schedule.js': 'schedule.js', '/page.js': 'page.js', '/picker.js': 'picker.js', '/page.css': 'page.css', '/icon.ico': 'icon.ico', '/favicon.ico': 'icon.ico' };
// Another site can make the browser send a GET, although it cannot read the answer. These would open a
// folder it names, and Windows sends the user's credentials to a network share, or start programs.
const TOKEN_ROUTES = ['/api/folders', '/api/projects', '/api/project', '/api/sessions', '/api/meta'];
const SECOND = 1000;
const SCHEDULE_TTL = 30 * SECOND;
const CHECKS_TTL = { pending: 30 * SECOND, unknown: 60 * SECOND };
const CHECKS_DEFAULT_TTL = 600 * SECOND;
const PUBLISH_BLOCKS = ['unpushed-commits', 'task-name', 'secrets', 'workflows']; // what the user can confirm
const INTERRUPTED = { status: 'failed', reason: 'interrupted', message: 'Sending to GitHub was interrupted.' };
const LIGHT_RUN = ['startedAt', 'finishedAt', 'ok', 'interrupted', 'notRun', 'trigger', 'branch'];

const INPUT_TYPES = {
  string: ['name', 'projectDir', 'triggerTime', 'tool', 'model', 'effort', 'permissions', 'isolation', 'branch', 'prompt', 'runDate'],
  boolean: ['repeat', 'enabled', 'stayAwake']
};

// Converting them would save something the caller did not mean: "false" would become true.
function checkTypes(body) {
  for (const [type, keys] of Object.entries(INPUT_TYPES)) {
    const wrong = keys.find(key => body[key] != null && typeof body[key] !== type);
    if (wrong) throw new Error(`Invalid ${wrong.toUpperCase()}`);
  }
  if (body.days != null && !Array.isArray(body.days)) throw new Error('Invalid DAYS');
}

function normalizeTaskInput(body, existing, now) {
  const id = existing?.id || randomUUID();
  const pick = (key, fallback) => body[key] ?? existing?.[key] ?? fallback;
  const text = (key, fallback) => String(pick(key, fallback)).trim();
  const tool = text('tool', 'claude');
  const days = Array.isArray(pick('days')) ? pick('days') : ['daily'];
  const isolation = text('isolation', 'worktree');
  const session = body.session === undefined ? existing?.session ?? null : body.session;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return {
    id,
    name: text('name', ''),
    projectDir: text('projectDir', ''),
    triggerTime: text('triggerTime', '05:00'),
    tool,
    model: text('model', lib.TOOLS[tool]?.defaultModel ?? ''),
    days,
    runDate: days.length ? null : String(pick('runDate') ?? dateKey(tomorrow)),
    repeat: days.length > 0 && Boolean(pick('repeat', false)),
    // Each tool has its own effort levels.
    effort: existing && tool !== existing.tool && body.effort == null ? '' : text('effort', ''),
    // Each tool has its own modes. Without a choice it starts with its default.
    permissions: body.permissions || (tool === existing?.tool && existing.permissions) || lib.TOOLS[tool]?.permissions[0][0] || '',
    usageLimit: lib.TOOLS[tool]?.reportsUsage ? pick('usageLimit', 0) : 0,
    isolation,
    branch: text('branch', ''),
    prompt: String(pick('prompt', lib.DEFAULT_PROMPT)),
    // A task saved before these existed keeps them off. Other values than true and false are refused later.
    context: pick('context', !existing),
    session: session && { tool: session.tool, id: session.id },
    github: isolation === 'none' ? false : pick('github', !existing),
    // Off unless it was chosen: it keeps the computer from sleeping.
    stayAwake: pick('stayAwake', false),
    enabled: Boolean(pick('enabled', true)),
    lastDeployed: existing?.lastDeployed || null,
    // Counts the changes, so that a form that shows an older version cannot overwrite a newer one.
    revision: (existing?.revision || 0) + 1,
    taskSchedulerName: existing?.taskSchedulerName || `${lib.TASK_PREFIX}${id}`
  };
}

// Never mistake a damaged file for an empty list: the next save would replace it.

const same = (a, b, keys) => keys.every(key => JSON.stringify(a?.[key] ?? null) === JSON.stringify(b?.[key] ?? null));
const SCHEDULE_KEYS = ['days', 'runDate', 'triggerTime'];
const WORK_KEYS = [...SCHEDULE_KEYS, 'prompt', 'projectDir', 'tool', 'branch', 'isolation'];
const isBusy = state => ['running', 'waiting'].includes(state.status);

const resetState = state => ({
  ...state, status: 'pending', done: false, attempts: 0, nextRetryAt: null, safetyRetryAt: null, branch: '',
  lastError: null, lastErrorKind: null, warning: null
});

function writeRunner(store, task) {
  const vbs = lib.renderRunClaudeVbs({
    nodePath: process.execPath, runnerPath: path.join(APP_DIR, 'runner.js'), taskId: task.id, dataDir: store.dataDir
  });
  fs.writeFileSync(store.vbsPath(task.id), lib.encodeVbs(vbs));
}

const isPast = (task, now) => task.days.length === 0 && lib.parseRunDate(task.runDate, task.triggerTime) <= now;

// Brings Task Scheduler in line with the task. Registering replaces the old entry in one step,
// so a failure leaves the previous schedule in place.
async function syncSchedule({ store, scheduler }, task, done, now) {
  if (isPending({ ...task, done }) && !isPast(task, now)) {
    writeRunner(store, task);
    await scheduler.register(task);
    return true;
  }
  await scheduler.unregister(task);
  return false;
}

// A run and a change to the same task never overlap. The runner holds this lock while it runs.
async function withTaskLock(store, id, action) {
  const release = await acquireLock(store.taskKey(id));
  if (!release) throw Object.assign(new Error('The task is running; wait for it to finish'), { status: 409 });
  try { return await action(); } finally { await release(); }
}

// The check in lib.js waits for the disk, and a network folder that is gone would stop the whole server.
async function taskError(task, now, options) {
  const problem = await defaultFolders.folderError(task.projectDir);
  return ['timeout', 'denied'].includes(problem?.code) ? problem.message : lib.validateTaskInput(task, now, options);
}

async function checkRunnable({ store, tools }, task, now, options) {
  const error = await taskError(task, now, options);
  if (error) throw new Error(error);
  await tools.findTool(task.tool, store.readSettings(), process.env);
  if (task.isolation === 'worktree') {
    const repo = await inspectRepo(task.projectDir);
    if (task.branch && task.branch.toLowerCase() === repo.current.toLowerCase()) {
      throw new Error(`BRANCH ${task.branch} is checked out in the project; choose another name`);
    }
  }
}

async function saveTask(deps, body, existing, send = () => {}) {
  checkTypes(body);
  if (existing && body.revision != null && body.revision !== (existing.revision || 0)) {
    throw new Error('This task was changed in another tab since you opened it. Copy what you want to keep, close the editor and open the task again.');
  }
  const task = normalizeTaskInput(body, existing, deps.now());
  const newWork = Boolean(existing) && !same(task, existing, WORK_KEYS);
  // "Book again" on the page: it asks for a booking and nothing else.
  const bookOnly = existing?.enabled !== false && body.enabled === true && Object.keys(body).length === 1;
  const apply = () => applyTask(deps, task, existing, { newWork, bookOnly, send });
  return newWork ? withTaskLock(deps.store, task.id, apply) : apply();
}

// Unscheduling also removed the retries. The state is read again, because a run may have been sent to
// GitHub meanwhile. A run in progress writes its own state.
function forgetRetry(store, id) {
  const state = store.readState(id);
  if (state.nextRetryAt && !isBusy(state)) store.writeState(id, { ...state, nextRetryAt: null, safetyRetryAt: null });
}

// A save that failed may already have removed the retry that the task still counts on.
async function restoreRetry({ store, scheduler }, task, { attempts, nextRetryAt, safetyRetryAt }, now) {
  const at = new Date(nextRetryAt || safetyRetryAt || 0);
  if (at <= now) return;
  writeRunner(store, task);
  await scheduler.registerRetry(task, attempts, at);
}

function whyNotScheduled(task, done) {
  if (!task.enabled) return 'Nothing to schedule: the task is disabled.';
  if (done && !task.repeat) return 'Nothing to schedule: the task has finished. Use Run Again to run it once more.';
  return 'Nothing to schedule: its date has passed. Choose a new date or use Run Again.';
}

async function isBooked(scheduler, { taskSchedulerName: own }) {
  return (await scheduler.list()).some(({ name }) => name === own || name.startsWith(`${own}-retry`));
}

async function applyTask(deps, task, existing, { newWork, bookOnly, send }) {
  const { store, scheduler, sessions } = deps;
  const now = deps.now();
  const state = store.readState(task.id, { held: newWork });
  const wasEnabled = Boolean(existing) && existing.enabled !== false;

  if (task.enabled) {
    send('Checking the task...');
    await checkRunnable(deps, task, now, { allowPast: wasEnabled && same(task, existing, SCHEDULE_KEYS) });
  } else {
    const error = task.name ? lib.branchError(task.branch) : 'TASK NAME is required';
    if (error) throw new Error(error);
  }
  // Only a new choice is refused: CLIs delete old sessions, and that must not block other changes.
  if (task.session && !same(task, existing, ['session']) && !await sessions.hasSession(task.session, process.env)) {
    throw new Error('The chosen session no longer exists');
  }

  const done = newWork ? false : state.done;
  // Its date has passed, but a retry or a missed run may still be waiting in Task Scheduler.
  const keepAsIs = wasEnabled && !newWork && isPending({ ...task, done }) && isPast(task, now);
  const tasks = store.readTasks();
  const changed = existing ? tasks.map(item => (item.id === task.id ? task : item)) : [...tasks, task];
  send('Updating Task Scheduler...');
  // When only the name changes, a list that cannot be read is no reason to refuse.
  const booked = keepAsIs && await isBooked(scheduler, task).catch(e => { if (bookOnly) throw e; return true; });
  let scheduled = false;
  try {
    if (!keepAsIs) scheduled = await syncSchedule(deps, task, done, now);
    if (scheduled) task.lastDeployed = new Date().toISOString();
    if (!scheduled && !booked && bookOnly) throw new Error(whyNotScheduled(task, done));
    // First what Windows now has, in case the server ends before the next step.
    store.writeTasks(changed);
    if (newWork) store.writeState(task.id, resetState(state));
    if (scheduled && newWork) await scheduler.unregisterRetries(task);
    if (!newWork && !scheduled && !keepAsIs) forgetRetry(store, task.id);
    if (scheduled) send('Scheduled.');
    else if (!booked) send(whyNotScheduled(task, done));
  } catch (e) {
    try {
      store.writeTasks(tasks);
      if (existing && newWork) store.writeState(task.id, state);
    } catch { /* then it could not be changed either */ }
    if (!existing) {
      await scheduler.unregister(task).catch(() => {});
      fs.rmSync(store.vbsPath(task.id), { force: true });
    } else if (!keepAsIs) {
      await syncSchedule(deps, existing, state.done, now).catch(() => {});
      await restoreRetry(deps, existing, state, now).catch(() => {});
    }
    throw e;
  }
  return task;
}

// Version 1 kept a single task in config.json, scheduled under a fixed name.
async function migrateLegacy({ store, scheduler, now = () => new Date(), tools = cli, sessions = defaultSessions }) {
  const file = path.join(store.dataDir, 'config.json');
  if (!fs.existsSync(file) || store.hasTasks()) return;
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  const promptFile = path.join(store.dataDir, 'prompt.txt');
  const task = normalizeTaskInput({
    name: 'Tarefa Principal', projectDir: old.projectDir, triggerTime: old.triggerTime, days: ['daily'], repeat: true,
    prompt: fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : undefined, enabled: false,
    github: false, context: false
  }, null, now());
  store.writeTasks([task]);
  try {
    await scheduler.remove(lib.LEGACY_TASK_NAME);
    await saveTask({ store, scheduler, now, tools, sessions }, { enabled: true }, task);
  } catch (e) {
    console.error(`The migrated task is disabled: ${e.message}`);
  }
}

// Version 2 tasks have no tool and their scheduled entry starts an old script. They used to repeat,
// except one-time tasks, which ran on the day after they were saved.
async function upgradeTasks({ store, scheduler, now = () => new Date(), tools = cli, sessions = defaultSessions }) {
  const deps = { store, scheduler, now, tools, sessions };
  for (const old of store.readTasks().filter(task => !task.tool)) {
    const body = { tool: 'claude', repeat: true, enabled: old.enabled };
    if (Array.isArray(old.days) && !old.days.length && old.lastDeployed) {
      const day = new Date(old.lastDeployed);
      body.runDate = dateKey(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1));
    }
    try {
      await saveTask(deps, body, old);
    } catch (e) {
      console.error(`"${old.name}" is now disabled: ${e.message}`);
      await saveTask(deps, { ...body, enabled: false }, old);
    }
  }
}

function startRunnerProcess(store) {
  return id => {
    const child = spawn(process.execPath, [path.join(APP_DIR, 'runner.js'), id, '--data', store.dataDir, '--manual'],
      { detached: true, windowsHide: true, stdio: 'ignore' });
    child.on('error', e => console.error(`Test run failed to start: ${e.message}`));
    child.unref();
  };
}

// Keeps an answer for as long as ttl says. Requests that arrive while it is loading share it.
function createCache(clock) {
  const entries = new Map();
  return {
    clear: () => entries.clear(),
    get(key, { load, ttl, refresh }) {
      const known = entries.get(key);
      if (known && (known.loading || (!refresh && clock() < known.until))) return known.value;
      const entry = { loading: true, value: load() };
      entries.set(key, entry);
      entry.value.then(value => Object.assign(entry, { loading: false, until: clock() + ttl(value) }), () => {
        if (entries.get(key) === entry) entries.delete(key);
      });
      return entry.value;
    }
  };
}

// Runs at most `max` actions at once. The others wait their turn.
function createLimit(max) {
  const waiting = [];
  let active = 0;
  return async action => {
    if (active < max) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try { return await action(); } finally {
      // The place goes straight to the next one, so nobody can slip in between.
      if (waiting.length) waiting.shift()(); else active--;
    }
  };
}

const lightRun = run => Object.fromEntries(LIGHT_RUN.filter(key => run[key] !== undefined).map(key => [key, run[key]]));

function readLogTail(store, logFile) {
  const file = logFile && path.join(store.logsDir, path.basename(logFile));
  if (!file || !fs.existsSync(file)) return { name: '', text: '' };
  const { size } = fs.statSync(file);
  const length = Math.min(size, LOG_TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
  return { name: path.basename(logFile), text: buffer.toString('utf8') };
}

function beginSse(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  const write = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
  return {
    send: (msg, type = 'info') => write({ time: new Date().toTimeString().slice(0, 8), msg, type }),
    end: task => { write({ done: true, task }); res.end('data: [DONE]\n\n'); }
  };
}

// The API can start an agent on this computer, so only this page may call it.
function onlyThisPage(token) {
  return (req, res, next) => {
    const allowed = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
    if (!allowed.includes(req.headers.host)) return res.status(403).json({ ok: false, error: 'Forbidden host' });
    if (!['GET', 'HEAD'].includes(req.method)) {
      const { origin } = req.headers;
      if (origin && !allowed.some(host => origin === `http://${host}`)) return res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return needToken(token)(req, res, next);
    }
    next();
  };
}

function needToken(token) {
  return (req, res, next) => {
    if (req.headers['x-scheduler-token'] === token) return next();
    res.status(403).json({ ok: false, error: 'This page is out of date. Reload it.' });
  };
}

function createApp({
  store, scheduler, startRunner, ready, token = randomBytes(24).toString('hex'), now = () => new Date(),
  tools = cli, github = defaultGithub, sessions = defaultSessions, folders = defaultFolders, startAwake = () => {}
}) {
  const deps = { store, scheduler, now, tools, sessions };
  // The task is saved whether or not the computer can be kept awake for it.
  const wake = () => { try { startAwake(); } catch (e) { console.error(`Cannot keep the computer awake: ${e.message}`); } };
  const { env } = process;
  const app = express();
  app.use(onlyThisPage(token));
  app.use(TOKEN_ROUTES, needToken(token));
  app.use(express.json({ limit: '1mb' }));

  // Changes run one at a time, so two requests never overwrite each other's data. They also wait
  // for "ready", the upgrade of data from older versions.
  const upgraded = Promise.resolve(ready).catch(() => {});
  let queue = upgraded;
  const exclusive = action => {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  };
  const schedule = createCache(() => now().getTime());
  // For changes to what Task Scheduler holds.
  const change = action => exclusive(action).finally(schedule.clear);
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const json = handler => async (req, res) => {
    try { res.json(await handler(req)); } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message, ...(e.proposal && { proposal: e.proposal }) });
    }
  };
  const findTask = id => {
    const task = store.readTasks().find(item => item.id === id);
    if (!task) throw fail(404, 'Task not found');
    return task;
  };
  const findRun = (history, startedAt) => {
    const run = history.find(item => item.startedAt === startedAt);
    if (!run) throw fail(404, 'Run not found');
    return run;
  };
  const sending = new Map(); // task id -> start time of the run this server is sending to GitHub
  // A runner only sends its last run, so an older one that nobody is sending was interrupted.
  const historyOf = (id, state = store.readState(id)) => state.history.map((run, index, { length }) => (
    run.publish?.status === 'publishing' && index < length - 1 && sending.get(id) !== run.startedAt
      ? { ...run, publish: { ...run.publish, ...INTERRUPTED } } : run
  ));
  const isSending = id => sending.has(id) || historyOf(id).at(-1)?.publish?.status === 'publishing';
  const stillSending = () => fail(409, 'The task is still sending its work to GitHub');
  const save = find => async (req, res) => {
    const sse = beginSse(res);
    try {
      const task = await change(() => saveTask(deps, req.body || {}, find(req), sse.send));
      wake();
      sse.send(`Task "${task.name}" saved.`, 'success');
      sse.end(task);
    } catch (e) {
      sse.send(`Error: ${e.message}`, 'error');
      sse.end(null);
    }
  };

  app.get('/', (req, res) => {
    const page = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
    res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': PAGE_POLICY }).type('html').send(page.replace('__SCHEDULER_TOKEN__', token));
  });
  for (const [url, name] of Object.entries(PAGE_FILES)) {
    app.get(url, (req, res, next) => {
      const file = path.join(APP_DIR, name);
      if (!fs.existsSync(file)) return next();
      res.set('Cache-Control', 'no-store').type(path.extname(name)).send(fs.readFileSync(file));
    });
  }
  app.get('/api/health', (req, res) => res.json({ ok: true, app: 'claude-scheduler' }));
  const probeTools = async () => {
    try { return await tools.probeTools(store.readSettings(), env); } catch (e) {
      return Object.fromEntries(Object.keys(lib.TOOLS).map(id => [id, { installed: false, version: '', problem: e.message }]));
    }
  };
  const found = createCache(() => now().getTime());
  app.get('/api/meta', json(async () => {
    // Not kept, so that "Check again" really checks.
    const status = await found.get('', { load: probeTools, ttl: () => 0 });
    return {
      defaultPrompt: lib.DEFAULT_PROMPT,
      tools: Object.entries(lib.TOOLS).map(([id, { label, models, defaultModel, efforts, permissions, canFork, reportsUsage = false, install }]) => (
        { id, label, models, defaultModel, efforts, permissions, canFork, reportsUsage, install, ...status[id] }
      ))
    };
  }));

  // Another program can hold one state file for a while. That must not hide the other tasks.
  const readableState = id => {
    try { return store.readState(id); } catch (e) { return { status: 'interrupted', done: false, history: [], lastError: e.message, lastErrorKind: 'unreadable' }; }
  };
  app.get('/api/tasks', json(() => store.readTasks().map(task => {
    const state = readableState(task.id);
    const history = historyOf(task.id, state);
    return {
      ...task, ...state, branch: task.branch, lastBranch: state.lastBranch || '',
      lastRun: history.at(-1) || null, history: history.map(lightRun)
    };
  })));
  app.post('/api/tasks', save(() => null));
  app.put('/api/tasks/:id', save(req => findTask(req.params.id)));

  app.get('/api/awake', json(() => ({ state: awakeStatus(store) })));

  app.delete('/api/tasks/:id', json(req => change(async () => {
    const task = findTask(req.params.id);
    return withTaskLock(store, task.id, async () => {
      await scheduler.unregister(task);
      store.writeTasks(store.readTasks().filter(item => item.id !== task.id));
      fs.rmSync(store.vbsPath(task.id), { force: true });
      store.deleteState(task.id);
      wake();
      return { ok: true };
    });
  })));

  app.post('/api/tasks/:id/run', json(req => exclusive(async () => {
    const task = findTask(req.params.id);
    if (isBusy(store.readState(task.id))) throw fail(409, 'The task is already running');
    if (isSending(task.id)) throw stillSending();
    // A disabled task may have been saved unfinished.
    const error = await taskError(task, now(), { allowPast: true });
    if (error) throw fail(400, error);
    startRunner(task.id);
    return { ok: true };
  })));

  app.post('/api/tasks/:id/reset', json(req => change(async () => {
    const task = findTask(req.params.id);
    return withTaskLock(store, task.id, async () => {
      let nextRetryAt = null;
      if (task.enabled) {
        const error = await taskError(task, now(), { allowPast: true });
        if (error) throw fail(400, error);
        await scheduler.unregister(task);
        if (isPast(task, now())) {
          // A one-time task has no next occurrence, so it runs now.
          const at = new Date(now().getTime() + 2 * 60000);
          writeRunner(store, task);
          await scheduler.registerRetry(task, 0, at);
          nextRetryAt = at.toISOString();
        } else {
          await syncSchedule(deps, task, false, now());
        }
      }
      store.writeState(task.id, { ...resetState(store.readState(task.id, { held: true })), nextRetryAt });
      wake();
      return { ok: true, nextRetryAt };
    });
  })));

  app.get('/api/tasks/:id/runs', json(req => ({ runs: historyOf(findTask(req.params.id).id).reverse() })));

  app.get('/api/tasks/:id/log', json(req => {
    const state = store.readState(findTask(req.params.id).id);
    return readLogTail(store, (req.query.run !== undefined ? findRun(state.history, req.query.run) : state).logFile);
  }));

  // Changes one run. The caller holds the task lock.
  const savePublish = (id, startedAt, publish) => {
    const state = store.readState(id, { held: true });
    const history = state.history.map(run => (run.startedAt === startedAt ? { ...run, publish } : run));
    store.writeState(id, { ...state, history });
  };
  // This can take minutes, so it holds only the lock of its task and other changes go on meanwhile.
  app.post('/api/tasks/:id/publish', json(async req => {
    await upgraded;
    const { run: startedAt, allow = [], commit } = req.body || {};
    const { id } = findTask(req.params.id);
    if (!Array.isArray(allow) || !allow.every(item => PUBLISH_BLOCKS.includes(item))) throw fail(400, 'Invalid ALLOW');
    if (commit != null && typeof commit !== 'string') throw fail(400, 'Invalid COMMIT');
    if (allow.length && !commit) throw fail(400, 'This page is out of date. Reload it to see what would be sent.');
    if (isSending(id)) throw stillSending();
    sending.set(id, startedAt);
    try {
      return await withTaskLock(store, id, async () => {
        const run = findRun(store.readState(id, { held: true }).history, startedAt);
        if (!run.branch) throw fail(400, 'This run has no branch to send');
        // Stored first, so that a stopped server does not leave the run looking as if nothing was sent.
        savePublish(id, startedAt, { ...github.NOT_SENT, ...run.publish, status: 'publishing', reason: null, message: null, files: [], branch: run.branch, at: now().toISOString() });
        let publish = run.publish ?? null;
        try {
          // The user agreed to what the page showed, which was this commit.
          publish = await github.publishRun({ task: findTask(id), run, allow, commit, env, log: () => {} });
        } finally { savePublish(id, startedAt, publish); }
        return { ok: true, publish };
      });
    } finally { sending.delete(id); }
  }));

  const checks = createCache(() => now().getTime());
  const limited = createLimit(3); // each reading starts gh processes
  app.get('/api/tasks/:id/checks', json(req => {
    const { publish } = findRun(historyOf(findTask(req.params.id).id), req.query.run);
    if (publish?.status !== 'published') throw fail(409, 'This run is not on GitHub');
    // Runs on a fixed branch share a pull request, but the answer depends on the commit of each one.
    return checks.get([publish.repo, publish.prNumber, publish.commit, publish.at].join('#'), {
      load: () => limited(() => github.readChecks(publish, { env })),
      ttl: ({ state }) => CHECKS_TTL[state] ?? CHECKS_DEFAULT_TTL,
      refresh: req.query.refresh === '1'
    });
  }));

  // What Windows really has booked. An entry without a task is a leftover.
  const RETRY = /-retry(\d+|-watch)$/;
  const withTask = entries => {
    const ids = new Map(store.readTasks().map(task => [task.taskSchedulerName, task.id]));
    return entries.map(entry => ({ ...entry, taskId: ids.get(entry.name.replace(RETRY, '')) || null, retry: RETRY.test(entry.name) }));
  };
  const freshNeedsToken = (req, res, next) => (req.query.refresh === '1' ? needToken(token)(req, res, next) : next());
  app.get('/api/schedule', freshNeedsToken, json(async req => {
    await upgraded;
    const { entries, readAt } = await schedule.get('', {
      load: async () => ({ entries: await scheduler.list(), readAt: now().toISOString() }),
      ttl: () => SCHEDULE_TTL,
      refresh: req.query.refresh === '1'
    });
    // The watch of a task is not a start of it: it is shown only while Windows runs a run through it, without
    // the time of its next look.
    const isWatch = ({ name, taskId }) => Boolean(taskId) && name.endsWith('-retry-watch');
    const shown = withTask(entries).filter(entry => !isWatch(entry) || entry.state === 'Running')
      .map(entry => (isWatch(entry) ? { ...entry, nextRun: null } : entry));
    return { entries: shown, readAt };
  }));
  app.delete('/api/orphans/:name', json(req => change(async () => {
    const leftovers = withTask(await scheduler.list()).filter(({ taskId }) => !taskId);
    if (!leftovers.some(({ name }) => name === req.params.name)) throw fail(404, 'Not found');
    await scheduler.remove(req.params.name);
    return { ok: true };
  })));

  const pathOf = value => String(value || '').trim();
  const existingFolder = async value => {
    const dir = pathOf(value);
    const problem = await folders.folderError(dir);
    if (problem) throw fail(400, problem.message);
    return path.resolve(dir);
  };
  app.get('/api/folders', json(req => folders.listFolders(pathOf(req.query.path))));
  app.get('/api/projects', json(async () => {
    const projects = await sessions.recentProjects({ store, env });
    const git = await folders.gitMarkers(projects.map(project => project.path));
    return { projects: projects.map((project, index) => ({ ...project, name: path.basename(project.path) || project.path, git: git[index] })) };
  }));
  app.get('/api/project', json(async req => {
    const dir = pathOf(req.query.path);
    const problem = await folders.folderError(dir);
    if (!problem) return github.inspectProject(path.resolve(dir), { env });
    const unknown = { available: false, reason: null, message: null, repo: null, public: null, defaultBranch: null };
    return { path: dir, error: problem.message, git: false, branch: '', workflows: false, github: unknown };
  }));
  app.get('/api/sessions', json(async req => sessions.listSessions({ projectDir: await existingFolder(req.query.path), store, env })));
  app.get('/api/project/workflow', json(async req => github.workflowProposal(await existingFolder(req.query.path))));

  const proposing = new Set();
  app.post('/api/project/workflow', json(async req => {
    const dir = await existingFolder(req.body?.path);
    const { content } = req.body;
    // The user agreed to the text that the page showed.
    if (typeof content !== 'string') throw fail(400, 'This page is out of date. Reload it to see what would be sent.');
    const key = dir.toLowerCase();
    if (proposing.has(key)) throw fail(409, 'The workflow is already being proposed');
    proposing.add(key);
    try { return { ok: true, prUrl: (await github.proposeWorkflow(dir, { env, worktreesDir: store.worktreesDir(), content })).prUrl }; } finally { proposing.delete(key); }
  }));

  const open = (file, args) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.on('error', e => console.error(`Cannot open ${file}: ${e.message}`));
    child.unref();
    return { ok: true };
  };
  app.post('/api/open-logs', json(() => {
    fs.mkdirSync(store.logsDir, { recursive: true });
    return open('explorer.exe', [store.logsDir]);
  }));
  // mmc needs elevation, which only the shell can ask for.
  app.post('/api/open-taskschd', json(() => open('cmd.exe', ['/d', '/c', 'start', '', 'taskschd.msc'])));

  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Not found' }));

  // Express would answer with an HTML page that shows internal paths.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const message = error.type === 'entity.too.large' ? 'The task is too large; the limit is 1 MB' : 'Invalid request';
    res.status(error.status || 500).json({ ok: false, error: message });
  });

  return app;
}

async function main() {
  const store = createStore(path.resolve(process.env.CLAUDE_SCHEDULER_DATA || APP_DIR));
  const port = Number(process.env.CLAUDE_SCHEDULER_PORT) || 3000;
  const scheduler = createScheduler({ vbsPath: store.vbsPath });
  // Two servers would overwrite each other's changes. The lock ends with this process.
  const alone = await acquireLock(path.join(store.dataDir, 'server'));
  let upgraded;
  const ready = new Promise(resolve => { upgraded = resolve; });
  const wake = () => startAwake(store, { startupDir: startupFolder(process.env) });
  const app = createApp({ store, scheduler, startRunner: startRunnerProcess(store), ready, startAwake: wake });
  // Upgrade only after getting the port, so two servers never do it at the same time.
  const listener = app.listen(port, '127.0.0.1', () => {
    if (!alone) {
      console.error(`Another server already uses the data in ${store.dataDir}.`);
      process.exit(1);
    }
    console.log(`Claude Scheduler -> http://localhost:${port}`);
    migrateLegacy({ store, scheduler })
      .then(() => upgradeTasks({ store, scheduler }))
      .catch(e => console.error(`Upgrade failed: ${e.message}`))
      .finally(() => {
        upgraded();
        try { wake(); } catch (e) { console.error(`Cannot keep the computer awake: ${e.message}`); }
      });
  });
  listener.on('error', e => {
    const busy = e.code === 'EADDRINUSE';
    console.error(busy ? `Port ${port} is already in use.` : e.message);
    process.exit(busy ? PORT_IN_USE_EXIT_CODE : 1);
  });
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });

module.exports = { createApp, migrateLegacy, upgradeTasks };
