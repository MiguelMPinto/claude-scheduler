'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createDom, load, text, find, findAll } = require('./page-dom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TOOLS = [
  { id: 'claude', reportsUsage: true, label: 'Claude Code', models: [['opus', 'Opus'], ['sonnet', 'Sonnet']], defaultModel: 'sonnet', permissions: [['bypass', 'Bypass permissions', 'Never asks.'], ['auto', 'Auto', 'Decides by itself.']], efforts: EFFORTS, canFork: true, installed: true, version: '2.1.355', problem: null, install: { command: 'x', url: 'https://code.claude.com/docs' } },
  { id: 'codex', label: 'Codex CLI', models: null, defaultModel: '', permissions: [['sandbox', 'Sandbox', 'Project folder only.'], ['auto', 'Auto', 'x']], efforts: EFFORTS, canFork: true, installed: false, version: '', problem: 'Codex CLI is not installed.', install: { command: 'npm install -g @openai/codex', url: 'https://example.com/codex' } },
  { id: 'copilot', label: 'GitHub Copilot', models: null, defaultModel: '', efforts: EFFORTS, canFork: false, installed: true, version: '1.0.0', problem: null, install: { command: 'x', url: 'https://example.com' } },
  { id: 'gemini', label: 'Gemini CLI', models: null, defaultModel: '', efforts: [], canFork: false, installed: true, version: '1.0.0', problem: null, install: { command: 'x', url: 'https://example.com' } }
];

// The real page scripts on the few parts of a browser that they need. "answer" replies to the confirmations.
function page({ respond = () => new Promise(() => {}), answer = () => true } = {}) {
  const asked = [], sent = [], headers = [];
  let started = false; // what the page loads by itself never arrives, so each test sets its own data
  const { context, document } = createDom({
    fetch: async (url, options = {}) => {
      if (!started) return new Promise(() => {});
      const body = options.body && JSON.parse(options.body);
      sent.push({ method: options.method || 'GET', url, body });
      headers.push(options.headers);
      const reply = await respond(options.method || 'GET', url, body);
      return { ok: !reply?.fails, status: reply?.fails ? 500 : 200, json: async () => reply };
    }
  });
  load(context, 'picker.js');
  load(context, 'page.js');
  const run = code => vm.runInContext(code, context);
  Object.assign(context, { testTools: TOOLS, testAsk: async question => { asked.push(question); return answer(question); } });
  run(`meta = { defaultPrompt: 'default', tools: testTools }; var realAsk = ask; ask = testAsk; $('tool').replaceChildren(...toolOptions()); clearForm()`);
  started = true;
  return { run, $: id => document.getElementById(id), context, asked, sent, headers, set(values) { Object.assign(context, values); return this; } };
}

const task = (overrides = {}) => ({
  id: 'one', name: 'One', projectDir: 'C:\\dev\\x', triggerTime: '05:00', tool: 'claude', model: 'opus', effort: '', days: ['daily'],
  runDate: null, repeat: false, isolation: 'worktree', branch: '', prompt: 'p', enabled: true, context: true, github: true, session: null,
  status: 'pending', history: [], lastRun: null, ...overrides
});
const PUBLISHED = { status: 'published', reason: null, message: null, files: [], repo: 'o/n', branch: 'auto/x', commit: 'c', prNumber: 12, prUrl: 'https://github.com/o/n/pull/12', hasWorkflows: true };
const aRun = (overrides = {}) => ({
  startedAt: '2026-12-22T05:00:00.000Z', finishedAt: '2026-12-22T05:12:30.000Z', ok: true, interrupted: false, trigger: 'schedule', tool: 'claude', model: 'sonnet',
  effort: 'high', branch: 'auto/x', base: 'a', baseBranch: 'main', noChanges: false, files: 3, insertions: 40, deletions: 5, commits: 2,
  tokens: { input: 49501, output: 1200 }, costUsd: 0.04, summary: 'All good.', warning: null, error: null, publish: null, ...overrides
});
const checks = (overrides = {}) => ({ state: 'passed', failed: [], total: 3, prState: 'open', superseded: false, message: null, ...overrides });
const publish = overrides => aRun({ publish: { ...PUBLISHED, status: 'failed', prNumber: null, prUrl: null, ...overrides } });
const verify = (p, run, state, item = task()) => p.set({ item, theRun: run, state }).run('verification(item, theRun, state)');
const tick = () => new Promise(setImmediate);

// ---- the files themselves

test('the page has no inline script, style or event handler, and loads its files in order', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=|<script(?![^>]*\ssrc=)/i);
  assert.deepEqual([...html.matchAll(/<script src="([^"]+)" defer>/g)].map(m => m[1]), ['/schedule.js', '/picker.js', '/page.js']);
  assert.match(html, /<meta name="scheduler-token" content="__SCHEDULER_TOKEN__">/);
  assert.doesNotMatch(html + read('page.css'), /https?:\/\/(?!www\.w3\.org)/);
});

test('every element that the script asks for exists once in the page', () => {
  const html = read('index.html');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of read('page.js').matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.includes(id), id);
  for (const [, id] of html.matchAll(/(?:for|aria-labelledby|aria-describedby|aria-controls)="([^"]+)"/g)) {
    for (const one of id.split(' ')) assert.ok(ids.includes(one), one);
  }
});

