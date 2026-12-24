// End-to-end check against the real Windows Task Scheduler.
// Uses a temporary data folder, a temporary git repository and a fake CLI: it spends no AI quota,
// opens no windows, and removes every scheduled task it creates.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import schedulerModule from './scheduler.js';

const appDir = import.meta.dirname;
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-e2e-')));
const data = path.join(root, 'dados à parte');
const repo = path.join(root, 'João & filhos');
const port = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${port}`;
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One PowerShell for every check: starting it takes seconds on a busy computer.
const shell = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
let output = '';
shell.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });

async function ps(script) {
  output = '';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  shell.stdin.write(`try { Invoke-Expression ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}'))) } catch { "FAILED $_" }; '<<end>>'\n`);
  for (let i = 0; !output.includes('<<end>>'); i++) {
    if (i > 1200) throw new Error(`PowerShell did not answer: ${script}`);
    await sleep(50);
  }
  const result = output.slice(0, output.indexOf('<<end>>')).trim();
  if (result.includes('FAILED ')) throw new Error(result);
  return result;
}

fs.mkdirSync(data);
fs.mkdirSync(repo);
const mode = path.join(root, 'mode.txt');
const fake = path.join(root, 'fake-cli.js');
fs.writeFileSync(mode, 'ok');
fs.writeFileSync(fake, `
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('fake 1.2.3'); process.exit(0); }
let prompt = '';
process.stdin.setEncoding('utf8').on('data', d => { prompt += d; }).on('end', () => {
  fs.writeFileSync('result.txt', prompt);
  if (fs.readFileSync(${JSON.stringify(mode)}, 'utf8') === 'fail') { console.log('boom'); process.exit(7); }
  setTimeout(() => console.log('{"type":"result","subtype":"success","result":"finished"}'), 1000);
});`);
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ worktreesDir: path.join(root, 'worktrees'), tools: { claude: { path: fake } } }));
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'e2e@example.invalid');
git('config', 'user.name', 'E2E');
git('commit', '-q', '--allow-empty', '-m', 'init');

const server = spawn(process.execPath, ['app.js'], {
  cwd: appDir, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...process.env, CLAUDE_SCHEDULER_PORT: String(port), CLAUDE_SCHEDULER_DATA: data, CLAUDE_SCHEDULER_STARTUP: data }
});
const created = [];
let token;

