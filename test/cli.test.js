'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findTool, probeTools, runCli, runProgram } = require('../cli');

// Ends at once, but leaves a process that keeps its output open.
const LEAVES_ONE = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true }).unref(); console.log('9.9.9'); process.exit(0);`;
const FAKE = path.join(__dirname, 'helpers', 'fake-cli.js');

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  // An empty home, so that a CLI really installed on this computer is never found.
  const dir = name => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
  const shim = (name, body) => { const file = path.join(dir(name), 'copilot.cmd'); fs.writeFileSync(file, `@echo off\r\n${body}\r\n`); return file; };
  const env = (...names) => ({ SystemRoot: process.env.SystemRoot, USERPROFILE: dir('home'), Path: names.map(dir).join(';') });
  return { root, dir, shim, env };
}
const working = `"${process.execPath}" "${FAKE}" %*`;
const broken = 'echo Cannot find GitHub Copilot CLI 1>&2\r\nexit /b 127';

test('findTool: a shim that exits 127 is not installed', async t => {
  const f = folder(t);
  f.shim('ide', broken);
  await assert.rejects(findTool('copilot', {}, f.env('ide')), e => e.kind === 'missing-cli' && e.retry === false && /GitHub Copilot/.test(e.message));
});

test('findTool: a real one later in PATH is found behind a broken shim', async t => {
  const f = folder(t);
  f.shim('ide', broken);
  const real = f.shim('npm', working);
  assert.deepEqual(await findTool('copilot', {}, f.env('ide', 'npm')), { file: real, version: '1.2.3' });
});

test('findTool: the path in the settings is the only candidate', async t => {
  const f = folder(t);
  f.shim('npm', working);
  const settings = { tools: { copilot: { path: 'C:\\nope\\copilot.exe' } } };
  await assert.rejects(findTool('copilot', settings, f.env('npm')), /not found: C:\\nope/);
  assert.equal((await findTool('copilot', { tools: { copilot: { path: FAKE } } }, f.env())).file, FAKE);
});

test('findTool: a failure is not remembered, so a fresh install shows up', async t => {
  const f = folder(t);
  f.shim('npm', broken);
  await assert.rejects(findTool('copilot', {}, f.env('npm')));
  f.shim('npm', working);
  assert.equal((await findTool('copilot', {}, f.env('npm'))).version, '1.2.3');
});

test('findTool: a success is remembered until the file changes', async t => {
  const f = folder(t);
  const count = path.join(f.root, 'count.txt');
  const file = f.shim('npm', `echo x>>"${count}"\r\n${working}`);
  const runs = () => fs.readFileSync(count, 'utf8').trim().split(/\s+/).length;
  await findTool('copilot', {}, f.env('npm'));
  await findTool('copilot', {}, f.env('npm'));
  assert.equal(runs(), 1);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  await findTool('copilot', {}, f.env('npm'));
  assert.equal(runs(), 2);
});

test('probeTools: answers for every tool and never throws', async t => {
  const f = folder(t);
  f.shim('npm', working);
  const all = await probeTools({}, f.env('npm'));
  assert.deepEqual(all.copilot, { installed: true, version: '1.2.3', problem: null });
  assert.deepEqual(all.claude, { installed: false, version: '', problem: 'Claude Code is not installed.' });
  assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex', 'copilot', 'gemini']);
});

test('findTool: a slow start is not "not installed", can be tried again, and leaves no process', async t => {
  const f = folder(t);
  const pidFile = path.join(f.root, 'pid.txt');
  const slow = path.join(f.root, 'slow.js');
  fs.writeFileSync(slow, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`);
  f.shim('npm', `"${process.execPath}" "${slow}"`);
  await assert.rejects(findTool('copilot', {}, f.env('npm'), { limitMs: 3000 }), e => e.retry === true && e.kind !== 'missing-cli' && /did not answer in time/.test(e.message));
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0));
});

test('findTool: a chosen file that exists but fails is named', async t => {
  const f = folder(t);
  const file = f.shim('ide', broken);
  await assert.rejects(findTool('copilot', { tools: { copilot: { path: file } } }, f.env()), e => e.message === `GitHub Copilot does not work: ${file}`);
});

test('findTool: an answer counts even if the CLI leaves a process behind', async t => {
  const f = folder(t);
  const leaves = path.join(f.root, 'leaves.js');
  fs.writeFileSync(leaves, LEAVES_ONE);
  f.shim('npm', `"${process.execPath}" "${leaves}"`);
  assert.equal((await findTool('copilot', {}, f.env('npm'))).version, '9.9.9');
});

test('runProgram: an ended program is not killed or waited for because of what it left behind', async () => {
  const started = performance.now();
  assert.match((await runProgram(process.execPath, ['-e', LEAVES_ONE], { env: process.env, limitMs: 2000 })).stdout, /9\.9\.9/);
  assert.ok(performance.now() - started < 15000);
});

