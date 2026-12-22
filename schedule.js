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

  return { dateKey, isPending, plannedOn, nextOccurrences, lastOccurrence };
});
