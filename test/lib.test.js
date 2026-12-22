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
  ['missing name', { name: '   ' }, /TASK NAME/],
  ['missing projectDir', { projectDir: '' }, /PROJECT PATH/],
  ['non-existent dir', { projectDir: 'C:\\nonexistent\\xyz' }, /not found/],
  ['a file instead of a folder', { projectDir: __filename }, /must be a folder/],
  ['relative project path', { projectDir: 'test' }, /full path/],
  ['drive-relative project path', { projectDir: 'C:test' }, /full path/],
  ['time without leading zero', { triggerTime: '5:00' }, /HH:MM/],
  ['impossible time', { triggerTime: '29:99' }, /HH:MM/],
  ['unknown day', { days: ['noday'] }, /Invalid day: noday/],
  ['duplicate day', { days: ['mon', 'mon'] }, /Duplicate day/],
  ['daily mixed with weekdays', { days: ['daily', 'mon'] }, /either daily/],
  ['empty prompt', { prompt: ' ' }, /TASK PROMPT/],
  ['unknown tool', { tool: 'other' }, /Invalid TOOL/],
  ['claude without a model', { model: '' }, /Invalid MODEL/],
  ['unsafe claude model', { model: 'x & calc' }, /Invalid MODEL/],
  ['unsafe model for another tool', { tool: 'codex', model: 'x & calc' }, /Invalid MODEL/],
  ['one-time task without date', { days: [], runDate: null }, /RUN DATE/],
  ['impossible date', { days: [], runDate: '2026-02-31' }, /RUN DATE/],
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
  assert.match(vbs, /--retry/);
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

test('buildToolArgs: claude runs once, unattended, and may not push', () => {
  const args = lib.buildToolArgs(validTask(), 'auto/x');
  assert.equal(args[0], '-p');
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-4-6');
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('Bash(git push *)'));
  assert.ok(!args.includes('--permission-mode'));
});

test('buildToolArgs: codex and gemini use their own non-interactive flags', () => {
  const codex = lib.buildToolArgs(validTask({ tool: 'codex', model: '' }), 'b');
  assert.deepEqual(codex, ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-']);
  const gemini = lib.buildToolArgs(validTask({ tool: 'gemini', model: 'flash' }), 'b');
  assert.ok(gemini.includes('--approval-mode=yolo'));
  assert.equal(gemini[gemini.indexOf('--model') + 1], 'flash');
});

test('buildPrompt: codex gets the run instructions with the prompt, the others separately', () => {
  const codex = lib.buildPrompt(validTask({ tool: 'codex', prompt: 'olá' }), 'auto/x');
  assert.match(codex, /branch auto\/x/);
  assert.match(codex, /Do not commit/);
  assert.match(codex, /Do not push/);
  assert.ok(codex.endsWith('\n\nolá'));
  assert.doesNotMatch(lib.buildPrompt(validTask({ tool: 'codex', isolation: 'none' }), ''), /Do not commit/);
  assert.equal(lib.buildPrompt(validTask({ prompt: 'olá' }), 'auto/x'), 'olá');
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