test('server text never becomes HTML', () => {
  assert.doesNotMatch(read('page.js') + read('picker.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

// ---- result of a run

test('the error and the next attempt are separate sentences', () => {
  const p = page();
  const status = x => text(p.set({ item: task(x) }).run('statusLine(item)'));
  const nextRetryAt = '2026-12-22T15:00:00';
  assert.match(status({ status: 'failed', lastError: 'Exit code 7', nextRetryAt }), /Exit code 7\. Next attempt: /);
  assert.match(status({ status: 'failed', lastError: 'It broke.', nextRetryAt }), /It broke\. Next attempt: /);
  assert.match(status({ status: 'interrupted', lastError: 'The run was interrupted', nextRetryAt }), /interrupted\. Next attempt: /);
});

test('an interrupted run says how it ended, only as far as it is known', () => {
  const p = page();
  const run = x => aRun({ ok: false, interrupted: true, finishedAt: null, ...x });
  const both = x => [
    text(p.set({ item: task({ status: 'interrupted', lastError: 'The run was interrupted', lastRun: run(x) }) }).run('statusLine(item)')),
    p.set({ theRun: run(x) }).run('runResult(theRun)').text
  ];
  for (const line of both({ exitCode: 1, lastSeen: '2026-12-22T05:07:00' })) assert.match(line, /it ended with code 1, last seen .*05:07\./i);
  for (const line of both({ lastSeen: '2026-12-22T05:07:00' })) assert.match(line, /stopped without warning, last seen .*05:07/i);
  assert.match(both({ exitCode: 1, lastSeen: '2026-12-22T05:07:00' })[1], /^Interrupted .*05:07: /, 'the end, not the start');
  for (const line of both({})) assert.doesNotMatch(line, /code|warning/);
});

test('a run without changes says so, and is not called unverified', () => {
  const p = page().set({ item: task({ status: 'succeeded', done: true, noChanges: true, lastBranch: '' }) });
  assert.match(text(p.run('statusLine(item)')), /nothing changed/);
  assert.equal(verify(p, aRun({ noChanges: true, branch: '', files: 0, commits: 0 })), null);
});

test('a finished run never looks verified by itself', () => {
  const p = page().set({ item: task({ status: 'succeeded', done: true, finishedAt: '2026-12-22T05:12:30Z', lastRun: aRun() }) });
  const line = p.run('statusLine(item)');
  assert.doesNotMatch(line.className, /\bok\b/);
  assert.match(text(line), /Finished .*3 files changed/);
});

test('an interrupted task can run again before its safety retry', () => {
  const p = page();
  p.context.item = task({ status: 'interrupted', nextRetryAt: '2099-01-01T00:00:00' });
  assert.equal(p.run('canRunAgain(item)'), true);
  p.context.item = task({ status: 'failed', nextRetryAt: '2099-01-01T00:00:00' });
  assert.equal(p.run('canRunAgain(item)'), false);
});

// ---- verification

test('every state of the checks has its text, and only passed uses the success style', () => {
  const p = page();
  const run = aRun({ publish: PUBLISHED });
  const cases = [
    [undefined, 'Reading the checks', 'busy', undefined],
    [checks(), 'Checks passed', 'ok', undefined],
    [checks({ state: 'failed', failed: ['test', 'lint'] }), 'Checks failed: test, lint', 'bad', undefined],
    [checks({ state: 'pending' }), 'Checks running', 'busy', undefined],
    [checks({ state: 'none' }), 'Not verified: this project has no GitHub checks', 'none', 'Propose a workflow'],
    [checks({ state: 'unknown' }), 'Could not read the checks', 'none', 'Try again'],
    [checks({ superseded: true }), 'Replaced by a newer run', 'none', undefined],
    [checks({ prState: 'merged' }), 'Checks passed. Pull request merged', 'ok', undefined],
    [checks({ state: 'failed', failed: ['test'], prState: 'closed' }), 'Checks failed: test. Pull request closed', 'bad', undefined]
  ];
  for (const [state, expected, tone, action] of cases) {
    const result = verify(p, run, state);
    assert.deepEqual([result.text, result.tone, result.action?.label], [expected, tone, action]);
  }
});

test('every state of the publishing has its text and action', () => {
  const p = page();
  const cases = [
    [aRun({ trigger: 'manual' }), 'Not verified: test runs are not sent to GitHub', 'Send to GitHub'],
    [publish({ status: 'unavailable', reason: 'gh-missing', message: 'GitHub CLI (gh) is not installed.' }), 'Not verified: GitHub CLI (gh) is not installed.', 'Try again'],
    [publish({ status: 'failed', reason: 'network', message: 'GitHub could not be reached.' }), 'Not verified: GitHub could not be reached.', 'Try again'],
    [publish({ status: 'blocked', reason: 'secrets', message: 'These files may contain secrets.', files: ['.env'] }), 'Waiting for you: These files may contain secrets.', 'Review and send'],
    [publish({ status: 'blocked', reason: 'incomplete', message: 'Some files could not be saved to the branch.' }), 'Waiting for you: Some files could not be saved to the branch.', undefined],
    [publish({ status: 'publishing' }), 'Sending to GitHub', undefined]
  ];
  for (const [run, expected, action] of cases) {
    const result = verify(p, run);
    assert.deepEqual([result.text, result.action?.label], [expected, action]);
    assert.notEqual(result.tone, 'ok');
  }
  const off = verify(p, aRun(), undefined, task({ github: false }));
  assert.deepEqual([off.text, off.action.label], ['Not verified: GitHub is off for this task', 'Send to GitHub']);
  assert.equal(verify(p, aRun({ branch: '' }), undefined, task({ github: false, isolation: 'none' })).action, undefined);
});

test('a run from an older version works without the new fields', () => {
  const p = page();
  const old = { startedAt: '2026-01-02T05:00:00', finishedAt: '2026-01-02T05:10:00', ok: true, branch: 'auto/old' };
  const item = task({ github: undefined, context: undefined, effort: undefined, session: undefined, status: 'succeeded', finishedAt: old.finishedAt, history: [old], lastRun: old });
  assert.equal(verify(p, old, undefined, item).text, 'Not verified: GitHub is off for this task');
  const body = text(p.set({ item, theRun: old }).run('runBody(item, theRun)'));
  assert.match(body, /Duration 10 min/);
  assert.doesNotMatch(body, /undefined|null|NaN|Tokens|Cost/);
  p.run('loadTask(item)');
  const form = p.run('taskFromForm()');
  assert.deepEqual([form.github, form.context, form.effort, form.session], [false, false, '', null]);
});

test('the details of a run say what is known', () => {
  const p = page().set({ item: task(), theRun: aRun({ publish: PUBLISHED }) });
  const body = text(p.run('runBody(item, theRun)'));
  for (const expected of ['12 min', '3 files changed, 40 lines added, 5 removed', '49,501 in, 1,200 out', 'about $0.04 at API prices', 'All good.', 'Pull request #12', 'auto/x']) {
    assert.ok(body.includes(expected), `${expected} in ${body}`);
  }
});

test('only GitHub addresses become links', () => {
  const p = page();
  assert.equal(verify(p, aRun({ publish: PUBLISHED }), checks()).url, PUBLISHED.prUrl);
  for (const prUrl of ['javascript:alert(1)', 'http://github.com/o/n/pull/1', 'https://github.com.evil.example/']) {
    assert.equal(verify(p, aRun({ publish: { ...PUBLISHED, prUrl } }), checks()).url, null);
  }
  const link = p.run(`pullRequestLink('https://github.com/o/n/pull/12', 12)`);
  assert.equal(link.attributes.rel, 'noopener noreferrer');
});

// ---- sending to GitHub

test('each block asks once, and says which commit the user saw', async () => {
  const blocked = (reason, files = []) => ({ ...PUBLISHED, status: 'blocked', reason, message: `m-${reason}`, files });
  const replies = [blocked('secrets', ['.env', 'a.pem']), blocked('workflows', ['.github/workflows/ci.yml']), PUBLISHED];
  const p = page({ respond: async (method, url) => url.endsWith('/publish') ? { ok: true, publish: replies.shift() } : [] });
  await p.set({ item: task(), theRun: aRun({ publish: blocked('unpushed-commits') }) }).run('sendToGitHub(item, theRun)');
  const posts = p.sent.filter(x => x.url.endsWith('/publish')).map(x => x.body);
  assert.deepEqual(posts.map(x => x.allow), [['unpushed-commits'], ['unpushed-commits', 'secrets'], ['unpushed-commits', 'secrets', 'workflows']]);
  assert.deepEqual(posts.map(x => [x.run, x.commit]), Array(3).fill([aRun().startedAt, 'c']));
  const words = p.asked.map(q => [q.text, ...(q.files || []), q.question].filter(Boolean).join(' '));
  assert.deepEqual(words, [
    'm-unpushed-commits They will become visible there. Send anyway?',
    'Check these files first: .env a.pem Send anyway?',
    'These workflow files will run on GitHub: .github/workflows/ci.yml Send anyway?'
  ]);
});

test('the name of the task is shown before it is sent', async () => {
  const publish = { ...PUBLISHED, status: 'blocked', reason: 'task-name', message: 'A commit message shows the name of the task: “X”.', files: [] };
  const p = page({ respond: async (method, url) => url.endsWith('/publish') ? { ok: true, publish: PUBLISHED } : [] });
  await p.set({ item: task(), theRun: aRun({ publish }) }).run('sendToGitHub(item, theRun)');
  assert.equal(p.asked[0].text, publish.message);
});

test('a confirmation never covers other content', async () => {
  const blocked = (reason, commit, files) => ({ ...PUBLISHED, status: 'blocked', reason, message: 'm', commit, files });
  // Meanwhile a new run added .env to the branch, so the server asks about the same reason again.
  const replies = [blocked('secrets', 'new', ['test.pem', '.env']), blocked('unpushed-commits', 'newer', []), PUBLISHED];
  const p = page({ respond: async (method, url) => url.endsWith('/publish') ? { ok: true, publish: replies.shift() } : [] });
  await p.set({ item: task(), theRun: aRun({ publish: blocked('secrets', 'old', ['test.pem']) }) }).run('sendToGitHub(item, theRun)');
  assert.deepEqual(p.asked.map(q => q.files), [['test.pem'], ['test.pem', '.env'], undefined]);
  const posts = p.sent.filter(x => x.method === 'POST').map(x => [x.body.commit, x.body.allow]);
  assert.deepEqual(posts, [['old', ['secrets']], ['new', ['secrets']], ['newer', ['unpushed-commits']]]);
});

test('nothing is sent when the confirmation is refused', async () => {
  const p = page({ answer: () => false, respond: async () => [] });
  const run = publish({ status: 'blocked', reason: 'secrets', message: 'm', files: ['.env'] });
  await p.set({ item: task(), theRun: run }).run('sendToGitHub(item, theRun)');
  assert.equal(p.asked.length, 1);
  assert.deepEqual(p.sent.filter(x => x.method === 'POST'), []);
});

test('a manual send starts without any permission', async () => {
  const p = page({ respond: async (method, url) => url.endsWith('/publish') ? { ok: true, publish: PUBLISHED } : [] });
  await p.set({ item: task(), theRun: aRun({ trigger: 'manual' }) }).run('sendToGitHub(item, theRun)');
  assert.deepEqual(p.sent.find(x => x.method === 'POST').body, { run: aRun().startedAt, allow: [] });
});

test('a workflow is shown before the pull request is opened', async () => {
  const p = page({ respond: async (method, url) => {
    if (method === 'POST') return { ok: true, prUrl: 'https://github.com/o/n/pull/3' };
    return { exists: false, proposal: { name: 'Tests', file: '.github/workflows/checks.yml', content: 'on: pull_request' }, reason: null };
  } });
  await p.set({ item: task() }).run('proposeWorkflow(item)');
  assert.match(text(p.$('workflowBody')), /\.github\/workflows\/checks\.yml.*on: pull_request/);
  assert.deepEqual(p.sent.filter(x => x.method === 'POST'), []);
  await p.$('workflowSend').fire('click');
  assert.deepEqual(p.sent.find(x => x.method === 'POST').body, { path: 'C:\\dev\\x', content: 'on: pull_request' });
  assert.match(text(p.$('workflowBody')), /Pull request opened\. Merge it, and later runs will be checked\./);
});

test('a workflow that changed meanwhile is shown again before it is sent', async () => {
  const proposal = content => ({ name: 'Tests', file: '.github/workflows/checks.yml', content });
  const p = page({ respond: async (method, url, body) => {
    if (method === 'GET') return { exists: false, proposal: proposal('old text'), reason: null };
    return body.content === 'new text' ? { ok: true, prUrl: 'https://github.com/o/n/pull/3' } : { fails: true, ok: false, error: 'It is another one now.', proposal: proposal('new text') };
  } });
  await p.set({ item: task() }).run('proposeWorkflow(item)');
  await p.$('workflowSend').fire('click');
  assert.match(text(p.$('workflowBody')), /new text.*It is another one now\./);
  assert.doesNotMatch(text(p.$('workflowBody')), /old text/);
  assert.equal(p.$('workflowSend').disabled, false);
  await p.$('workflowSend').fire('click');
  assert.match(text(p.$('workflowBody')), /Pull request opened/);
});

test('without a proposal the reason is shown and nothing can be sent', async () => {
  const p = page({ respond: async () => ({ exists: false, proposal: null, reason: 'The scheduler cannot tell how to test this project. Add a workflow by hand.' }) });
  await p.set({ item: task() }).run('proposeWorkflow(item)');
  assert.match(text(p.$('workflowBody')), /Add a workflow by hand/);
  assert.equal(p.$('workflowSend').hidden, true);
});

// ---- what needs the user

const attention = p => p.run('attention()').map(item => `${item.title} ${item.text}`);
const booked = (overrides = {}) => ({ name: 'Claude-Auto-one', taskId: 'one', retry: false, state: 'Ready', nextRun: '2099-01-01T05:00:00', lastRun: null, lastResult: null, ...overrides });

test('attention lists what the user must act on, and nothing else', () => {
  const p = page();
  const failed = { status: 'failed', lastError: 'Boom' };
  p.context.list = [
    task(), task({ id: 'retry', ...failed, nextRetryAt: '2099-01-01T00:00:00' }), task({ id: 'off', ...failed, enabled: false }),
    task({ id: 'failed', name: 'Failed', ...failed }),
    task({ id: 'blocked', name: 'Blocked', status: 'succeeded', lastRun: publish({ status: 'blocked', reason: 'secrets', message: 'These files may contain secrets.' }) }),
    task({ id: 'red', name: 'Red', status: 'succeeded', lastRun: aRun({ publish: PUBLISHED }) }),
    task({ id: 'none', name: 'None', status: 'succeeded', lastRun: aRun({ publish: PUBLISHED }) })
  ];
  p.context.entries = [...p.context.list.map(({ id }) => booked({ taskId: id })), booked({ taskId: 'retry', retry: true })];
  p.context.red = checks({ state: 'failed', failed: ['test'] });
  p.context.none = checks({ state: 'none' });
  p.run(`tasks = list; tasksState = 'ready'; schedule = { entries, readAt: '2026-12-22T00:00:00Z' };
    checks.set(checkKey(list[5], list[5].lastRun), red); checks.set(checkKey(list[6], list[6].lastRun), none)`);
  const found = attention(p);
  assert.equal(found.length, 3, found.join('\n'));
  assert.match(found[0], /Failed Boom/);
  assert.match(found[1], /Blocked Waiting for you: These files may contain secrets/);
  assert.match(found[2], /Red Checks failed: test/);
  assert.match(p.run('summary()').title, /^3 things need you$/);
  p.run('checks.get(checkKey(list[5], list[5].lastRun)).prState = "merged"');
  assert.equal(attention(p).length, 2);
});

test('a task that Windows does not have can be booked again', async () => {
  const p = page({ respond: async () => ({ fails: true, error: 'x' }) });
  p.context.list = [task({ lastDeployed: '2026-12-01T00:00:00Z' })];
  p.run(`tasks = list; tasksState = 'ready'; schedule = { entries: [], readAt: '2026-12-22T00:00:00Z' }`);
  assert.match(attention(p)[0], /Windows has no booking for this task\./);
  const [action] = p.run('attention()')[0].actions;
  assert.equal(action.label, 'Book again');
  await action.run();
  assert.deepEqual(p.sent.find(x => x.method === 'PUT'), { method: 'PUT', url: '/api/tasks/one', body: { enabled: true } });
  // Saved after Windows was read: the answer is simply too old to tell.
  p.run(`list[0].lastDeployed = '2026-12-23T00:00:00Z'`);
  assert.equal(attention(p).length, 0);
});

test('a schedule that cannot be read is not reported as missing tasks', async () => {
  const p = page({ respond: async () => ({ fails: true, error: 'No access' }) });
  p.context.list = [task()];
  p.run(`tasks = list; tasksState = 'ready'`);
  await p.run('loadSchedule()');
  const found = attention(p);
  assert.equal(found.length, 1);
  assert.match(found[0], /could not be read.*No access/i);
});

test('a disabled leftover task is not said to run', async () => {
  const entries = [booked({ taskId: null, name: 'A', state: 'Disabled' }), booked({ taskId: null, name: 'B', state: 'Ready' })];
  const p = page({ respond: async () => ({ entries, readAt: '2026-12-22T00:00:00Z' }) });
  p.run(`tasksState = 'ready'`);
  await p.run('loadSchedule()');
  const [disabled, ready] = attention(p);
  assert.doesNotMatch(disabled, /may still run/);
  assert.match(disabled, /will not run/);
  assert.match(ready, /may still run/);
});

test('a problem never reads as "nothing needs you"', () => {
  const p = page();
  p.run(`tasks = []; tasksState = 'failed'; tasksError = 'The scheduler is not running.'`);
  assert.doesNotMatch(p.run('summary()').title, /nothing/i);
  p.run(`tasksState = 'ready'; schedule = { entries: [], readAt: '2026-12-22T00:00:00Z' }`);
  assert.match(p.run('summary()').title, /No tasks yet/);
  p.context.list = [task({ enabled: false })];
  p.run('tasks = list');
  assert.equal(p.run('summary()').title, 'Nothing needs you');
  p.run('schedule = null');
  assert.equal(p.run('summary()').title, 'Nothing needs you so far');
});

test('the Windows result has a readable name', () => {
  const p = page();
  const words = [0, 267009, null, 1, 2147942402].map(code => p.run(`resultText(${code})`));
  assert.deepEqual(words, ['OK', 'Running', 'Not run yet', 'Error (0x1)', 'Error (0x80070002)']);
});

// ---- the list

test('names from the server appear as plain text', () => {
  const p = page();
  const name = '<img src=x onerror=alert(1)>';
  p.context.list = [task({ name, status: 'failed', lastError: name })];
  p.run(`tasks = list; tasksState = 'ready'; renderAll()`);
  const row = p.$('taskList').children[0];
  assert.ok(text(row).includes(name));
  assert.equal(findAll(row, 'task-name')[0].children.length, 0);
});

test('the list says when it is loading, empty or broken', async () => {
  const p = page({ respond: async () => ({ fails: true, error: 'Broken file' }) });
  p.run('renderAll()');
  assert.match(text(p.$('taskList')), /Loading/);
  await p.run('loadTasks()');
  assert.match(text(p.$('taskList')), /Broken file.*Try again/);
  p.run(`tasks = []; tasksState = 'ready'; renderAll()`);
  assert.match(text(p.$('taskList')), /New task/);
});

test('a calendar left open on today moves on at midnight, but not from a day the user picked', () => {
  const p = page().set({ clockTime: new Date(2026, 11, 31, 23, 59).getTime() });
  p.run('var RealDate = Date; Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [clockTime])); } static now() { return clockTime; } }');
  p.run('calendarDate = new Date(2026, 11, 1); selectedCalendarDay = null; renderCalendar()');
  p.set({ clockTime: new Date(2027, 0, 1, 0, 1).getTime() }).run('renderCalendar()');
  assert.equal(p.run('Schedule.dateKey(selectedCalendarDay)'), '2027-01-01');
  assert.equal(text(p.$('monthTitle')), 'January 2027');
  p.run('selectedCalendarDay = new Date(2027, 0, 20); renderCalendar()');
  p.set({ clockTime: new Date(2027, 0, 2, 0, 1).getTime() }).run('renderCalendar()');
  assert.equal(p.run('Schedule.dateKey(selectedCalendarDay)'), '2027-01-20');
});

test('after a save that failed the keyboard is back where it was', async () => {
  let p;
  // A browser takes the focus away from a button that is disabled.
  p = page({ respond: async () => { p.context.document.activeElement = p.context.document.body; return { fails: true, error: 'no' }; } });
  p.run("$('editorDialog').open = true");
  p.$('saveBtn').focus();
  await p.run('saveTask()');
  assert.equal(p.context.document.activeElement, p.$('saveBtn'));
});

test('switching a task keeps the keyboard on its switch, and a second press waits', async () => {
  const p = page({ respond: () => new Promise(() => {}) }).set({ item: task() });
  p.run("var control = el('button'); control.focus(); toggleTask(item, control); toggleTask(item, control)");
  await tick();
  assert.ok(!p.run('control.disabled'));
  assert.equal(p.sent.filter(({ method }) => method === 'PUT').length, 1);
});

test('after a task is deleted the keyboard goes to the button for a new one', async () => {
  const p = page({ respond: async (method, url) => (url === '/api/tasks' ? [] : { entries: [], readAt: '2026-12-22T00:00:00Z' }) }).set({ item: task() });
  p.context.document.activeElement = p.context.document.body; // its own button is gone
  await p.run('deleteTask(item)');
  assert.equal(p.context.document.activeElement, p.$('newTaskBtn'));
});

test('with forced colours the state of switches, tabs, days and folders still shows', () => {
  const css = read('page.css');
  const forced = css.slice(css.indexOf('/* ---- forced colours */'));
  assert.match(forced, /^[^{]*@media \(forced-colors: active\)/);
  for (const part of ['.switch[aria-checked="true"]', '.tab[aria-selected="true"]', '.day[aria-pressed="true"]', '.day-button[aria-pressed="true"]', '.picker-folder[aria-selected="true"]', '.dot-failed']) {
    assert.ok(forced.includes(part), part);
  }
});

test('an interrupted run is named in the calendar', () => {
  const p = page();
  p.context.list = [task({ enabled: false, history: [{ startedAt: '2026-12-01T05:00:00', ok: false, interrupted: true }] })];
  p.run('tasks = list; renderDayDetail(new Date(2026, 11, 1))');
  assert.match(text(p.$('dayDetail')), /Interrupted/);
});

test('test runs that end together all keep their result', async () => {
  const p = page({ respond: async () => [] });
  p.context.list = [task({ status: 'succeeded', startedAt: 'b' }), task({ id: 'two', name: 'Two', status: 'failed', lastError: 'boom', startedAt: 'b' })];
  await p.run(`tasks = list; for (const { id } of tasks) watching.set(id, { since: 0, startedAt: 'a' }); checkTestRuns()`);
  const output = text(p.$('notices'));
  for (const expected of ['Test run of “One” finished', 'Test run of “Two” failed: boom', 'Show log']) assert.ok(output.includes(expected), expected);
});

// ---- the editor

test('unsaved changes are only discarded after a confirmation', async () => {
  let answer = false;
  const p = page({ answer: () => answer });
  p.context.first = task();
  p.context.second = task({ id: 'two', name: 'Two' });
  await p.run('tasks = [first, second]; loadTask(first); openTask(second)');
  assert.equal(p.asked.length, 0);
  assert.equal(p.$('taskName').value, 'Two');
  p.$('prompt').value = 'edited';
  await p.run('openTask(first)');
  await p.run('clearByUser()');
  assert.equal(p.asked.length, 2);
  assert.equal(p.$('prompt').value, 'edited');
  answer = true;
  await p.run('openTask(first)');
  assert.equal(p.$('taskName').value, 'One');
  await p.run('clearByUser()');
  assert.equal(p.$('taskName').value, '');
  assert.equal(p.asked.length, 3);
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
  assert.deepEqual([...p.run('toolOptions()')].map(option => option.textContent), ['Claude Code', 'Codex CLI (not installed)', 'GitHub Copilot', 'Gemini CLI']);
  p.run(`setTool('codex')`);
  assert.match(text(p.$('toolStatus')), /Codex CLI is not installed\..*npm install -g @openai\/codex.*Check again/);
});

test('changing the tool resets model and effort, and effort hides without options', () => {
  const p = page();
  p.run(`setTool('claude', 'opus', 'high')`);
  assert.equal(p.run('taskFromForm().effort'), 'high');
  p.$('tool').value = 'gemini';
  p.$('tool').fire('change');
  assert.equal(p.$('effortField').hidden, true);
  assert.deepEqual([p.run('taskFromForm().effort'), p.run('taskFromForm().model')], ['', '']);
});

test('the permission mode can be chosen and is explained, and each tool starts with its own', () => {
  const p = page();
  p.run(`setTool('claude')`);
  assert.equal(p.run('taskFromForm().permissions'), 'bypass');
  assert.match(text(p.$('permissionsHint')), /Never asks/);
  p.$('permissions').value = 'auto';
  p.$('permissions').fire('change');
  assert.match(text(p.$('permissionsHint')), /Decides by itself/);
  assert.equal(p.run('taskFromForm().permissions'), 'auto');
  p.$('tool').value = 'codex';
  p.$('tool').fire('change');
  assert.equal(p.run('taskFromForm().permissions'), 'sandbox');
  p.context.item = task({ permissions: 'auto' });
  p.context.old = task({ permissions: undefined });
  p.run('loadTask(item)');
  assert.equal(p.run('taskFromForm().permissions'), 'auto');
  p.run('loadTask(old)');
  assert.equal(p.run('taskFromForm().permissions'), 'bypass');
});

test('a usage limit can be chosen only for a tool that reports the usage', () => {
  const p = page();
  p.run(`setTool('claude')`);
  assert.deepEqual([p.$('usageField').hidden, p.run('taskFromForm().usageLimit')], [false, 0]);
  p.context.item = task({ usageLimit: 90 });
  p.run('loadTask(item)');
  assert.equal(p.run('taskFromForm().usageLimit'), 90);
  p.context.item = task({ usageLimit: 85 }); // set through the API
  p.run('loadTask(item)');
  assert.equal(p.run('taskFromForm().usageLimit'), 85);
  p.$('tool').value = 'codex';
  p.$('tool').fire('change');
  assert.deepEqual([p.$('usageField').hidden, p.run('taskFromForm().usageLimit')], [true, 0]);
});

test('a task whose tool is missing keeps its values', () => {
  const p = page();
  p.context.item = task({ tool: 'codex', model: 'gpt-x', effort: 'max' });
  p.context.gone = task({ tool: 'unknown', model: 'm', effort: 'e' });
  p.run('loadTask(item)');
  let form = p.run('taskFromForm()');
  assert.deepEqual([form.tool, form.model, form.effort], ['codex', 'gpt-x', 'max']);
  p.run('loadTask(gone)');
  form = p.run('taskFromForm()');
  assert.deepEqual([form.tool, form.model, form.effort], ['unknown', 'm', 'e']);
});

test('new tasks use GitHub and history; without a branch GitHub is off', () => {
  const p = page();
  assert.deepEqual([p.run('taskFromForm().github'), p.run('taskFromForm().context')], [true, true]);
  p.run(`setIsolation('none')`);
  assert.equal(p.run('taskFromForm().github'), false);
  assert.equal(p.$('github').disabled, true);
  p.run(`setIsolation('worktree')`);
  assert.equal(p.run('taskFromForm().github'), true);
});

test('the session note says exactly what is sent to whom', async () => {
  const sessions = [{ tool: 'claude', id: 'c1', title: '<b>Fix</b>', updatedAt: '2026-12-20T10:00:00Z', branch: 'main', scheduler: false }, { tool: 'copilot', id: 'p1', title: 'Two', updatedAt: '2026-12-20T10:00:00Z', branch: null, scheduler: false }];
  const p = page({ respond: async (method, url) => url.startsWith('/api/sessions') ? { sessions, unsupported: [] } : { path: 'x', git: true, github: { available: false, message: 'm' } } });
  p.context.item = task({ session: { tool: 'claude', id: 'c1' } });
  p.run('loadTask(item)');
  await tick();
  const note = () => text(p.$('sessionNote'));
  assert.equal(note(), 'Continues from a copy. The original session does not change. Long sessions use more quota.');
  p.run(`setTool('codex')`);
  assert.equal(note(), 'An excerpt of this Claude Code session will be sent to Codex CLI.');
  p.run(`setTool('copilot'); formSession = { tool: 'copilot', id: 'p1' }; renderSessions()`);
  assert.equal(note(), 'An excerpt of this session will be included.');
  p.run(`formSession = { tool: 'claude', id: 'gone' }; renderSessions()`);
  assert.equal(note(), 'The chosen session no longer exists. The task runs without it.');
  assert.deepEqual({ ...p.run('taskFromForm().session') }, { tool: 'claude', id: 'gone' });
});

test('the editor says what GitHub will do', async () => {
  let github = { available: true, repo: 'o/n', public: true };
  const p = page({ respond: async (method, url) => url.startsWith('/api/sessions') ? { sessions: [], unsupported: [] } : { path: 'x', git: true, branch: 'main', github } });
  const show = async () => { p.context.item = task(); p.run('loadTask(item)'); await tick(); return text(p.$('githubStatus')); };
  assert.match(await show(), /o\/n.*Public repository: anyone can see the branch and the pull request\./);
  github = { available: true, repo: 'o/n', public: false };
  assert.match(await show(), /private/);
  github = { available: false, reason: 'gh-missing', message: 'GitHub CLI (gh) is not installed.' };
  assert.match(await show(), /GitHub CLI \(gh\) is not installed\./);
});

test('an answer about another project is ignored', async () => {
  const waiting = [];
  const p = page({ respond: (method, url) => url.startsWith('/api/project?') ? new Promise(resolve => waiting.push(resolve)) : new Promise(() => {}) });
  p.context.first = task({ projectDir: 'C:\\a' });
  p.context.second = task({ projectDir: 'C:\\b' });
  p.run('loadTask(first); loadTask(second)');
  await tick();
  waiting[1]({ git: true, branch: 'new', github: { available: true, repo: 'o/new' } });
  waiting[0]({ git: true, branch: 'old', github: { available: true, repo: 'o/old' } });
  await tick();
  assert.match(text(p.$('githubStatus')), /o\/new/);
});

test('a folder without git explains the isolation', async () => {
  const p = page({ respond: async (method, url) => url.startsWith('/api/sessions') ? { sessions: [], unsupported: [] } : { path: 'x', git: false, github: { available: false, message: 'm' } } });
  p.context.item = task();
  p.run('loadTask(item)');
  await tick();
  assert.match(text(p.$('projectStatus')), /no git/i);
  find(p.$('projectStatus'), 'button').fire('click');
  assert.equal(p.run('taskFromForm().isolation'), 'none');
});

test('without isolation the editor does not promise that a run starts from the last commit', async () => {
  const p = page({ respond: async (method, url) => url.startsWith('/api/sessions') ? { sessions: [], unsupported: [] } : { path: 'x', git: true, branch: 'main', github: { available: false, message: 'm' } } });
  p.context.item = task({ isolation: 'none' });
  p.run('loadTask(item)');
  await tick();
  assert.doesNotMatch(text(p.$('projectStatus')), /starts from its last commit/);
  assert.match(text(p.$('projectStatus')), /changes your files directly/);
  p.run("setIsolation('worktree')");
  assert.match(text(p.$('projectStatus')), /on main. Each run starts from its last commit/);
});

test('a task whose record was damaged is never shown as simply new', () => {
  const p = page();
  p.context.list = [task({ warning: 'The record was damaged.' })];
  p.context.entries = [booked({ taskId: 'one' })];
  p.run(`tasks = list; tasksState = 'ready'; schedule = { entries, readAt: '2026-12-22T00:00:00Z' }`);
  assert.match(text(p.run('statusLine(list[0])')), /damaged/);
  assert.equal(attention(p).length, 1);
  assert.match(attention(p)[0], /damaged/);
});

test('the offer to test the task just saved does not follow the user into the editor of another', () => {
  const p = page();
  p.run(`notify('Saved', { type: 'success', action: { label: 'Test run', run() {} } }); notify('Broken', { type: 'error' }); notify('Test failed', { stay: true, action: { label: 'Show log', run() {} } })`);
  p.run(`openDialog($('editorDialog'))`);
  assert.deepEqual(findAll(p.$('notices'), 'notice-text').map(node => node.textContent), ['Broken', 'Test failed']);
});

// ---- found by the adversarial review

test('an old server that lacks the new files leaves a readable message', () => {
  const html = read('index.html');
  assert.match(html, /<p id="outdated"[^>]*>The scheduler was updated\. Close the window called Claude Scheduler Server in the taskbar and open the shortcut again\.<\/p>/);
  assert.match(html, /<div id="app" hidden>/); // without the stylesheet and the script, only the message is left
  const p = page();
  assert.equal(p.$('outdated').hidden, true);
  assert.equal(p.$('app').hidden, false);
});

test('every request carries the token', async () => {
  const p = page({ respond: async (method, url) => ({ '/api/meta': { defaultPrompt: '', tools: TOOLS }, '/api/tasks': [] })[url] || { entries: [], readAt: '2026-12-22T00:00:00Z' } });
  await p.run('Promise.all([loadMeta(), loadTasks(), loadSchedule({ refresh: true })])');
  assert.deepEqual(p.sent.map(x => x.url).sort(), ['/api/awake', '/api/meta', '/api/schedule?refresh=1', '/api/tasks']);
  for (const headers of p.headers) assert.equal(headers['X-Scheduler-Token'], 'token');
});

test('a success is read again when the page is seen again and every ten minutes', async () => {
  const p = page({ respond: async (method, url) => url.includes('/checks') ? checks({ state: 'failed', failed: ['e2e'] }) : [] });
  p.context.list = [task({ status: 'succeeded', lastRun: aRun({ publish: PUBLISHED }) })];
  p.context.passed = checks();
  const reset = age => p.run(`tasks = list; checks.set(checkKey(list[0], list[0].lastRun), passed); lastRefresh = lastSchedule = lastPoll = Date.now(); lastFullChecks = Date.now() - ${age}`);
  const asked = () => p.sent.filter(x => x.url.includes('/checks')).length;
  reset(9 * 60000);
  await p.run('refresh()');
  assert.equal(asked(), 0);
  reset(10 * 60000);
  await p.run('refresh()');
  await tick();
  assert.equal(asked(), 1);
  assert.match(p.sent.find(x => x.url.includes('/checks')).url, /refresh=1/);
  assert.equal(p.run('verificationOf(list[0], list[0].lastRun).text'), 'Checks failed: e2e');
  reset(2 * 60000);
  await p.run('pageShown()');
  await tick();
  assert.equal(asked(), 2);
});

test('an older answer about the checks does not replace a newer one', async () => {
  const waiting = [];
  const p = page({ respond: () => new Promise(resolve => waiting.push(resolve)) });
  p.set({ item: task(), theRun: aRun({ publish: PUBLISHED }) }).run('loadChecks(item, theRun); loadChecks(item, theRun, { refresh: true })');
  await tick();
  waiting[1](checks({ state: 'failed', failed: ['new'] }));
  await tick();
  waiting[0](checks());
  await tick();
  assert.equal(p.run('verificationOf(item, theRun).text'), 'Checks failed: new');
});

test('the reason why a task cannot be booked again stays at the task', async () => {
  const p = page();
  p.context.list = [task({ lastDeployed: '2026-12-01T00:00:00Z' })];
  p.run(`tasks = list; tasksState = 'ready'; schedule = { entries: [], readAt: '2026-12-22T00:00:00Z' }`);
  p.run(`putTask = async () => { throw new Error('The date is in the past. Choose a new date or use Run Again.'); }`);
  await p.run('bookAgain(list[0])');
  assert.match(attention(p)[0], /Windows has no booking for this task\. The date is in the past\. Choose a new date or use Run Again\./);
  assert.match(text(p.$('taskList')), /Choose a new date or use Run Again/);
});

test('a one-time task whose date has passed without a run needs the user', () => {
  const p = page();
  p.context.list = [task({ days: [], runDate: '2020-01-01' })];
  p.run(`tasks = list; tasksState = 'ready'; schedule = { entries: [], readAt: '2026-12-22T00:00:00Z' }`);
  assert.match(attention(p).join(), /did not run/);
  assert.equal(p.run('attention()')[0].actions[0].label, 'Run Again');
});

test('when Windows disagrees with the application, the page says so', () => {
  const lastRun = '2026-12-22T05:00:00.000Z';
  const cases = [
    [booked({ state: 'Disabled' }), {}, /disabled in Windows/],
    [booked({ nextRun: null }), {}, /no next run/],
    [booked({ lastRun, lastResult: 1 }), {}, /started this task .* before it could record anything/],
    [booked({ lastRun, lastResult: 2147942402 }), { startedAt: '2026-12-21T05:00:03Z' }, /started this task .*0x80070002/],
    [booked({ lastRun, lastResult: 1 }), { startedAt: '2026-12-22T05:00:03Z', status: 'succeeded' }, null],
    [booked({ lastRun, lastResult: 0 }), {}, null],
    [booked({ lastRun, lastResult: 1 }), { lastDeployed: '2026-12-22T06:00:00Z' }, null],
    [booked(), { status: 'failed', lastError: 'x', finishedAt: '2026-12-21T05:00:00Z', nextRetryAt: '2099-01-01T00:00:00Z' }, /next attempt is not booked/],
    [booked({ state: 'Disabled' }), { done: true, status: 'succeeded' }, null]
  ];
  for (const [entry, extra, expected] of cases) {
    const p = page();
    p.context.list = [task(extra)];
    p.context.entry = entry;
    p.run(`tasks = list; tasksState = 'ready'; schedule = { entries: [entry], readAt: '2026-12-23T00:00:00Z' }`);
    const found = attention(p).join('\n');
    if (expected) assert.match(found, expected); else assert.equal(found, '', JSON.stringify(entry));
  }
});

test('every combination of result, publishing and checks tells the truth', () => {
  const p = page();
  const reasons = ['unpushed-commits', 'secrets', 'workflows', 'incomplete', 'no-remote', 'gh-missing', 'gh-signed-out', 'no-access', 'network', 'interrupted', 'something-new'];
  const publishes = [undefined, null, PUBLISHED, { ...PUBLISHED, status: 'publishing' }, { status: 'something-new' },
    ...['blocked', 'failed', 'unavailable'].flatMap(status => reasons.map(reason => ({ ...PUBLISHED, status, reason, message: reason === 'network' ? null : 'Because.' })))];
  const states = [undefined, {}, ...['pending', 'passed', 'failed', 'none', 'unknown', 'something-new'].flatMap(state => ['open', 'merged', 'closed'].flatMap(prState => [false, true].map(superseded => checks({ state, prState, superseded, total: 0 }))))];
  const results = [{ ok: true }, { ok: false, error: null }, { ok: false, interrupted: true }, { ok: true, noChanges: true, branch: '' }];
  const wrong = [];
  for (const result of results) for (const trigger of ['schedule', 'retry', 'manual', undefined]) for (const github of [true, false, undefined]) {
    for (const publish of publishes) for (const state of publish?.status === 'published' ? states : [undefined]) {
      const run = aRun({ ...result, trigger, publish, tokens: null, costUsd: null });
      const said = verify(p, run, state, task({ github }));
      const words = [said?.text, p.run('runResult(theRun).text')].join(' | ');
      const success = said?.tone === 'ok';
      const mayPass = publish?.status === 'published' && state?.state === 'passed' && !state.superseded && !run.noChanges;
      if (success !== mayPass || /undefined|null|NaN|Invalid|:\s*$|: \./.test(words.replace(/^undefined/, ''))) wrong.push([words, said?.tone]);
      if (publish?.reason === 'incomplete' && publish.status === 'blocked' && said?.action) wrong.push(['incomplete can be sent', words]);
      if (p.run('runResult(theRun).tone') === 'ok') wrong.push(['a result in green', words]);
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
});

test('odd numbers in a run are left out or rounded honestly', () => {
  const p = page();
  const body = extra => text(p.set({ item: task(), theRun: aRun(extra) }).run('runBody(item, theRun)'));
  assert.match(body({ costUsd: 0.0004 }), /less than \$0\.01 at API prices/);
  assert.doesNotMatch(body({ costUsd: 0 }), /Cost/);
  assert.doesNotMatch(body({ tokens: {}, finishedAt: '2026-12-22T04:00:00Z' }), /Tokens|Duration|-/);
  assert.match(text(p.set({ item: task({ status: 'failed', lastError: null, finishedAt: aRun().finishedAt }) }).run('statusLine(item)')), /Failed .*: no reason was recorded\./);
});

test('saving an old task without a change sends what was stored', () => {
  const p = page();
  const old = { effort: undefined, context: undefined, github: undefined, session: undefined, stayAwake: undefined };
  const cases = [
    task(old), task({ ...old, isolation: 'none' }), task({ tool: 'codex', effort: 'xhigh' }), task({ effort: 'retired' }), task({ model: 'not-listed' }),
    task({ isolation: 'none', github: false }), task({ session: { tool: 'claude', id: 'gone' } }), task({ days: [], runDate: '2020-01-01' }), task({ days: ['mon', 'fri'], repeat: true })
  ];
  for (const item of cases) {
    p.run('clearForm()'); // a new task has both on
    p.set({ item }).run('loadTask(item)');
    p.run(`setIsolation(item.isolation === 'none' ? 'worktree' : 'none'); setIsolation(item.isolation)`);
    assert.equal(p.run('isFormChanged()'), false);
    const form = JSON.parse(JSON.stringify(p.run('taskFromForm(item)')));
    for (const [key, value] of Object.entries(form)) assert.deepEqual(value, item[key] ?? { effort: '', usageLimit: 0, permissions: item.tool === 'codex' ? 'sandbox' : 'bypass', context: false, github: false, session: null, stayAwake: false }[key] ?? null, key);
  }
  p.set({ item: task(old) }).run(`loadTask({ ...item, isolation: 'none' }); setIsolation('worktree')`);
  assert.equal(p.run('taskFromForm().github'), false);
});

test('a session never follows the user to another project', () => {
  const p = page();
  const session = { tool: 'claude', id: 'c1' };
  const start = () => { p.set({ item: task({ session }) }).run('loadTask(item)'); };
  const sent = () => p.run('taskFromForm().session');
  start();
  p.$('projectDir').value = 'C:\\other';
  p.$('projectDir').fire('input');
  assert.equal(sent(), null);
  assert.match(text(p.$('githubStatus')), /Checking GitHub/);
  start();
  p.run('chooseProject("C:\\\\other")');
  assert.equal(sent(), null);
  start();
  p.run('clearForm()');
  assert.equal(sent(), null);
  start();
  p.set({ other: task({ id: 'two' }) }).run('loadTask(other)');
  assert.equal(sent(), null);
});

test('text that hides its real order is shown with its marks', () => {
  const p = page();
  const nasty = 'photo\u202Egnp.vne.';
  assert.equal(text(p.set({ nasty }).run(`el('span', { text: nasty })`)), 'photo[U+202E]gnp.vne.');
  p.run(`tasks = [{ ...${JSON.stringify(task())}, name: nasty }]; openDetails('one')`);
  assert.doesNotMatch(p.$('detailsTitle').textContent, /\u202E/);
});

test('when the server is gone, the page says that the list is old', async () => {
  let gone = false;
  const p = page({ respond: async () => { if (gone) throw new TypeError('Failed to fetch'); return [task({ status: 'running', startedAt: '2026-12-22T05:00:00Z' })]; } });
  await p.run('loadTasks()');
  gone = true;
  await p.run('loadTasks()');
  assert.match(p.run('summary()').title, /no answer/i);
  assert.match(p.run('summary()').text, /not running.*list below is from/i);
  assert.match(text(p.$('attention')), /Try again/);
  assert.equal(p.run('tasks.length'), 1);
});

test('after a restart the page offers to reload without losing the form', async () => {
  const store = new Map();
  const p = page({ respond: async () => ({ fails: true, error: 'This page is out of date. Reload it.' }) });
  let reloaded = 0;
  Object.assign(p.context, { sessionStorage: { setItem: (k, v) => store.set(k, v), getItem: k => store.get(k) ?? null, removeItem: k => store.delete(k) } });
  p.context.location.reload = () => { reloaded++; };
  p.$('taskName').value = 'Long work';
  p.$('prompt').value = 'A long prompt';
  await p.run('saveTask()');
  assert.match(text(p.$('saveStatus')), /out of date.*Reload and keep/);
  find(p.$('saveStatus'), 'button').fire('click');
  assert.equal(reloaded, 1);
  p.run('clearForm(); restoreDraft()');
  assert.deepEqual([p.$('taskName').value, p.$('prompt').value], ['Long work', 'A long prompt']);
  assert.equal(p.run('isFormChanged()'), true);
  assert.equal(store.size, 0);
});

test('a broken connection is not reported as saved', async () => {
  const p = page();
  const reader = { chunks: ['data: {"msg":"Checking the task...","type":"info"}\n\n'], async read() { const chunk = this.chunks.shift(); if (!chunk) throw new TypeError('network error'); return { done: false, value: Buffer.from(chunk) }; } };
  p.set({ TextDecoder, response: { ok: true, body: { getReader: () => reader } } }).run('request = async () => response');
  p.$('taskName').value = 'x';
  await p.run('saveTask()');
  assert.match(text(p.$('saveStatus')), /connection broke.*look at the list/i);
  assert.equal(p.$('taskName').value, 'x');
});

test('a double click does one thing', async () => {
  const waiting = [];
  const p = page({ respond: () => new Promise(resolve => waiting.push(resolve)) });
  p.context.list = [task()];
  p.run('tasks = list');
  for (const action of ['startTestRun("one")', 'resetTask(list[0])', 'bookAgain(list[0])', 'saveTask()', 'deleteTask(list[0])', 'removeOrphan("a")', 'sendToGitHub(list[0], theRun)']) {
    p.context.theRun = aRun({ trigger: 'manual' });
    const before = p.sent.length;
    p.run(`${action}; ${action}`);
    await tick();
    assert.equal(p.sent.length - before, 1, action);
  }
});

test('after saving, the editor is free while Windows is still being read', async () => {
  const p = page({ respond: (method, url) => (url === '/api/schedule' ? new Promise(() => {}) : Promise.resolve([])) });
  p.context.saved = task();
  p.run('putTask = async () => saved');
  p.$('taskName').value = 'One';
  p.run('saveTask()');
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(p.$('editorForm').inert, false);
  assert.equal(p.run('working.has("save")'), false);
  assert.ok(p.sent.some(({ url }) => url === '/api/schedule'));
});

test('a question waits for the one that is open, and both get their own answer', async () => {
  const p = page();
  const dialog = p.$('askDialog');
  dialog.close = () => { dialog.open = false; setImmediate(() => dialog.fire('close')); }; // as in a browser
  p.run('var answers = []; realAsk({ title: "First", yes: "Yes" }).then(a => answers.push(["First", a])); realAsk({ title: "Second", yes: "Yes" }).then(a => answers.push(["Second", a]))');
  await tick();
  assert.equal(p.$('askTitle').textContent, 'First');
  p.$('askNo').fire('click');
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(p.$('askTitle').textContent, 'Second');
  assert.equal(dialog.open, true);
  p.$('askNo').fire('click');
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(answers)')), [['First', false], ['Second', false]]);
});

test('a row does not keep saying "today" on the next day', () => {
  const p = page();
  p.context.list = [task({ enabled: false, status: 'succeeded', finishedAt: new Date().toISOString(), lastRun: aRun() })];
  p.run('tasks = list; tasksState = "ready"; renderTasks()');
  assert.match(text(p.$('taskList')), /Finished today/);
  p.run('dayText = () => "yesterday"; Schedule = { ...Schedule, dateKey: () => "another day" }; renderTasks()');
  assert.match(text(p.$('taskList')), /Finished yesterday/);
});

test('a task whose record cannot be read shows why, and does not offer to run again', () => {
  const p = page();
  p.context.list = [task({ status: 'interrupted', lastErrorKind: 'unreadable', lastError: 'The state of this task could not be read' }), task({ id: 'two', status: 'interrupted', lastError: 'The run was interrupted' })];
  p.run('tasks = list; tasksState = "ready"');
  const [unreadable, cut] = JSON.parse(p.run('JSON.stringify(attention().map(({ text, actions }) => [text, actions.map(a => a.label)]))'));
  assert.deepEqual(unreadable, ['The state of this task could not be read.', []]);
  assert.deepEqual(cut, ['The run was interrupted.', ['Run Again']]);
  assert.deepEqual([p.run('canRunAgain(list[0])'), p.run('canRunAgain(list[1])')], [false, true]);
});

test('switching a task on says when there was nothing to schedule', async () => {
  const p = page({ respond: async (method, url) => (url.startsWith('/api/schedule') ? { entries: [], readAt: new Date().toISOString() } : []) });
  p.context.list = [task({ enabled: false }), task({ id: 'two' })];
  p.run('putTask = async (method, url, body, onStep) => { onStep?.("Updating Task Scheduler..."); onStep?.("Nothing to schedule: its date has passed."); return {}; }');
  await p.run('toggleTask(list[0])');
  assert.match(text(p.$('notices')), /“One” is on\. Nothing to schedule: its date has passed\./);
  p.$('notices').replaceChildren();
  await p.run('toggleTask(list[1])'); // switched off, so nothing to schedule is what the user asked for
  assert.equal(text(p.$('notices')), '');
});

test('a second error about the workflow replaces the first, and the proposal stays', async () => {
  const p = page({ respond: async () => ({ fails: true, error: 'The workflow is already being proposed' }) });
  p.run('$("workflowBody").replaceChildren(el("p", { text: "The proposal" }))');
  await p.run('sendWorkflow()');
  await p.run('sendWorkflow()');
  assert.equal(findAll(p.$('workflowBody'), 'problem').length, 1);
  assert.match(text(p.$('workflowBody')), /The proposal.*already being proposed/);
});

test('checks whose pull request could not be read still give an answer', () => {
  const p = page();
  const run = aRun({ publish: PUBLISHED });
  assert.equal(verify(p, run, checks({ prState: null })).text, 'Checks passed');
  assert.equal(verify(p, run, checks({ state: 'unknown', prState: null })).tone, 'none');
});

test('a tool that could not be checked is not said to be missing', () => {
  const p = page();
  p.run(`meta.tools[1].problem = 'Reading the settings failed'`);
  assert.equal(p.run('toolOptions()')[1].textContent, 'Codex CLI (not available)');
});

test('a leftover task may belong to another copy of the app', () => {
  const p = page();
  p.run(`schedule = { entries: [{ name: 'Claude Scheduler - x', state: 'Ready' }] }`);
  assert.match(p.run('windowsAttention()')[0].text, /another copy of this app/);
});

test('a second click that lands on another button is ignored', () => {
  const p = page();
  const click = (key, at, detail = 1, x = 10) => {
    let stopped = false;
    p.set({ clickEvent: { timeStamp: at, detail, clientX: x, clientY: 10, target: { closest: () => ({ dataset: { key } }) }, preventDefault() {}, stopImmediatePropagation() { stopped = true; } } });
    p.run('ignoreStrayClick(clickEvent)');
    return stopped;
  };
  assert.equal(click('6 verify', 1000), false);
  assert.equal(click('1 verify', 1150), true);
  assert.equal(click('1 verify', 1300), true, 'a third click in a row');
  assert.equal(click('1 verify', 1550), false, 'ignored clicks do not extend the wait');
  assert.equal(click('1 verify', 2500), false);
  assert.equal(click('6 verify', 2600, 1, 300), false, 'another place is another click');
  assert.equal(click('6 verify', 2700, 1, 300), false, 'the same button');
  assert.equal(click('7 verify', 2750, 0), false, 'the keyboard');
});

test('the second click of a double click does not close the dialog that the first one opened', () => {
  const p = page();
  const dialog = { dataset: {} };
  let stopped = false;
  const click = (at, target) => p.set({ clickEvent: { timeStamp: at, detail: 1, clientX: 10, clientY: 10, target, preventDefault() {}, stopImmediatePropagation() { stopped = true; } } }).run('ignoreStrayClick(clickEvent)');
  click(1000, { closest: () => ({ dataset: { key: 'one open' } }) });
  click(1100, { closest: selector => (selector.includes('dialog') ? dialog : null) });
  assert.equal(stopped, true);
});

test('an open log keeps its place, and is not drawn again when nothing in it changed', () => {
  const p = page();
  p.run(`tasks = [${JSON.stringify(task({ history: [aRun()], lastRun: aRun() }))}]; detail = { id: 'one', runs: tasks[0].history, error: '', logs: new Map([[tasks[0].history[0].startedAt, { state: 'ready', name: 'a.log', text: 'line' }]]), open: new Set([tasks[0].history[0].startedAt]), stamp: '' }; renderDetails()`);
  const [log] = findAll(p.$('detailsBody'), 'log');
  const [shown] = p.$('detailsBody').children;
  p.run('renderDetails()');
  assert.equal(p.$('detailsBody').children[0], shown);
  log.children[1].scrollTop = 70;
  const { replaceChildren } = p.$('detailsBody');
  p.$('detailsBody').replaceChildren = (...nodes) => { log.children[1].scrollTop = 0; replaceChildren(...nodes); };
  p.run(`tasks = [{ ...tasks[0], name: 'Two' }]; renderDetails()`);
  assert.equal(log.children[1].scrollTop, 70);
});

test('a save that fails after the editor closed is still reported', async () => {
  const p = page({ respond: async () => { throw new Error('Windows refused'); } });
  p.run(`$('editorDialog').open = false`);
  await p.run('saveTask()');
  assert.match(text(p.$('notices')), /was not saved: The scheduler is not running/);
});

test('an unknown tool is listed once', () => {
  const p = page();
  p.run(`meta.tools = []; $('tool').replaceChildren(); setTool('claude'); setTool('claude')`);
  assert.equal(p.$('tool').children.length, 1);
});

test('saving says which version of the task the form shows', async () => {
  const p = page({ respond: async method => (method === 'GET' ? new Promise(() => {}) : { fails: true, error: 'x' }) });
  p.run(`tasks = [${JSON.stringify(task({ revision: 3 }))}]; loadTask(tasks[0]); tasks = [{ ...tasks[0], revision: 4 }]`);
  await p.run('saveTask()');
  p.run('clearForm()');
  await p.run('saveTask()');
  const saves = p.sent.filter(x => ['PUT', 'POST'].includes(x.method));
  assert.deepEqual(saves.map(x => [x.method, x.body.revision]), [['PUT', 3], ['POST', undefined]]);
});

test('sending again is not offered when it can never work', () => {
  assert.equal(verify(page(), publish({ reason: 'protected-branch', message: 'm' })).action, undefined);
});

test('a new task keeps the computer awake; a saved one without the choice does not', () => {
  const p = page();
  p.run('clearForm()');
  assert.equal(p.run("$('stayAwake').checked"), true);
  p.set({ item: task() }).run('loadTask(item)');
  assert.equal(p.run("$('stayAwake').checked"), false);
  assert.equal(p.run('taskFromForm(item).stayAwake'), false);
  assert.match(require('fs').readFileSync(require('path').join(__dirname, '../index.html'), 'utf8'), /plugged in.*lid open.*already asleep/);
});

test('a run that did not run is not called a failure', () => {
  const p = page();
  const run = aRun({ ok: false, notRun: true, error: null, warning: 'Did not run: the weekly limit was already at 92%.' });
  assert.match(p.set({ theRun: run }).run('runResult(theRun)').text, /^Did not run /);
  p.context.list = [task({ history: [run], lastRun: run })];
  p.run('tasks = list');
  assert.doesNotMatch(p.run('summaryText()'), /failed/);
  const item = task({ status: 'pending', warning: run.warning, nextRetryAt: '2099-01-01T05:00:00' });
  assert.match(text(p.set({ item }).run('statusLine(item)')), /already at 92%\. Starts /);
});

test('the page warns on battery and on a silent helper', async () => {
  let state = 'battery';
  const p = page({ respond: (method, url) => url === '/api/awake' ? { state } : [] });
  const line = async next => {
    state = next;
    await p.run('loadAwake()');
    return p.$('awakeState').hidden ? '' : p.$('awakeState').textContent;
  };
  assert.match(await line('battery'), /battery.*not being kept awake/i);
  assert.match(await line('off'), /battery/, 'a helper that is just starting is not called missing');
  await p.run('loadAwake(true)');
  assert.match(p.$('awakeState').textContent, /not running/);
  assert.match(await line('holding'), /^Keeping the computer awake\.$/);
  assert.match(await line('waiting'), /12 hours before/);
  assert.equal(await line('none'), '');
});

test('an interrupted run that cannot continue says why', () => {
  const p = page();
  p.context.item = task({ status: 'interrupted', lastError: 'The run was interrupted', warning: 'The run cannot continue yet.' });
  assert.match(text(p.run('statusLine(item)')), /interrupted\. The run cannot continue yet\./);
});
