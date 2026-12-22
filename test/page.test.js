'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Schedule = require('../schedule');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));

function element() {
  const children = [];
  return {
    children, value: '', textContent: '', className: '', hidden: false, disabled: false, checked: false, style: {},
    classList: { add() {}, remove() {} }, dataset: {}, addEventListener() {}, focus() {},
    append(...items) { children.push(...items); },
    appendChild(item) { children.push(item); },
    replaceChildren(...items) { children.splice(0, children.length, ...items); },
    set innerHTML(text) { children.length = 0; }
  };
}

// The real page script on the few parts of a browser that it needs.
function page({ respond = () => new Promise(() => {}), confirm = () => true } = {}) {
  const elements = new Map();
  const context = vm.createContext({
    Schedule, URL, console, setInterval() {}, confirm, location: { host: 'test' },
    Option: function Option(label, value) { return Object.assign(element(), { textContent: label, value }); },
    fetch: async (url, options = {}) => {
      if (url === '/api/meta') return new Promise(() => {}); // set below instead
      const body = await respond(options.method || 'GET', url, options.body && JSON.parse(options.body));
      return { ok: true, json: async () => body };
    },
    document: {
      hidden: false, addEventListener() {}, createElement: element,
      querySelector: () => ({ content: 'token' }), querySelectorAll: () => [],
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      }
    }
  });
  vm.runInContext(script, context);
  const run = code => vm.runInContext(code, context);
  run(`meta = { defaultPrompt: 'default', tools: [
    { id: 'claude', label: 'Claude Code', models: [['opus', 'Opus'], ['sonnet', 'Sonnet']], defaultModel: 'sonnet', installed: true },
    { id: 'codex', label: 'Codex CLI', models: null, defaultModel: '', installed: false }] }`);
  return { run, $: id => context.document.getElementById(id), context };
}

const text = node => [node.textContent, ...node.children.map(text)].join(' ');
const task = (overrides = {}) => ({
  id: 'one', name: 'One', projectDir: 'C:\\dev\\x', triggerTime: '05:00', tool: 'claude', model: 'opus', days: ['daily'],
  runDate: null, repeat: false, isolation: 'worktree', branch: '', prompt: 'p', enabled: true, status: 'pending', history: [], ...overrides
});

test('the error and the next attempt are separate sentences', () => {
  const p = page();
  const status = x => { p.context.item = task(x); return p.run('statusLine(item).textContent'); };
  const nextRetryAt = '2026-12-22T15:00:00';
  assert.match(status({ status: 'failed', lastError: 'Exit code 7', nextRetryAt }), /Exit code 7\. Next attempt: /);
  assert.match(status({ status: 'failed', lastError: 'It broke.', nextRetryAt }), /It broke\. Next attempt: /);
  assert.match(status({ status: 'interrupted', lastError: 'The run was interrupted', nextRetryAt }), /interrupted\. Next attempt: /);
});

test('a run without changes says so', () => {
  const p = page();
  p.context.item = task({ status: 'succeeded', done: true, noChanges: true, lastBranch: '' });
  assert.match(p.run('statusLine(item).textContent'), /nothing changed/);
});

test('an interrupted task can run again before its safety retry', () => {
  const p = page();
  p.context.item = task({ status: 'interrupted', nextRetryAt: '2099-01-01T00:00:00' });
  assert.equal(p.run('canRunAgain(item)'), true);
  p.context.item = task({ status: 'failed', nextRetryAt: '2099-01-01T00:00:00' });
  assert.equal(p.run('canRunAgain(item)'), false);
});

test('unsaved changes are only discarded after a confirmation', () => {
  let answer = false, asked = 0;
  const p = page({ confirm: () => { asked++; return answer; } });
  p.context.first = task();
  p.context.second = task({ id: 'two', name: 'Two' });
  p.run('tasks = [first, second]; loadTask(first); openTask(second)');
  assert.equal(asked, 0);
  assert.equal(p.$('taskName').value, 'Two');
  p.$('prompt').value = 'edited';
  p.run('openTask(first)');
  p.run('clearByUser()');
  assert.equal(asked, 2);
  assert.equal(p.$('prompt').value, 'edited');
  answer = true;
  p.run('openTask(first)');
  assert.equal(p.$('taskName').value, 'One');
  p.run('clearByUser()');
  assert.equal(p.$('taskName').value, '');
  assert.equal(asked, 3);
});

test('a model outside the list is kept and can be typed', () => {
  const p = page();
  p.run(`setTool('claude', 'claude-sonnet-4-6')`);
  assert.equal(p.$('modelText').hidden, false);
  assert.equal(p.run('taskFromForm().model'), 'claude-sonnet-4-6');
  p.run(`setTool('claude')`);
  assert.equal(p.$('modelText').hidden, true);
  assert.equal(p.run('taskFromForm().model'), 'sonnet');
  p.run(`setTool('codex', 'x')`);
  assert.equal(p.$('model').hidden, true);
  assert.equal(p.run('taskFromForm().model'), 'x');
});

test('the tool list marks the tools that are not installed', () => {
  const p = page();
  assert.deepEqual([...p.run('toolOptions()')].map(option => option.textContent), ['Claude Code', 'Codex CLI (not installed)']);
});

test('test runs that end together all keep their result', async () => {
  const p = page({ respond: async (method, url) => ({ name: 'x.log', text: `log of ${url.split('/')[3]}` }) });
  p.context.list = [task({ status: 'succeeded', startedAt: 'b' }), task({ id: 'two', name: 'Two', status: 'failed', lastError: 'boom', startedAt: 'b' })];
  await p.run(`tasks = list; for (const { id } of tasks) watching.set(id, { since: 0, startedAt: 'a' }); checkTestRuns()`);
  const output = text(p.$('console'));
  for (const expected of ['log of one', 'Test run of "One" succeeded', 'log of two', 'Test run of "Two" failed: boom']) assert.ok(output.includes(expected), expected);
});

test('a disabled leftover task is not said to run', async () => {
  const p = page({ respond: async () => [{ name: 'A', state: 'Disabled' }, { name: 'B', state: 'Ready' }] });
  await p.run('loadOrphans()');
  const [disabled, ready] = p.$('orphans').children.map(text);
  assert.doesNotMatch(disabled, /may still run/);
  assert.match(disabled, /will not run/);
  assert.match(ready, /may still run/);
});

test('Browse sends the current path and waits for one window at a time', async () => {
  let answer;
  const sent = [];
  const p = page({ respond: (method, url, body) => url === '/api/browse' ? (sent.push(body), new Promise(resolve => { answer = resolve; })) : new Promise(() => {}) });
  p.$('projectDir').value = 'C:\\old';
  const pending = p.run('browse()');
  await new Promise(setImmediate);
  assert.equal(p.$('browseBtn').disabled, true);
  answer({ path: 'C:\\new' });
  await pending;
  assert.equal(p.$('browseBtn').disabled, false);
  assert.equal(p.$('projectDir').value, 'C:\\new');
  assert.deepEqual(sent.map(body => ({ ...body })), [{ path: 'C:\\old' }]);
});

test('an interrupted run is named in the calendar', () => {
  const p = page();
  p.context.list = [task({ enabled: false, history: [{ startedAt: '2026-12-01T05:00:00', ok: false, interrupted: true }] })];
  p.run('tasks = list; renderDayDetail(new Date(2026, 11, 1))');
  assert.match(text(p.$('dayDetail')), /Interrupted/);
});
