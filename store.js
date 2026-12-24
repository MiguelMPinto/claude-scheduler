'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const HISTORY_LIMIT = 200;

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Write to a temporary file and rename, so a crash never leaves half a file.
// fs.rmSync does nothing, and says nothing, for a path with accents in some versions of Node.
function removeFile(file) {
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 2), null, 'utf8');
    fs.fsyncSync(fd); // otherwise a power cut can leave the renamed file empty
  } finally { fs.closeSync(fd); }
  for (let attempt = 0; ; attempt++) {
    try { return fs.renameSync(tmp, file); } catch (e) {
      // Windows refuses the rename while another process is reading the target.
      if (attempt >= 20 || !IN_USE.includes(e.code)) {
        removeFile(tmp);
        throw e;
      }
      pause(25);
    }
  }
}

const IN_USE = ['EPERM', 'EACCES', 'EBUSY'];

function readJson(file, fallback) {
  const fail = (e, damaged) => Object.assign(new Error(`Cannot read ${path.basename(file)}: ${e.message}`), { damaged });
  let bytes;
  for (let attempt = 0; !bytes; attempt++) {
    try { bytes = fs.readFileSync(file); } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      // Backup and antivirus programs hold files for a moment.
      if (attempt >= 20 || !IN_USE.includes(e.code)) throw fail(e, false);
      pause(25);
    }
  }
  // Notepad and PowerShell may add a byte order mark or write UTF-16.
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8';
  try { return JSON.parse(new TextDecoder(encoding).decode(bytes)); } catch (e) { throw fail(e, true); }
}

const defaultWorktreesDir = () => path.join(process.env.LOCALAPPDATA || os.homedir(), 'claude-scheduler', 'worktrees');

const DAMAGED = 'The record of this task was damaged, so its history is lost. If it had finished, it will run again.';

const PIPES = '\\\\.\\pipe\\';
const lockName = key => `claude-scheduler-${createHash('sha1').update(path.resolve(key).toLowerCase()).digest('hex')}`;
const isLocked = key => fs.readdirSync(PIPES).includes(lockName(key));

// One holder at a time. A named pipe is the lock: Windows removes it when its process ends, so a crash
// or a power cut never leaves a stale lock. Resolves to a release function, or null when waitMs runs out.
async function acquireLock(key, { waitMs = 0, pollMs = 5000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const server = net.createServer(socket => socket.destroy());
    const held = await new Promise((resolve, reject) => {
      server.once('error', e => (['EADDRINUSE', 'EACCES'].includes(e.code) ? resolve(false) : reject(e)));
      server.listen(PIPES + lockName(key), () => resolve(true));
    });
    if (held) {
      server.unref();
      return () => new Promise(resolve => server.close(resolve));
    }
    if (Date.now() >= deadline) return null;
    await sleep(pollMs);
  }
}

// These are the names of files, so an id must not lead to another folder.
const TASK_ID = /^[\w-]+$/;

