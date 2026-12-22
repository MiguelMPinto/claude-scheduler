'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { randomBytes, randomUUID } = require('crypto');
const lib = require('./lib');
const { dateKey, isPending } = require('./schedule');
const { createStore, acquireLock } = require('./store');
const { createScheduler } = require('./scheduler');
const { inspectRepo } = require('./git');
const { resolveTool } = require('./cli');

const APP_DIR = __dirname;
const LOG_TAIL_BYTES = 64 * 1024;
const PORT_IN_USE_EXIT_CODE = 3; // launcher.bat turns this into a message

function normalizeTaskInput(body, existing, now) {
  const id = existing?.id || randomUUID();
  const pick = (key, fallback) => body[key] ?? existing?.[key] ?? fallback;
  const text = (key, fallback) => String(pick(key, fallback)).trim();
  const tool = text('tool', 'claude');
  const days = Array.isArray(pick('days')) ? pick('days') : ['daily'];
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
    isolation: text('isolation', 'worktree'),
    branch: text('branch', ''),
    prompt: String(pick('prompt', lib.DEFAULT_PROMPT)),
    enabled: Boolean(pick('enabled', true)),
    lastDeployed: existing?.lastDeployed || null,
    taskSchedulerName: existing?.taskSchedulerName || `${lib.TASK_PREFIX}${id}`
  };
}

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

async function checkRunnable(store, task, now, options) {
  const error = lib.validateTaskInput(task, now, options);
  if (error) throw new Error(error);
  resolveTool(task.tool, store.readSettings(), process.env);
  if (task.isolation === 'worktree') {
    const repo = await inspectRepo(task.projectDir);
    if (task.branch && task.branch.toLowerCase() === repo.current.toLowerCase()) {
      throw new Error(`BRANCH ${task.branch} is checked out in the project; choose another name`);
    }
  }
}

async function saveTask(deps, body, existing, send = () => {}) {
  const task = normalizeTaskInput(body, existing, deps.now());
  const newWork = Boolean(existing) && !same(task, existing, WORK_KEYS);
  const apply = () => applyTask(deps, task, existing, newWork, send);
  return newWork ? withTaskLock(deps.store, task.id, apply) : apply();
}

async function applyTask(deps, task, existing, newWork, send) {
  const { store, scheduler } = deps;
  const now = deps.now();
  const state = store.readState(task.id, { held: newWork });
  const wasEnabled = Boolean(existing) && existing.enabled !== false;

  if (task.enabled) {
    send('Checking the task...');
    await checkRunnable(store, task, now, { allowPast: wasEnabled && same(task, existing, SCHEDULE_KEYS) });
  } else {
    const error = task.name ? lib.branchError(task.branch) : 'TASK NAME is required';
    if (error) throw new Error(error);
  }

  const done = newWork ? false : state.done;
  // Its date has passed, but a retry or a missed run may still be waiting in Task Scheduler.
  const keepAsIs = wasEnabled && !newWork && isPending({ ...task, done }) && isPast(task, now);
  const tasks = store.readTasks();
  const index = tasks.findIndex(item => item.id === task.id);
  send('Updating Task Scheduler...');
  let scheduled = false;
  try {
    if (!keepAsIs) {
      scheduled = await syncSchedule(deps, task, done, now);
      if (scheduled && newWork) await scheduler.unregisterRetries(task);
    }
    if (scheduled) task.lastDeployed = new Date().toISOString();
    if (scheduled) send('Scheduled.');
    else if (!keepAsIs) send('Nothing to schedule: the task is disabled, finished or its date has passed.');
    if (index === -1) tasks.push(task);
    else tasks[index] = task;
    store.writeTasks(tasks);
  } catch (e) {
    if (!existing) {
      await scheduler.unregister(task).catch(() => {});
      fs.rmSync(store.vbsPath(task.id), { force: true });
    } else if (!keepAsIs) {
      await syncSchedule(deps, existing, state.done, now).catch(() => {});
    }
    throw e;
  }
  if (newWork) store.writeState(task.id, resetState(state));
  // Unscheduling also removed the retries. A run in progress writes its own state.
  else if (!scheduled && !keepAsIs && state.nextRetryAt && !isBusy(state)) store.writeState(task.id, { ...state, nextRetryAt: null, safetyRetryAt: null });
  return task;
}

