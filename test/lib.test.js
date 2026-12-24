'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const lib = require('../lib');

const NOW = new Date(2026, 11, 22, 12, 0);
function validTask(overrides = {}) {
  return {
    id: 'abc-123', name: 'Daily automation', projectDir: os.tmpdir(), triggerTime: '05:00',
    tool: 'claude', model: 'claude-sonnet-4-6', days: ['daily'], runDate: null, repeat: false,
    isolation: 'worktree', branch: '', prompt: 'do something', enabled: true,
    taskSchedulerName: 'Claude-Auto-abc-123', ...overrides
  };
}
const check = overrides => lib.validateTaskInput(validTask(overrides), NOW);

test('validateTaskInput: accepts valid daily, weekly and one-time tasks', () => {
  assert.equal(check(), null);
  assert.equal(check({ days: ['mon', 'fri'] }), null);
  assert.equal(check({ days: [], runDate: '2026-12-23' }), null);
});

for (const [label, overrides, expected] of [
  ['missing name', { name: '   ' }, /Enter a task name/],
  ['missing projectDir', { projectDir: '' }, /Choose a project folder/],
  ['non-existent dir', { projectDir: 'C:\\nonexistent\\xyz' }, /not found/],
  ['a file instead of a folder', { projectDir: __filename }, /must be a folder/],
  ['relative project path', { projectDir: 'test' }, /full path/],
  ['drive-relative project path', { projectDir: 'C:test' }, /full path/],
  ['time without leading zero', { triggerTime: '5:00' }, /HH:MM/],
  ['impossible time', { triggerTime: '29:99' }, /HH:MM/],
  ['unknown day', { days: ['noday'] }, /Invalid day: noday/],
  ['duplicate day', { days: ['mon', 'mon'] }, /Duplicate day/],
  ['daily mixed with weekdays', { days: ['daily', 'mon'] }, /either daily/],
  ['empty prompt', { prompt: ' ' }, /Enter what the task should do/],
  ['unknown tool', { tool: 'other' }, /Invalid TOOL/],
  ['claude without a model', { model: '' }, /Invalid MODEL/],
  ['unsafe claude model', { model: 'x & calc' }, /Invalid MODEL/],
  ['unsafe model for another tool', { tool: 'codex', model: 'x & calc' }, /Invalid MODEL/],
  ['one-time task without date', { days: [], runDate: null }, /Choose a valid date/],
  ['impossible date', { days: [], runDate: '2026-02-31' }, /Choose a valid date/],
  ['one-time task in the past', { days: [], runDate: '2026-12-22', triggerTime: '11:59' }, /in the past/],
  ['protected branch', { branch: 'main' }, /protected/],
  ['protected branch in another case', { branch: 'Master' }, /protected/],
  ['unsafe branch', { branch: 'a b&c' }, /Invalid BRANCH/],
  ['branch that looks like an option', { branch: '-D' }, /Invalid BRANCH/],
  ['unknown isolation', { isolation: 'maybe' }, /Invalid ISOLATION/]
]) test(`validateTaskInput: rejects ${label}`, () => assert.match(String(check(overrides)), expected));

test('validateTaskInput: other tools accept their own or an empty model', () => {
  assert.equal(check({ tool: 'codex', model: '' }), null);
  assert.equal(check({ tool: 'gemini', model: 'gemini-2.5-flash' }), null);
});

test('validateTaskInput: claude accepts models that are not in the list', () => {
  assert.equal(check({ model: 'claude-opus-5-6' }), null);
});

test('the claude list uses names that always mean the newest model', () => {
  assert.deepEqual(lib.TOOLS.claude.models.map(([id]) => id), ['opus', 'sonnet', 'haiku']);
  assert.equal(lib.TOOLS.claude.defaultModel, 'sonnet');
});

test('renderRunClaudeVbs: returns the runner exit code and forwards the retry flag', () => {
  const vbs = lib.renderRunClaudeVbs({ nodePath: 'C:\\node\\node.exe', runnerPath: 'C:\\João\\runner.js', taskId: 'abc', dataDir: 'C:\\João' });
  assert.match(vbs, /WScript\.Quit rc/);
  assert.match(vbs, /" --" & WScript\.Arguments\(0\)/);
  assert.ok(vbs.includes('C:\\João\\runner.js'));
});