function checkTasks(tasks) {
  const fail = problem => { throw new Error(`Cannot read tasks.json: ${problem}`); };
  if (!Array.isArray(tasks)) fail('it is not a list of tasks');
  const ids = new Set();
  tasks.forEach((task, index) => {
    if (typeof task?.id !== 'string' || !TASK_ID.test(task.id)) fail(`entry ${index + 1} is not a task`);
    if (ids.has(task.id)) fail(`entry ${index + 1} has the same id as another task`);
    ids.add(task.id);
  });
  return tasks;
}

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function createStore(dataDir) {
  const at = (...parts) => path.join(dataDir, ...parts);
  const tasksFile = at('tasks.json');
  const readSettings = () => readJson(at('settings.json'), {});
  const stateFile = id => at('state', `${id}.json`);

  // A run holds this lock from start to finish, and the server holds it while it changes the task.
  const taskKey = id => stateFile(id);

  function readStateFile(id) {
    let state = null;
    try { state = readJson(stateFile(id), null); } catch (e) {
      if (!e.damaged) throw e; // the content may be fine: setting it aside would lose the history
      // One damaged file must not hide every other task.
      console.error(e.message);
      fs.renameSync(stateFile(id), `${stateFile(id)}.damaged-${Date.now()}`);
    }
    if (!isRecord(state)) return wasDamaged(id) ? { warning: DAMAGED } : {};
    return { ...state, history: Array.isArray(state.history) ? state.history.filter(isRecord) : [] };
  }

  // Signs of life, and what the VBS saw: all that is known about a run whose process just ended.
  const aliveFile = id => at('state', `${id}.alive`);
  const exitFile = id => at('state', `${id}.exit`);
  // Why a watch could not continue the run yet.
  const blockedFile = id => at('state', `${id}.blocked`);

  // A record that is missing, damaged or about an older run says nothing.
  function lastSigns(id, { startedAt, launch }) {
    const signs = {};
    try {
      const alive = readJson(aliveFile(id), null);
      if (alive?.startedAt === startedAt) signs.lastSeen = alive.seen;
    } catch { /* unknown */ }
    try {
      const [start, code] = fs.readFileSync(exitFile(id), 'utf8').split(/\r?\n/);
      if (launch && start === launch && /^-?\d+$/.test(code)) signs.exitCode = Number(code);
    } catch { /* unknown */ }
    return signs;
  }

  // Until there is a new record.
  function wasDamaged(id) {
    try { return fs.readdirSync(at('state')).some(name => name.startsWith(`${id}.json.damaged-`)); } catch { return false; }
  }

  // Pass held when the caller holds the task lock: then no run can be in progress.
  function readState(id, { held = false } = {}) {
    const state = { status: 'pending', done: false, attempts: 0, history: [], ...readStateFile(id) };
    const last = state.history.at(-1);
    const sending = last?.publish?.status === 'publishing';
    const busy = ['running', 'waiting'].includes(state.status);
    if (!(busy || sending) || (!held && isLocked(taskKey(id)))) return state;
    if (sending) {
      const publish = { ...last.publish, status: 'failed', reason: 'interrupted', message: 'Sending to GitHub was interrupted.' };
      state.history = [...state.history.slice(0, -1), { ...last, publish }];
    }
    if (busy) {
      const { startedAt, trigger, lastBranch = '', safetyRetryAt, logFile } = state;
      state.history = [...state.history, {
        startedAt, finishedAt: null, ok: false, interrupted: true, trigger, branch: lastBranch,
        ...(logFile && { logFile }), ...lastSigns(id, state)
      }];
      if (new Date(safetyRetryAt || 0) > new Date()) state.nextRetryAt = safetyRetryAt;
      state.status = 'interrupted';
      state.lastError = 'The run was interrupted before it finished';
      state.lastErrorKind = 'interrupted';
      try {
        const blocked = readJson(blockedFile(id), null);
        if (blocked?.startedAt === startedAt) state.warning = blocked.reason;
      } catch { /* unknown */ }
    }
    return state;
  }

  function writeState(id, state) {
    writeJson(stateFile(id), { ...state, history: (state.history || []).slice(-HISTORY_LIMIT) });
  }

  return {
    dataDir,
    logsDir: at('logs'),
    vbsPath: id => at(`run-claude-${id}.vbs`),
    readTasks: () => checkTasks(readJson(tasksFile, [])),
    hasTasks: () => fs.existsSync(tasksFile),
    writeTasks: tasks => writeJson(tasksFile, tasks),
    readSettings,
    // Outside the app folder: Claude Code also reads the CLAUDE.md of every parent folder.
    worktreesDir: () => readSettings().worktreesDir || defaultWorktreesDir(),
    taskKey,
    readState,
    writeState,
    writeBlocked: (id, startedAt, reason) => writeJson(blockedFile(id), { startedAt, reason }),
    writeAlive: (id, startedAt, seen = new Date()) => writeJson(aliveFile(id), { startedAt, seen: seen.toISOString() }),
    writeAwake: value => writeJson(at('awake.json'), value),
    readAwake: () => readJson(at('awake.json'), {}),
    deleteState: id => [stateFile(id), aliveFile(id), exitFile(id), blockedFile(id)].forEach(removeFile)
  };
}

module.exports = { createStore, acquireLock, isLocked, defaultWorktreesDir, removeFile };
