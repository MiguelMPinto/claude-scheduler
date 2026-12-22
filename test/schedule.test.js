'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../schedule');

const NOW = new Date(2026, 11, 22, 12, 0); // Tuesday
const T = x => ({ id: '1', enabled: true, days: ['daily'], triggerTime: '05:00', ...x });
const fmt = list => list.map(o => `${S.dateKey(o.at)} ${o.at.toTimeString().slice(0, 5)}`);

test('daily task: a time already passed today starts tomorrow', () => {
  const out = fmt(S.nextOccurrences([T()], NOW, 3));
  assert.deepEqual(out, ['2026-12-23 05:00', '2026-12-24 05:00', '2026-12-25 05:00']);
});

test('weekly task: today counts only while its time is still ahead', () => {
  assert.equal(fmt(S.nextOccurrences([T({ days: ['tue'], triggerTime: '23:45' })], NOW, 14))[0], '2026-12-22 23:45');
  assert.equal(fmt(S.nextOccurrences([T({ days: ['tue'] })], NOW, 14))[0], '2026-12-29 05:00');
});

test('one-time task appears once, on its date', () => {
  assert.deepEqual(fmt(S.nextOccurrences([T({ days: [], runDate: '2026-12-23' })], NOW, 14)), ['2026-12-23 05:00']);
});

test('disabled and finished tasks have no future runs, repeating ones do', () => {
  assert.equal(S.nextOccurrences([T({ enabled: false })], NOW, 14).length, 0);
  assert.equal(S.nextOccurrences([T({ done: true })], NOW, 14).length, 0);
  assert.ok(S.nextOccurrences([T({ done: true, repeat: true })], NOW, 14).length > 0);
});

test('calendar: past days never show planned runs', () => {
  const day = d => S.plannedOn([T({ triggerTime: '23:00' })], new Date(2026, 11, d), NOW).length;
  assert.deepEqual([1, 21, 22, 23].map(day), [0, 0, 1, 1]);
  assert.equal(S.plannedOn([T()], new Date(2026, 11, 22), NOW).length, 0);
});

test('keeps the wall-clock time across a clock change', () => {
  const out = fmt(S.nextOccurrences([T()], new Date(2027, 2, 26, 12, 0), 5));
  assert.ok(out.every(x => x.endsWith('05:00')));
  assert.equal(out.length, 5);
});

test('lastOccurrence: finds the run that should have started', () => {
  assert.equal(fmt([{ at: S.lastOccurrence(T(), NOW) }])[0], '2026-12-22 05:00');
  assert.equal(fmt([{ at: S.lastOccurrence(T({ days: ['fri'] }), NOW) }])[0], '2026-12-18 05:00');
  assert.equal(S.lastOccurrence(T({ days: [], runDate: '2026-12-23' }), NOW), null);
});