test('encodeVbs: writes UTF-16LE with BOM so accents survive', () => {
  const buf = lib.encodeVbs('João');
  assert.deepEqual([...buf.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(buf.subarray(2).toString('utf16le'), 'João');
});

test('renderPowerShellTaskScript: recurring triggers have no UTC offset', () => {
  const daily = lib.renderPowerShellTaskScript(validTask(), 'C:\\x.vbs');
  assert.ok(daily.includes('New-ScheduledTaskTrigger -Daily -At "05:00"'));
  assert.match(daily, /StartBoundary = .*ToString\('s'\)/);
  const weekly = lib.renderPowerShellTaskScript(validTask({ days: ['mon', 'fri'] }), 'C:\\x.vbs');
  assert.ok(weekly.includes('-Weekly -DaysOfWeek Monday,Friday'));
  assert.match(weekly, /StartBoundary = .*ToString\('s'\)/);
});

test('renderPowerShellTaskScript: one-time trigger uses the chosen date', () => {
  const ps = lib.renderPowerShellTaskScript(validTask({ days: [], runDate: '2027-01-03' }), 'C:\\x.vbs');
  assert.ok(ps.includes("-Once -At '2027-01-03T05:00:00'"));
});

test('renderPowerShellTaskScript: escapes quotes and stops on the first error', () => {
  const ps = lib.renderPowerShellTaskScript(validTask(), "C:\\it's\\x.vbs");
  assert.ok(ps.includes("'C:\\it''s\\x.vbs'"));
  assert.ok(ps.includes("$ErrorActionPreference = 'Stop'"));
});

test('renderWatchScript: looks every ten minutes for a week, without waking the computer', () => {
  const ps = lib.renderWatchScript(validTask({ taskSchedulerName: 'Claude-Auto-1' }), 'C:\\x.vbs', new Date(2026, 11, 22, 13, 5));
  assert.match(ps, /-TaskName 'Claude-Auto-1-retry-watch'/);
  assert.match(ps, /'"' \+ ' watch'|" watch'/);
  assert.match(ps, /-RepetitionInterval \(New-TimeSpan -Minutes 10\) -RepetitionDuration \(New-TimeSpan -Days 7\)/);
  assert.match(ps, /StartBoundary = '2026-12-22T13:05:00'/);
  assert.match(ps, /EndBoundary = '2026-12-29T13:05:00'/);
  assert.match(ps, /-MultipleInstances IgnoreNew/);
  assert.doesNotMatch(ps, /-WakeToRun/);
});

test('renderRetryScript: registers a separate one-time task that expires', () => {
  const ps = lib.renderRetryScript(validTask(), 'C:\\x.vbs', 2, new Date(2026, 11, 22, 13, 5));
  assert.ok(ps.includes("'Claude-Auto-abc-123-retry2'"));
  assert.ok(ps.includes("-Once -At '2026-12-22T13:05:00'"));
  assert.ok(ps.includes('-DeleteExpiredTaskAfter'));
});

test('classifyResult: success and failure kinds', () => {
  const kind = (code, output = '', extra = {}) => lib.classifyResult({ code, output, ...extra });
  assert.deepEqual(kind(0, 'All done'), { ok: true, kind: null, retry: false });
  assert.deepEqual(kind(1, 'Failed to authenticate. API Error: 401 OAuth access token has expired.'), { ok: false, kind: 'auth', retry: false });
  assert.deepEqual(kind(1, 'API Error: Unable to connect to API (ConnectionRefused)'), { ok: false, kind: 'network', retry: true });
  assert.deepEqual(kind(1, "You've hit your session limit · resets 3pm"), { ok: false, kind: 'quota', retry: true });
  assert.deepEqual(kind(null, '', { timedOut: true }), { ok: false, kind: 'timeout', retry: true });
  assert.deepEqual(kind(3, 'boom'), { ok: false, kind: 'error', retry: true });
});

test('classifyResult: a short limit or login message is a failure even with exit code 0', () => {
  assert.equal(lib.classifyResult({ code: 0, output: "You've hit your weekly limit" }).kind, 'quota');
  assert.equal(lib.classifyResult({ code: 0, output: 'Failed to authenticate. API Error: 401' }).kind, 'auth');
});

test('classifyResult: a long report that mentions limits is still a success', () => {
  const report = 'Implemented the banner shown when users have hit your plan limit. '.repeat(10);
  assert.equal(lib.classifyResult({ code: 0, output: report }).ok, true);
});

test('retryDelayMinutes: backs off and then gives up', () => {
  assert.deepEqual([1, 2, 3, 4].map(lib.retryDelayMinutes), [15, 60, 300, null]);
});

const SID = '0ebe83b5-612e-443f-aac2-9e951c7e9e82';
const NOTE = 'You are running unattended in an isolated git worktree on branch auto/x. Stay on this branch. Do not push or merge.';
const DENIED = ['Bash(git push)', 'Bash(git push *)', 'PowerShell(git push)', 'PowerShell(git push *)', 'Bash(gh pr merge *)', 'PowerShell(gh pr merge *)'];
const CLAUDE = ['--dangerously-skip-permissions', '--disallowedTools', ...DENIED, '--output-format', 'stream-json', '--verbose', '--max-turns', '60', '--append-system-prompt', NOTE];
const CODEX = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write'];
const COPILOT = ['--allow-all', '--no-ask-user', '--no-auto-update', '--no-color', '--deny-tool=shell(git push)', '--deny-tool=shell(gh pr merge)'];
const AGY = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'];
for (const [label, task, sessionId, expected] of [
  ['claude', { model: 'opus' }, null, ['-p', '--model', 'opus', ...CLAUDE]],
  ['claude with effort', { model: 'opus', effort: 'max' }, null, ['-p', '--model', 'opus', '--effort', 'max', ...CLAUDE]],
  ['claude fork', { model: 'opus' }, SID, ['-p', '--model', 'opus', ...CLAUDE, '--resume', SID, '--fork-session']],
  ...[['auto', 'auto'], ['acceptEdits', 'acceptEdits'], ['plan', 'plan']].map(([permissions, mode]) => (
    [`claude in ${mode} mode`, { model: 'opus', permissions }, null, ['-p', '--model', 'opus', '--permission-mode', mode, ...CLAUDE.slice(1)]])),
  ['claude in bypass mode', { model: 'opus', permissions: 'bypass' }, null, ['-p', '--model', 'opus', ...CLAUDE]],
  ['codex read only', { tool: 'codex', model: '', permissions: 'read-only' }, null, [...CODEX.slice(0, 4), 'read-only', '-']],
  ['codex in auto mode', { tool: 'codex', model: '', permissions: 'auto' }, null, [...CODEX.slice(0, 3), '--approve-for-me', '-']],
  ['codex in bypass mode', { tool: 'codex', model: '', permissions: 'bypass' }, null, [...CODEX.slice(0, 3), '--dangerously-bypass-approvals-and-sandbox', '-']],
  ['codex', { tool: 'codex', model: '' }, null, [...CODEX, '-']],
  ['codex with effort', { tool: 'codex', model: 'gpt-6', effort: 'high' }, null, [...CODEX, '--model', 'gpt-6', '-c', 'model_reasoning_effort=high', '-']],
  ['codex fork', { tool: 'codex', model: 'gpt-6' }, SID, [...CODEX, '--model', 'gpt-6', 'fork', SID, '-']],
  ['copilot', { tool: 'copilot', model: '' }, null, COPILOT],
  ['copilot with effort', { tool: 'copilot', model: 'gpt-6', effort: 'low' }, null, [...COPILOT, '--model=gpt-6', '--effort=low']],
  ['antigravity', { tool: 'antigravity', model: '' }, null, AGY],
  ['antigravity with effort', { tool: 'antigravity', model: 'gemini-3', effort: 'low' }, null, [...AGY, '--model', 'gemini-3', '--effort', 'low']],
  ['gemini', { tool: 'gemini', model: 'flash' }, null, ['--approval-mode=yolo', '--skip-trust', '--model', 'flash', '-p', NOTE]]
]) test(`buildToolArgs: ${label}`, () => {
  const args = lib.buildToolArgs(validTask({ prompt: 'SECRET PROMPT', ...task }), 'auto/x', { sessionId });
  assert.deepEqual(args, expected);
  // npm installs .cmd files, and cmd.exe has no safe escape for these.
  assert.ok(!args.some(arg => /["%\r\n]/.test(arg)));
});

test('buildInput: without history, claude and gemini get exactly the prompt', () => {
  for (const tool of ['claude', 'gemini']) assert.equal(lib.buildInput(validTask({ tool, prompt: '/olá\n' }), 'auto/x'), '/olá\n');
});

test('buildInput: codex and copilot get the run instructions before the prompt', () => {
  const codex = lib.buildInput(validTask({ tool: 'codex', prompt: 'olá' }), 'auto/x');
  assert.equal(codex, `${NOTE} Do not commit: your changes are committed for you when you finish.\n\nolá`);
  assert.doesNotMatch(lib.buildInput(validTask({ tool: 'codex', isolation: 'none' }), ''), /Do not commit/);
  assert.equal(lib.buildInput(validTask({ tool: 'copilot', prompt: 'olá' }), 'auto/x'), `${NOTE}\n\nolá`);
});

test('buildInput: antigravity gets one JSON line', () => {
  const input = lib.buildInput(validTask({ tool: 'antigravity', prompt: 'olá\n"x"' }), 'auto/x');
  assert.equal(input.indexOf('\n'), input.length - 1);
  assert.deepEqual(JSON.parse(input), { event: 'user', message: { content: `${NOTE}\n\nolá\n"x"` } });
});

test('buildInput: the history comes before the task', () => {
  assert.equal(lib.buildInput(validTask({ prompt: 'olá' }), 'auto/x', 'HISTORY'), 'HISTORY\n\nTask:\nolá');
  assert.equal(lib.buildInput(validTask({ tool: 'copilot', prompt: 'olá' }), 'auto/x', 'HISTORY'), `${NOTE}\n\nHISTORY\n\nTask:\nolá`);
});

test('agentEnv: disables push addresses for every tool except codex', () => {
  const env = lib.agentEnv(validTask(), { A: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x.y', GIT_CONFIG_VALUE_0: 'z' });
  assert.equal(env.A, '1');
  assert.equal(env.GIT_CONFIG_KEY_0, 'x.y');
  assert.equal(env.GIT_CONFIG_COUNT, '7');
  assert.equal(env.GIT_CONFIG_KEY_1, 'url.file:///push-disabled-by-claude-scheduler/.pushInsteadOf');
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(i => env[`GIT_CONFIG_VALUE_${i}`]),
    ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/', 'https://', 'ssh://', 'git@']);
  const plain = { A: '1' };
  assert.deepEqual(lib.agentEnv(validTask({ tool: 'codex' }), plain), plain);
  assert.equal(lib.agentEnv(validTask({ tool: 'gemini' }), plain).GIT_CONFIG_COUNT, '6');
  assert.deepEqual(plain, { A: '1' });
});

test('agentEnv: another repository in the environment is never passed on', () => {
  const env = { A: '1', GIT_DIR: 'x', git_work_tree: 'x', GIT_INDEX_FILE: 'x', GIT_COMMON_DIR: 'x', GIT_OBJECT_DIRECTORY: 'x', GIT_SSH_COMMAND: 'ssh' };
  assert.deepEqual(lib.agentEnv(validTask({ tool: 'codex' }), env), { A: '1', GIT_SSH_COMMAND: 'ssh' });
  assert.equal(lib.agentEnv(validTask(), env).GIT_DIR, undefined);
});

test('classifyResult: exit 0 without an answer is a failure, but a login message still counts', () => {
  assert.deepEqual(lib.classifyResult({ tool: 'gemini', code: 0, answered: false }), { ok: false, kind: 'error', retry: true });
  assert.equal(lib.classifyResult({ tool: 'claude', code: 0, output: 'Not logged in · Please run /login', answered: false }).kind, 'auth');
});

test('cut: never leaves half a character', () => {
  assert.equal(lib.cut('ab😀', 3), 'ab');
  assert.equal(lib.cut('ab😀', 4), 'ab😀');
});

test('validateTaskInput: effort, context, session and github', () => {
  const session = { tool: 'codex', id: SID };
  assert.equal(check({ effort: 'xhigh', context: true, session, github: true }), null);
  assert.equal(check({ effort: '', context: false, session: null, github: false, isolation: 'none' }), null);
  for (const [overrides, expected] of [
    [{ effort: 'ultra' }, 'Invalid EFFORT'], [{ tool: 'gemini', model: '', effort: 'low' }, 'Invalid EFFORT'],
    [{ context: 'yes' }, 'Invalid CONTEXT'], [{ github: 1 }, 'Invalid GITHUB'],
    [{ session: 'x' }, 'Invalid SESSION'], [{ session: { tool: 'gemini', id: SID } }, 'Invalid SESSION'],
    [{ session: { tool: 'claude', id: '../x' } }, 'Invalid SESSION'], [{ session: { tool: 'claude' } }, 'Invalid SESSION'],
    [{ github: true, isolation: 'none' }, 'GITHUB needs a separate git branch']
  ]) assert.equal(check(overrides), expected);
});

test('validateTaskInput: a permission mode must belong to the tool', () => {
  for (const permissions of [undefined, 'bypass', 'auto', 'acceptEdits', 'plan']) assert.equal(check({ permissions }), null);
  assert.equal(check({ permissions: 'sandbox' }), 'Invalid PERMISSIONS');
  assert.equal(check({ permissions: '--foo' }), 'Invalid PERMISSIONS');
  assert.equal(check({ tool: 'codex', model: '', permissions: 'sandbox' }), null);
  assert.equal(check({ tool: 'gemini', model: '', permissions: 'plan' }), 'Invalid PERMISSIONS');
});

test('validateTaskInput: a usage limit is a percentage, for tools that report it', () => {
  for (const usageLimit of [undefined, 0, 10, 90, 95]) assert.equal(check({ usageLimit }), null);
  for (const usageLimit of [5, 100, 90.5, '90', -1, NaN]) assert.equal(check({ usageLimit }), 'Invalid USAGELIMIT');
  assert.equal(check({ tool: 'gemini', model: '', usageLimit: 90 }), 'Invalid USAGELIMIT');
});

test('every tool says which permission modes it has', () => {
  for (const { permissions } of Object.values(lib.TOOLS)) {
    assert.ok(permissions.length);
    for (const mode of permissions) assert.ok(mode.length === 3 && mode.every(text => typeof text === 'string' && text));
  }
});

test('every tool says how to install it', () => {
  assert.deepEqual(Object.keys(lib.TOOLS), ['claude', 'codex', 'copilot', 'antigravity', 'gemini']);
  for (const { install, efforts, canFork } of Object.values(lib.TOOLS)) {
    assert.match(install.url, /^https:\/\//);
    assert.ok(Array.isArray(efforts));
    assert.equal(typeof canFork, 'boolean');
  }
});

test('classifyResult: an error reported by the CLI is a failure even with exit code 0', () => {
  const kind = (error, extra) => lib.classifyResult({ tool: 'claude', code: 0, output: '', error, ...extra });
  assert.deepEqual(kind('Reached maximum number of turns (60)'), { ok: false, kind: 'error', retry: true });
  assert.equal(kind("You've hit your session limit · resets 3pm").kind, 'quota');
  // The error decides, not what the agent happened to write about.
  assert.equal(kind('Something broke', { output: 'fixed the "not logged in" page' }).kind, 'error');
});

test('classifyResult: failure messages of copilot and antigravity', () => {
  const kind = (tool, output) => lib.classifyResult({ tool, code: 1, output }).kind;
  assert.equal(kind('copilot', 'Error: No authentication information found.'), 'auth');
  assert.equal(kind('copilot', 'You have no quota left'), 'quota');
  assert.equal(kind('antigravity', 'authentication required'), 'auth');
  assert.equal(kind('antigravity', 'RESOURCE_EXHAUSTED'), 'quota');
  assert.equal(kind('claude', 'authentication required'), 'error');
});

test('DEFAULT_PROMPT: asks for direct execution, not a plan file', () => {
  assert.ok(!lib.DEFAULT_PROMPT.includes('PLAN.md'));
  assert.match(lib.DEFAULT_PROMPT, /IMPLEMENT/);
  assert.match(lib.DEFAULT_PROMPT, /VALIDATE/);
});

test('classifyResult: a short success that mentions logins or limits is a success', () => {
  for (const output of ['Fixed the redirect shown when the user is not logged in. Tests pass.', 'The API now returns 429 when a client is rate limited. 12 tests pass.', 'Users who hit your plan limit now see a banner.']) {
    assert.equal(lib.classifyResult({ code: 0, output }).ok, true, output);
  }
});

test('the VBS runs paths with percent signs and accents and returns the exit code', t => {
  const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, '100%OS% João');
  fs.mkdirSync(data);
  const runnerPath = path.join(data, 'runner.js');
  fs.writeFileSync(runnerPath, "require('fs').writeFileSync(__dirname + '/args.json', JSON.stringify(process.argv.slice(2))); process.exit(7);");
  const vbs = path.join(data, 'x.vbs');
  fs.writeFileSync(vbs, lib.encodeVbs(lib.renderRunClaudeVbs({ nodePath: process.execPath, runnerPath, taskId: 'id-1', dataDir: data })));
  const { status } = spawnSync('wscript.exe', ['//B', '//Nologo', vbs, 'retry'], { timeout: 20000 });
  assert.equal(status, 7);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'args.json'), 'utf8')), ['id-1', '--data', data, '--retry']);
});

test('the VBS records the exit code of the runner and which start it was', t => {
  const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'vbs-João-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  fs.mkdirSync(path.join(data, 'state'));
  const runnerPath = path.join(data, 'runner.js');
  // The fake runner saves its start in the state, as a run does, unless there is a file that says not to.
  fs.writeFileSync(runnerPath, `const fs = require('fs'), launch = process.env.CLAUDE_SCHEDULER_LAUNCH;
    fs.appendFileSync(__dirname + '/launches.txt', launch + ' ' + process.env.CLAUDE_SCHEDULER_WATCH + ' ' + process.argv.slice(5).join() + '\\n');
    if (!fs.existsSync(__dirname + '/idle')) fs.writeFileSync(__dirname + '/state/id-1.json', JSON.stringify({ launch }, null, 2));
    process.exit(7);`);
  const vbs = path.join(data, 'x.vbs');
  fs.writeFileSync(vbs, lib.encodeVbs(lib.renderRunClaudeVbs({ nodePath: process.execPath, runnerPath, taskId: 'id-1', dataDir: data })));
  const start = (...args) => {
    assert.equal(spawnSync('wscript.exe', ['//B', '//Nologo', vbs, ...args], { timeout: 20000 }).status, 7);
    return fs.readFileSync(path.join(data, 'state', 'id-1.exit'), 'utf8').trim().split(/\r?\n/);
  };
  const [first, second] = [start(), start()];
  // A start that does nothing, such as a watch while the run is alive, keeps the record of the run.
  fs.writeFileSync(path.join(data, 'idle'), '');
  assert.deepEqual(start('watch'), second);
  const said = fs.readFileSync(path.join(data, 'launches.txt'), 'utf8').trim().split('\n').map(line => line.split(' '));
  assert.deepEqual([first, second], said.slice(0, 2).map(([launch]) => [launch, '7']));
  assert.notEqual(said[0][0], said[1][0]);
  assert.deepEqual(said.map(line => line.slice(1)), [['1', ''], ['1', ''], ['1', '--watch']]);
});

test('scheduler.list: local times become ISO, and a task that never ran has no last run', async () => {
  const { createScheduler } = require('../scheduler');
  let script;
  const answer = [
    { name: 'Claude-Auto-1', state: 'Ready', nextRun: '2026-12-23T05:00:00', lastRun: '2026-12-22T05:00:01', lastResult: 7 },
    { name: 'Claude-Auto-2', state: 'Ready', nextRun: null, lastRun: '1999-11-30T00:00:00', lastResult: 267011 },
    { name: 'Claude-Auto-3', state: 'Disabled', nextRun: null, lastRun: null, lastResult: null }
  ];
  const { list } = createScheduler({ vbsPath: id => id, run: async text => { script = text; return JSON.stringify(answer); } });
  assert.deepEqual(await list(), [
    { name: 'Claude-Auto-1', state: 'Ready', nextRun: new Date(2026, 11, 23, 5, 0).toISOString(), lastRun: new Date(2026, 11, 22, 5, 0, 1).toISOString(), lastResult: 7 },
    { name: 'Claude-Auto-2', state: 'Ready', nextRun: null, lastRun: null, lastResult: null },
    { name: 'Claude-Auto-3', state: 'Disabled', nextRun: null, lastRun: null, lastResult: null }
  ]);
  assert.match(script, /Get-ScheduledTaskInfo/);
});

test('psSingleQuoted: PowerShell also ends a string at a curly quote', () => {
  assert.equal(lib.psSingleQuoted("a'b"), "'a''b'");
  for (const quote of ['\u2018', '\u2019', '\u201a', '\u201b']) assert.equal(lib.psSingleQuoted(`a${quote}b`), `'a${quote}${quote}b'`);
});

test('a limit message of the CLI beats the error about stopping early, words inside a line do not', () => {
  const error = 'The CLI stopped before it finished.';
  const kind = output => lib.classifyResult({ tool: 'claude', code: 1, output, error }).kind;
  assert.equal(kind("You've hit your session limit · resets 5pm\n"), 'quota');
  assert.equal(kind('Added a page about what happens when you hit your usage limit reached screen\n'), 'error');
});
