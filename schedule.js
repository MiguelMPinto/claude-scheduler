// Date logic shared by the web page, the server and the tests.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Schedule = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';
  const JS_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

  function dateKey(date) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
  }

  // Any enabled task that has not finished for good.
  function isPending(task) {
    return Boolean(task.enabled && (!task.done || task.repeat));
  }

  function runsOn(task, day) {
    if (!Array.isArray(task.days)) return false;
    if (task.days.length === 0) return task.runDate === dateKey(day);
    return task.days[0] === 'daily' || task.days.includes(JS_DAYS[day.getDay()]);
  }

  function atTime(day, triggerTime) {
    const [h, m] = String(triggerTime || '00:00').split(':').map(Number);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
  }

  function plannedOn(tasks, day, now) {
    return tasks
      .filter(task => isPending(task) && runsOn(task, day))
      .map(task => ({ task, at: atTime(day, task.triggerTime) }))
      .filter(item => item.at >= now)
      .sort((a, b) => a.at - b.at);
  }

  function nextOccurrences(tasks, now, horizonDays) {
    const out = [];
    for (let i = 0; i <= horizonDays; i++) {
      out.push(...plannedOn(tasks, new Date(now.getFullYear(), now.getMonth(), now.getDate() + i), now));
    }
    const end = new Date(now);
    end.setDate(end.getDate() + horizonDays);
    return out.filter(item => item.at <= end);
  }

  function lastOccurrence(task, now) {
    if (Array.isArray(task.days) && task.days.length === 0) {
      const [y, m, d] = String(task.runDate || '').split('-').map(Number);
      const at = atTime(new Date(y, m - 1, d), task.triggerTime);
      return at <= now ? at : null;
    }
    for (let i = 0; i <= 7; i++) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      if (runsOn(task, day) && atTime(day, task.triggerTime) <= now) return atTime(day, task.triggerTime);
    }
    return null;
  }

  const HOLD_BEFORE_MS = 12 * 3600000;
  const HOLD_AFTER_MS = 10 * 60000;

  function firstStartFrom(task, from) {
    if (Array.isArray(task.days) && task.days.length === 0) {
      const [y, m, d] = String(task.runDate || '').split('-').map(Number);
      const at = atTime(new Date(y, m - 1, d), task.triggerTime);
      return at >= from ? at : null;
    }
    for (let i = 0; i <= 7; i++) {
      const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
      if (runsOn(task, day) && atTime(day, task.triggerTime) >= from) return atTime(day, task.triggerTime);
    }
    return null;
  }

  // The starts that the computer is to be kept awake for, of the tasks that ask for it: the next
  // one and the booked retries, each until ten minutes after it. "states" is by task id.
  function awaitedStarts(tasks, states, now) {
    const from = new Date(now.getTime() - HOLD_AFTER_MS);
    return tasks.flatMap(task => {
      const state = states[task.id] || {};
      if (!task.stayAwake || !isPending({ ...task, done: state.done })) return [];
      const retries = [state.nextRetryAt, state.safetyRetryAt].filter(Boolean).map(at => new Date(at));
      return [firstStartFrom(task, from), ...retries].filter(at => at && at >= from);
    });
  }

  // A repeating task must not keep a laptop up for days, so only the last hours before a start count.
  function mustHold(tasks, states, now) {
    return awaitedStarts(tasks, states, now).some(at => at - now <= HOLD_BEFORE_MS);
  }

  return { dateKey, isPending, plannedOn, nextOccurrences, lastOccurrence, awaitedStarts, mustHold };
});