async function api(method, url, body) {
  const res = await fetch(base + url, {
    method, headers: { 'X-Scheduler-Token': token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
  });
  const text = await res.text();
  if (!text.startsWith('data: ')) return JSON.parse(text);
  const events = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  const { task } = events.find(event => event.done);
  if (!task) throw new Error(events.find(event => event.type === 'error').msg);
  return task;
}

const read = async id => (await api('GET', '/api/tasks')).find(task => task.id === id);

async function waitFor(id, statuses) {
  for (let i = 0; i < 360; i++) {
    const task = await read(id);
    if (statuses.includes(task.status)) return task;
    await sleep(500);
  }
  throw new Error(`Task did not reach ${statuses}: ${JSON.stringify(await read(id))}`);
}

async function windowsTask(name) {
  const out = await ps(`$t = Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue
if ($t) { $i = $t | Get-ScheduledTaskInfo
[pscustomobject]@{ state = [string]$t.State; boundary = $t.Triggers[0].StartBoundary; result = $i.LastTaskResult; next = $(if ($i.NextRunTime) { $i.NextRunTime.ToString('HH:mm') }) } | ConvertTo-Json -Compress }`);
  return out ? JSON.parse(out) : null;
}

const listed = async name => (await schedulerModule.createScheduler({ vbsPath: id => id }).list()).find(entry => entry.name === name);

async function untilResult(name) {
  for (let i = 0; i < 120; i++) {
    const task = await windowsTask(name);
    if (task.state !== 'Running') return task;
    await sleep(500);
  }
  throw new Error(`${name} is still running`);
}

const began = Date.now();
const step = text => console.log(`ok - ${text} (${Math.round((Date.now() - began) / 1000)} s)`);

try {
  for (let i = 0; !token; i++) {
    token = await fetch(base).then(r => r.text()).then(html => /scheduler-token" content="([^"]+)"/.exec(html)[1]).catch(() => null);
    if (i > 50) throw new Error('The server did not start');
    if (!token) await sleep(200);
  }
  // A time two hours ago, so nothing starts by itself during the test.
  const time = new Date(Date.now() - 2 * 3600000).toTimeString().slice(0, 5);
  const input = { name: 'E2E', projectDir: repo, triggerTime: time, days: ['daily'], prompt: 'Olá, correção não', github: false, context: false };
  const task = await api('POST', '/api/tasks', input);
  created.push(task.taskSchedulerName);

  const registered = await windowsTask(task.taskSchedulerName);
  assert.equal(registered.next, time);
  assert.match(registered.boundary, /T\d\d:\d\d:\d\d$/);
  const entry = await listed(task.taskSchedulerName);
  assert.equal(new Date(entry.nextRun).toTimeString().slice(0, 5), time);
  assert.deepEqual([entry.state, entry.lastRun, entry.lastResult], ['Ready', null, null]);
  step('registered at the right local time, without a UTC offset');

  await ps(`Start-ScheduledTask -TaskName '${task.taskSchedulerName}'`);
  const done = await waitFor(task.id, ['succeeded', 'failed']);
  assert.equal(done.status, 'succeeded', done.lastError);
  assert.equal(done.done, true);
  assert.equal(git('show', `${done.lastBranch}:result.txt`), 'Olá, correção não');
  assert.equal(git('rev-list', '--count', 'main'), '1');
  step('ran from Task Scheduler in its own branch, with accents intact');

  const finished = await untilResult(task.taskSchedulerName);
  assert.equal(finished.result, 0);
  assert.equal(finished.state, 'Disabled');
  assert.equal(await windowsTask(`${task.taskSchedulerName}-retry1`), null);
  const entryAfter = await listed(task.taskSchedulerName);
  assert.deepEqual([entryAfter.state, entryAfter.lastResult], ['Disabled', 0]);
  assert.ok(new Date(entryAfter.lastRun) > began - 60000);
  step('a finished task stops waking the computer');

  fs.writeFileSync(mode, 'fail');
  await api('POST', `/api/tasks/${task.id}/reset`);
  await ps(`Start-ScheduledTask -TaskName '${task.taskSchedulerName}'`);
  const failed = await waitFor(task.id, ['failed']);
  assert.equal(failed.lastExitCode, 7);
  assert.equal(failed.done, false);
  assert.equal((await untilResult(task.taskSchedulerName)).result, 7);
  const retry = `${task.taskSchedulerName}-retry1`;
  assert.ok((await windowsTask(retry)).next);
  step('a failure reaches Task Scheduler and books a retry');

  fs.writeFileSync(mode, 'ok');
  await ps(`Start-ScheduledTask -TaskName '${retry}'`);
  const recovered = await waitFor(task.id, ['succeeded']);
  assert.equal(recovered.done, true);
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.branch || recovered.lastBranch, failed.lastBranch);
  await untilResult(retry);
  step('the retry continues on the same branch and finishes the task');

  await api('DELETE', `/api/tasks/${task.id}`);
  assert.equal(await ps(`@(Get-ScheduledTask -TaskName '${task.taskSchedulerName}*' -ErrorAction SilentlyContinue).Count`), '0');
  step('deleting removes the schedule and its retries');
  console.log('All end-to-end checks passed.');
} catch (error) {
  console.error(error);
  const logs = path.join(data, 'logs');
  if (fs.existsSync(logs)) for (const file of fs.readdirSync(logs)) console.error(`--- ${file}\n${fs.readFileSync(path.join(logs, file), 'utf8')}`);
  process.exitCode = 1;
} finally {
  // Never delete the folders under a run that is still working.
  for (let i = 0; i < 180; i++) {
    const tasks = await api('GET', '/api/tasks').catch(() => []);
    if (!tasks.some(task => ['running', 'waiting'].includes(task.status))) break;
    await sleep(500);
  }
  for (const name of created) {
    await ps(`Get-ScheduledTask -TaskName '${name}*' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false`).catch(console.error);
  }
  shell.stdin.end();
  server.kill();
  await sleep(500);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
