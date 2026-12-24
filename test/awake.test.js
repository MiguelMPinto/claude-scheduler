'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox } = require('./helpers/sandbox');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { serveAwake, syncStartup, startupFolder, awakeStatus } = require('../awake');
const { renderAwakeVbs, encodeVbs } = require('../lib');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const at = minutes => new Date(Date.now() + minutes * 60000).toTimeString().slice(0, 5);
async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await sleep(10);
  assert.ok(condition());
}

// Nothing here asks this computer for anything.
function fakeHold() {
  const events = [];
  let fail = null;
  return {
    events, die: () => fail('gone'),
    hold: (onError, options) => {
      fail = onError;
      events.push(options.acOnly ? 'hold on mains' : 'hold');
      return () => events.push('release');
    }
  };
}

test('awake holds once, releases, exits; a second one exits at once', async t => {
  const s = sandbox(t);
  const fake = fakeHold();
  s.store.writeTasks([s.task({ stayAwake: true, triggerTime: at(60) })]);
  const first = serveAwake({ store: s.store, hold: fake.hold, pollMs: 10 });
  await until(() => fake.events.length);
  await serveAwake({ store: s.store, hold: fake.hold, pollMs: 10 });
  await sleep(50);
  assert.deepEqual(fake.events, ['hold on mains']);
  // A request that ended is asked for again.
  fake.die();
  await until(() => fake.events.length === 2);
  // Tasks change while it runs: far away is waited for without holding, and nothing ends it.
  s.store.writeTasks([s.task({ stayAwake: true, days: [], runDate: '2099-01-01' })]);
  await until(() => fake.events.at(-1) === 'release');
  s.store.writeTasks([s.task({ stayAwake: false })]);
  await first;
  assert.deepEqual(fake.events, ['hold on mains', 'hold on mains', 'release']);
});

test('awake releases when the task is gone, and gives up on tasks it cannot read', async t => {
  const s = sandbox(t);
  const fake = fakeHold();
  s.store.writeTasks([s.task({ stayAwake: true, triggerTime: at(60) })]);
  const running = serveAwake({ store: s.store, hold: fake.hold, pollMs: 5 });
  await until(() => fake.events.length);
  require('fs').writeFileSync(require('path').join(s.dataDir, 'tasks.json'), 'not json');
  await running;
  assert.deepEqual(fake.events, ['hold on mains', 'release']);
});

// A temporary folder stands for the Startup folder of Windows, which no test touches.
function startupDir(s) {
  const dir = path.join(s.root, 'Arranque');
  fs.mkdirSync(dir);
  return dir;
}

test('the startup file exists only while a task asks', t => {
  const s = sandbox(t);
  const dir = startupDir(s);
  fs.writeFileSync(path.join(dir, 'other.vbs'), 'not ours');
  const files = () => fs.readdirSync(dir).filter(name => name !== 'other.vbs');
  const set = changes => { s.store.writeTasks([s.task(changes)]); syncStartup(s.store, dir); return files().length; };
  assert.equal(set({ stayAwake: false }), 0);
  assert.equal(set({ stayAwake: true }), 1);
  assert.match(files()[0], /^claude-scheduler-awake-[0-9a-f]+\.vbs$/);
  const content = fs.readFileSync(path.join(dir, files()[0]));
  assert.deepEqual([...content.subarray(0, 2)], [0xff, 0xfe]);
  assert.ok(content.toString('utf16le').includes(s.dataDir));
  assert.equal(set({ stayAwake: true, enabled: false }), 0);
  assert.equal(set({ stayAwake: true }), 1);
  s.store.writeTasks([]);
  syncStartup(s.store, dir);
  assert.deepEqual(fs.readdirSync(dir), ['other.vbs']);
});

test('a startup folder that is missing or wrong affects nothing', t => {
  const s = sandbox(t);
  s.store.writeTasks([s.task({ stayAwake: true })]);
  syncStartup(s.store, path.join(s.root, 'missing'));
  syncStartup(s.store, undefined);
  assert.equal(startupFolder({ CLAUDE_SCHEDULER_STARTUP: 'x', APPDATA: 'y' }), 'x');
  assert.match(startupFolder({ APPDATA: 'y' }), /^y.*Startup$/);
});

test('the startup script runs with accents and percent signs in its paths', t => {
  const s = sandbox(t);
  const dir = path.join(s.root, 'Ação %OS%');
  fs.mkdirSync(dir);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, "require('fs').writeFileSync(require('path').join(__dirname, 'ran.json'), JSON.stringify(process.argv.slice(2)))");
  const vbs = path.join(dir, 'start.vbs');
  const run = nodePath => {
    fs.writeFileSync(vbs, encodeVbs(renderAwakeVbs({ nodePath, scriptPath: probe, dataDir: dir, startupDir: dir })));
    execFileSync('cscript.exe', ['//B', '//Nologo', vbs], { windowsHide: true, timeout: 30000 });
  };
  run(path.join(dir, 'no-node.exe')); // says nothing
  run(process.execPath);
  const ran = path.join(dir, 'ran.json');
  for (const end = Date.now() + 20000; !fs.existsSync(ran) && Date.now() < end;) execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 100)']);
  assert.deepEqual(JSON.parse(fs.readFileSync(ran, 'utf8')), ['--data', dir, '--startup', dir]);
});

test('awake says what it does, and removes the startup file when it ends', async t => {
  const s = sandbox(t);
  const dir = startupDir(s);
  const fake = fakeHold();
  let onPower;
  const hold = (onError, options) => { onPower = options.onPower; return fake.hold(onError, options); };
  assert.equal(awakeStatus(s.store), 'none');
  s.store.writeTasks([s.task({ stayAwake: true, triggerTime: at(60) })]);
  assert.equal(awakeStatus(s.store), 'off');
  const running = serveAwake({ store: s.store, hold, pollMs: 10, startupDir: dir });
  await until(() => awakeStatus(s.store) === 'holding');
  assert.equal(fs.readdirSync(dir).length, 1);
  onPower(true);
  assert.equal(awakeStatus(s.store), 'battery');
  onPower(false);
  assert.equal(awakeStatus(s.store), 'holding');
  s.store.writeTasks([s.task({ stayAwake: true, days: [], runDate: '2099-01-01' })]);
  await until(() => awakeStatus(s.store) === 'waiting');
  s.store.writeTasks([]);
  await running;
  assert.deepEqual(fs.readdirSync(dir), []);
});