test('runProgram: a hanging hook is ended with everything it started', async t => {
  const f = folder(t);
  const git = (...args) => execFileSync('git', args, { cwd: f.root, stdio: 'ignore' });
  git('init', '-q');
  // Git Bash starts this one in a way that breaks the chain of parents.
  fs.writeFileSync(path.join(f.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n(sleep 97531)\n');
  const sleeping = () => execFileSync('powershell.exe', ['-NoProfile', '-Command', "@(Get-CimInstance Win32_Process -Filter \"Name='sleep.exe'\" | Where-Object CommandLine -match 97531).Count"], { encoding: 'utf8' }).trim();
  const commit = ['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit', '--allow-empty', '-m', 'x'];
  await assert.rejects(runProgram('git', commit, { cwd: f.root, env: process.env, limitMs: 5000 }), e => e.timedOut === true);
  assert.equal(sleeping(), '0');
});

const cli = (code, options) => runCli({ file: process.execPath, args: ['-e', code], cwd: os.tmpdir(), env: process.env, prompt: '', onOutput() {}, tickMs: 50, ...options });

test('runCli: a CLI that finished just before the limit did not exceed it', async () => {
  assert.deepEqual(await cli(LEAVES_ONE, { timeoutMs: 1500 }), { code: 0, timedOut: false });
});

test('runCli: stopping ends a process whose chain of parents is broken', async t => {
  const f = folder(t);
  const pidFile = path.join(f.root, 'pid');
  const sleeper = path.join(f.root, 'sleeper.js');
  fs.writeFileSync(sleeper, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`);
  const posix = file => file.replaceAll('\\', '/');
  // Git Bash ends right away, so taskkill cannot get from the CLI to what it left in the background.
  const alias = `alias.leave=!"${posix(process.execPath)}" "${posix(sleeper)}" >/dev/null 2>&1 &`;
  const script = `require('child_process').execFileSync('git', ['-c', ${JSON.stringify(alias)}, 'leave']); setTimeout(() => {}, 60000);`;
  const written = () => { try { return Number(fs.readFileSync(pidFile, 'utf8')); } catch { return 0; } };
  let pid = 0;
  // Never with 0, which is this process.
  const alive = () => { try { return pid > 0 && process.kill(pid, 0); } catch { return false; } };
  t.after(() => { if (alive()) process.kill(pid); });
  const run = await cli(script, { timeoutMs: 60000, shouldStop: () => Boolean(pid = written()) });
  assert.deepEqual([run.stopped, run.left], [true, undefined]);
  assert.equal(alive(), false);
});

test('runCli: a stop says what of the run it could not end, or could not look for', async () => {
  const sleeps = 'setTimeout(() => {}, 60000)';
  // A number that no process has.
  assert.deepEqual((await cli(sleeps, { timeoutMs: 100, markedProcesses: async () => ['999999996'] })).left, ['999999996']);
  assert.deepEqual((await cli(sleeps, { timeoutMs: 100, markedProcesses: async () => null })).left, []);
});

test('runCli: setting the clock back gives no extra time', async t => {
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() - 3600000);
  setTimeout(() => Date.now.mock.mockImplementation(() => real() - 7200000), 500);
  const started = performance.now();
  assert.equal((await cli('setTimeout(() => {}, 30000)', { timeoutMs: 1500 })).timedOut, true);
  assert.ok(performance.now() - started < 15000);
});

test('findTool: after one that hangs the others are tried together, and a good one behind them is found', async t => {
  const f = folder(t);
  const slow = path.join(f.root, 'slow.js');
  fs.writeFileSync(slow, 'setTimeout(() => {}, 60000);');
  const started = name => path.join(f.root, `${name}.txt`);
  for (const name of ['a', 'b', 'c', 'd']) f.shim(name, `echo x>"${started(name)}"\r\n"${process.execPath}" "${slow}"`);
  const real = f.shim('npm', working);
  assert.equal((await findTool('copilot', {}, f.env('a', 'b', 'c', 'd', 'npm'), { limitMs: 4000 })).file, real);
  // One after another, the last would start two time limits after the second.
  const [b, d] = ['b', 'd'].map(name => fs.statSync(started(name)).mtimeMs);
  assert.ok(Math.abs(d - b) < 8000, `${d - b} ms`);
});

test('keepAwake acOnly releases on battery', () => {
  const { awakeScript } = require('../cli');
  const script = awakeScript({ pid: 123, acOnly: true });
  assert.match(script, /Get-Process -Id 123 /);
  assert.match(script, /PowerLineStatus -eq 'Offline'/);
  assert.match(script, /WriteLine/); // says when the power changes
  assert.match(script, /0x80000000/);
  assert.match(script, /0x80000001/);
  // During a run it is asked for on battery too.
  assert.doesNotMatch(awakeScript({ pid: 123 }), /PowerLineStatus/);
  assert.doesNotMatch(script + awakeScript({ pid: 123 }), /powercfg/);
});