// Version 1 kept a single task in config.json, scheduled under a fixed name.
async function migrateLegacy({ store, scheduler, now = () => new Date() }) {
  const file = path.join(store.dataDir, 'config.json');
  if (!fs.existsSync(file) || store.hasTasks()) return;
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  const promptFile = path.join(store.dataDir, 'prompt.txt');
  const task = normalizeTaskInput({
    name: 'Tarefa Principal', projectDir: old.projectDir, triggerTime: old.triggerTime, days: ['daily'], repeat: true,
    prompt: fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : undefined, enabled: false
  }, null, now());
  store.writeTasks([task]);
  try {
    await scheduler.remove(lib.LEGACY_TASK_NAME);
    await saveTask({ store, scheduler, now }, { enabled: true }, task);
  } catch (e) {
    console.error(`The migrated task is disabled: ${e.message}`);
  }
}

// Version 2 tasks have no tool and their scheduled entry starts an old script. They used to repeat,
// except one-time tasks, which ran on the day after they were saved.
async function upgradeTasks({ store, scheduler, now = () => new Date() }) {
  for (const old of store.readTasks().filter(task => !task.tool)) {
    const body = { tool: 'claude', repeat: true, enabled: old.enabled };
    if (Array.isArray(old.days) && !old.days.length && old.lastDeployed) {
      const day = new Date(old.lastDeployed);
      body.runDate = dateKey(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1));
    }
    try {
      await saveTask({ store, scheduler, now }, body, old);
    } catch (e) {
      console.error(`"${old.name}" is now disabled: ${e.message}`);
      await saveTask({ store, scheduler, now }, { ...body, enabled: false }, old);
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

// The window opens at the current path, which travels in a variable so that no character needs escaping.
// Do not set RootFolder: with MyComputer, Windows ignores the starting path.
function pickFolder(current) {
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = 'Select project folder'",
    '$d.SelectedPath = $env:CLAUDE_SCHEDULER_FOLDER',
    "if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }"
  ].join('; ');
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, CLAUDE_SCHEDULER_FOLDER: current } },
      (error, stdout) => resolve(error ? '' : stdout.trim()));
  });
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
      if (req.headers['x-scheduler-token'] !== token) return res.status(403).json({ ok: false, error: 'This page is out of date. Reload it.' });
    }
    next();
  };
}

