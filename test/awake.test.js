'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox } = require('./helpers/sandbox');
const { serveAwake } = require('../awake');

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
