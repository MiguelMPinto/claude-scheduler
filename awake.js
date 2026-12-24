'use strict';
// Waking from Modern Standby cannot be relied on, so this keeps the computer from sleeping before a
// start. One hidden process per data folder; it ends when no task waits for it. Power plans stay as they are.
const path = require('path');
const { spawn } = require('child_process');
const { createStore, acquireLock } = require('./store');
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

async function watch(store, hold, pollMs) {
  let release = null;
  const drop = () => { release?.(); release = null; };
  try {
    for (let failures = 0; failures < MAX_FAILURES;) {
      try {
        const { tasks, states, now } = read(store);
        failures = 0;
        if (!awaitedStarts(tasks, states, now).length) return;
        if (!mustHold(tasks, states, now)) drop();
        // On battery Windows may sleep anyway, and it would only drain it.
        else release ??= hold(() => { release = null; }, { acOnly: true });
      } catch (e) {
        failures++; // a file may be in use for a moment
        console.error(e.message);
      }
      await sleep(pollMs);
    }
  } finally { drop(); }
}

async function serveAwake({ store, hold = keepAwake, pollMs = POLL_MS }) {
  for (;;) {
    const unlock = await acquireLock(path.join(store.dataDir, 'awake'));
    if (!unlock) return;
    try { await watch(store, hold, pollMs); } finally { await unlock(); }
    // A task saved while this one was ending found the lock taken.
    try {
      const { tasks, states, now } = read(store);
      if (!awaitedStarts(tasks, states, now).length) return;
    } catch { return; }
  }
}

// Detached, so that it outlives the server or the run that asked for it.
function startAwake(store) {
  if (!store.readTasks().some(task => task.stayAwake)) return;
  const child = spawn(process.execPath, [__filename, '--data', store.dataDir], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', e => console.error(`Cannot keep the computer awake: ${e.message}`));
  child.unref();
}

if (require.main === module) {
  const data = process.argv.indexOf('--data');
  serveAwake({ store: createStore(data === -1 ? __dirname : path.resolve(process.argv[data + 1])) })
    .catch(e => { console.error(e); process.exitCode = 1; });
}

module.exports = { serveAwake, startAwake };