function createApp({ store, scheduler, startRunner, ready, pickFolder: pick = pickFolder, token = randomBytes(24).toString('hex'), now = () => new Date() }) {
  const deps = { store, scheduler, now };
  const app = express();
  app.use(onlyThisPage(token));
  app.use(express.json({ limit: '1mb' }));

  // Changes run one at a time, so two requests never overwrite each other's data. They also wait
  // for "ready", the upgrade of data from older versions.
  let queue = Promise.resolve(ready).catch(() => {});
  const exclusive = action => {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  };
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const json = handler => async (req, res) => {
    try { res.json(await handler(req)); } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  };
  const findTask = id => {
    const task = store.readTasks().find(item => item.id === id);
    if (!task) throw fail(404, 'Task not found');
    return task;
  };
  const save = find => async (req, res) => {
    const sse = beginSse(res);
    try {
      const task = await exclusive(() => saveTask(deps, req.body || {}, find(req), sse.send));
      sse.send(`Task "${task.name}" saved.`, 'success');
      sse.end(task);
    } catch (e) {
      sse.send(`Error: ${e.message}`, 'error');
      sse.end(null);
    }
  };

  app.get('/', (req, res) => {
    const page = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
    res.set('Cache-Control', 'no-store').type('html').send(page.replace('__SCHEDULER_TOKEN__', token));
  });
  app.get('/schedule.js', (req, res) => res.sendFile(path.join(APP_DIR, 'schedule.js')));
  app.get('/api/health', (req, res) => res.json({ ok: true, app: 'claude-scheduler' }));
  const isInstalled = tool => {
    try { return Boolean(resolveTool(tool, store.readSettings(), process.env)); } catch { return false; }
  };
  app.get('/api/meta', (req, res) => res.json({
    defaultPrompt: lib.DEFAULT_PROMPT,
    tools: Object.entries(lib.TOOLS).map(([id, { label, models, defaultModel }]) => ({ id, label, models, defaultModel, installed: isInstalled(id) }))
  }));

  app.get('/api/tasks', json(() => store.readTasks().map(task => {
    const state = store.readState(task.id);
    return { ...task, ...state, branch: task.branch, lastBranch: state.lastBranch || '' };
  })));
  app.post('/api/tasks', save(() => null));
  app.put('/api/tasks/:id', save(req => findTask(req.params.id)));

  app.delete('/api/tasks/:id', json(req => exclusive(async () => {
    const task = findTask(req.params.id);
    return withTaskLock(store, task.id, async () => {
      await scheduler.unregister(task);
      store.writeTasks(store.readTasks().filter(item => item.id !== task.id));
      fs.rmSync(store.vbsPath(task.id), { force: true });
      store.deleteState(task.id);
      return { ok: true };
    });
  })));

  app.post('/api/tasks/:id/run', json(req => exclusive(async () => {
    const task = findTask(req.params.id);
    if (isBusy(store.readState(task.id))) throw fail(409, 'The task is already running');
    startRunner(task.id);
    return { ok: true };
  })));

  app.post('/api/tasks/:id/reset', json(req => exclusive(async () => {
    const task = findTask(req.params.id);
    return withTaskLock(store, task.id, async () => {
      let nextRetryAt = null;
      if (task.enabled) {
        const error = lib.validateTaskInput(task, now(), { allowPast: true });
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
      return { ok: true, nextRetryAt };
    });
  })));

  app.get('/api/tasks/:id/log', json(req => {
    const { logFile } = store.readState(findTask(req.params.id).id);
    const file = logFile && path.join(store.logsDir, path.basename(logFile));
    if (!file || !fs.existsSync(file)) return { name: '', text: '' };
    const { size } = fs.statSync(file);
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
    return { name: logFile, text: buffer.toString('utf8') };
  }));

  const orphans = async () => {
    const known = store.readTasks().map(task => task.taskSchedulerName);
    return (await scheduler.list()).filter(({ name }) => !known.some(k => name === k || name.startsWith(`${k}-retry`)));
  };
  app.get('/api/orphans', json(orphans));
  app.delete('/api/orphans/:name', json(req => exclusive(async () => {
    if (!(await orphans()).some(({ name }) => name === req.params.name)) throw fail(404, 'Not found');
    await scheduler.remove(req.params.name);
    return { ok: true };
  })));

  let picking = false;
  app.post('/api/browse', json(async req => {
    if (picking) throw fail(409, 'The folder window is already open');
    picking = true;
    try { return { path: await pick(String(req.body?.path || '')) }; } finally { picking = false; }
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
  let upgraded;
  const ready = new Promise(resolve => { upgraded = resolve; });
  const app = createApp({ store, scheduler, startRunner: startRunnerProcess(store), ready });
  // Upgrade only after getting the port, so two servers never do it at the same time.
  const listener = app.listen(port, '127.0.0.1', () => {
    console.log(`Claude Scheduler -> http://localhost:${port}`);
    migrateLegacy({ store, scheduler })
      .then(() => upgradeTasks({ store, scheduler }))
      .catch(e => console.error(`Upgrade failed: ${e.message}`))
      .finally(upgraded);
  });
  listener.on('error', e => {
    const busy = e.code === 'EADDRINUSE';
    console.error(busy ? `Port ${port} is already in use.` : e.message);
    process.exit(busy ? PORT_IN_USE_EXIT_CODE : 1);
  });
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });

module.exports = { createApp, migrateLegacy, upgradeTasks };
