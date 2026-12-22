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
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      pause(25);
    }
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${path.basename(file)}: ${e.message}`);
  }
}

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

function createStore(dataDir) {
  const at = (...parts) => path.join(dataDir, ...parts);
  const tasksFile = at('tasks.json');
  const readSettings = () => readJson(at('settings.json'), {});
  const stateFile = id => at('state', `${id}.json`);

  // A run holds this lock from start to finish, and the server holds it while it changes the task.
  const taskKey = id => stateFile(id);

  function readStateFile(id) {
    try { return readJson(stateFile(id), {}); } catch (e) {
      // One damaged file must not hide every other task.
      console.error(e.message);
      fs.renameSync(stateFile(id), `${stateFile(id)}.damaged-${Date.now()}`);
      return {};
    }
  }

  // Pass held when the caller holds the task lock: then no run can be in progress.
  function readState(id, { held = false } = {}) {
    const state = { status: 'pending', done: false, attempts: 0, history: [], ...readStateFile(id) };
    if (['running', 'waiting'].includes(state.status) && (held || !isLocked(taskKey(id)))) {
      const { startedAt, trigger, lastBranch = '', safetyRetryAt } = state;
      state.history = [...state.history, { startedAt, finishedAt: null, ok: false, interrupted: true, trigger, branch: lastBranch }];
      if (new Date(safetyRetryAt || 0) > new Date()) state.nextRetryAt = safetyRetryAt;
      state.status = 'interrupted';
      state.lastError = 'The run was interrupted before it finished';
      state.lastErrorKind = 'interrupted';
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
    readTasks: () => readJson(tasksFile, []),
    hasTasks: () => fs.existsSync(tasksFile),
    writeTasks: tasks => writeJson(tasksFile, tasks),
    readSettings,
    // Outside the app folder: Claude Code also reads the CLAUDE.md of every parent folder.
    worktreesDir: () => readSettings().worktreesDir
      || path.join(process.env.LOCALAPPDATA || os.homedir(), 'claude-scheduler', 'worktrees'),
    taskKey,
    readState,
    writeState,
    deleteState: id => fs.rmSync(stateFile(id), { force: true })
  };
}

module.exports = { createStore, acquireLock };
