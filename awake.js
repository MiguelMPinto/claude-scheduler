'use strict';
// Waking from Modern Standby cannot be relied on, so this keeps the computer from sleeping before a
// start. One hidden process per data folder; it ends when no task waits for it. Power plans stay as they are.
// While a task asks, a file in the Startup folder starts it again after a sign-in.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createHash } = require('crypto');
const { createStore, acquireLock, isLocked } = require('./store');
const { renderAwakeVbs, encodeVbs } = require('./lib');
const { awaitedStarts, mustHold } = require('./schedule');
const { keepAwake } = require('./cli');

const POLL_MS = 60000;
const MAX_FAILURES = 10;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function read(store) {
  const tasks = store.readTasks();
  const states = Object.fromEntries(tasks.filter(task => task.stayAwake).map(task => [task.id, store.readState(task.id)]));
  return { tasks, states, now: new Date() };
}

const lockKey = store => path.join(store.dataDir, 'awake');
const needed = store => {
  const { tasks, states, now } = read(store);
  return awaitedStarts(tasks, states, now).length > 0;
};

const startupFolder = env => env.CLAUDE_SCHEDULER_STARTUP || (env.APPDATA && path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));

// One name for each data folder, and one that nothing else would use.
const startupFile = (store, dir) => path.join(dir, `claude-scheduler-awake-${createHash('sha1').update(path.resolve(store.dataDir).toLowerCase()).digest('hex').slice(0, 8)}.vbs`);

// The file is there only while a task needs the helper. A problem with it affects nothing else.
function syncStartup(store, startupDir) {
  if (!startupDir) return;
  try {
    const file = startupFile(store, startupDir);
    if (!needed(store)) return fs.rmSync(file, { force: true });
    const content = encodeVbs(renderAwakeVbs({ nodePath: process.execPath, scriptPath: __filename, dataDir: store.dataDir, startupDir }));
    let old = null;
    try { old = fs.readFileSync(file); } catch { /* not there yet */ }
    if (!old?.equals(content)) fs.writeFileSync(file, content);
  } catch (e) { console.error(`Cannot update the startup file: ${e.message}`); }
}

// What the page says: "none" when no task asks, "off" without a helper, "waiting" until 12 hours before.
function awakeStatus(store) {
  if (!needed(store)) return 'none';
  if (!isLocked(lockKey(store))) return 'off';
  let seen = {};
  try { seen = store.readAwake(); } catch { /* written a moment later */ }
  if (!seen.holding) return 'waiting';
  return seen.battery ? 'battery' : 'holding';
}

async function watch(store, hold, pollMs) {
  let release = null;
  let battery = false;
  const note = () => {
    try { store.writeAwake({ holding: Boolean(release), battery: Boolean(release) && battery }); } catch { /* the next one may work */ }
  };
  const drop = () => { release?.(); release = null; };
  try {
    for (let failures = 0; failures < MAX_FAILURES;) {
      try {
        const { tasks, states, now } = read(store);
        failures = 0;
        if (!awaitedStarts(tasks, states, now).length) return;
        if (!mustHold(tasks, states, now)) drop();
        // On battery Windows may sleep anyway, and it would only drain it.
        else release ??= hold(() => { release = null; note(); }, { acOnly: true, onPower: offline => { battery = offline; note(); } });
        note();
      } catch (e) {
        failures++; // a file may be in use for a moment
        console.error(e.message);
      }
      await sleep(pollMs);
    }
  } finally { drop(); }
}

async function serveAwake({ store, hold = keepAwake, pollMs = POLL_MS, startupDir }) {
  for (;;) {
    const unlock = await acquireLock(lockKey(store));
    if (!unlock) return;
    try {
      syncStartup(store, startupDir);
      store.writeAwake({ holding: false, battery: false }); // nothing of an earlier helper
      await watch(store, hold, pollMs);
    } finally { await unlock(); }
    syncStartup(store, startupDir);
    // A task saved while this one was ending found the lock taken.
    try {
      const { tasks, states, now } = read(store);
      if (!awaitedStarts(tasks, states, now).length) return;
    } catch { return; }
  }
}

// Detached, so that it outlives the server or the run that asked for it.
function startAwake(store, { startupDir } = {}) {
  syncStartup(store, startupDir);
  if (!store.readTasks().some(task => task.stayAwake)) return;
  const args = [__filename, '--data', store.dataDir, ...(startupDir ? ['--startup', startupDir] : [])];
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', e => console.error(`Cannot keep the computer awake: ${e.message}`));
  child.unref();
}

if (require.main === module) {
  const value = name => {
    const at = process.argv.indexOf(name);
    return at === -1 ? undefined : path.resolve(process.argv[at + 1]);
  };
  serveAwake({ store: createStore(value('--data') || __dirname), startupDir: value('--startup') })
    .catch(e => { console.error(e); process.exitCode = 1; });
}

module.exports = { serveAwake, startAwake, syncStartup, startupFolder, awakeStatus };
