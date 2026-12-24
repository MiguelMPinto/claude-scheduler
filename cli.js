'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { randomUUID } = require('crypto');
const { TOOLS, withoutRepository } = require('./lib');

const PROBE_MS = 15000;
const PROBE_CACHE_MS = 10 * 60000;
const probed = new Map();

function onPath(command, env) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path');
  return (env[key] || '').split(path.delimiter).filter(Boolean)
    .flatMap(dir => ['.exe', '.cmd', '.bat'].map(ext => path.join(dir.replace(/^"|"$/g, ''), command + ext)));
}

// Runs "--version". A file can exist and still not work, such as the shim an editor leaves for a CLI
// that was never installed. Resolves to { version, timedOut }; version is null when it does not work.
async function probe(file, env, limitMs) {
  try {
    const command = commandLine(file, ['--version']);
    const { stdout } = await runProgram(command.file, command.args, { env, limitMs, options: command.options });
    return { version: /\d+(?:\.\d+)+[\w.-]*/.exec(stdout)?.[0] || '', timedOut: false };
  } catch (e) { return { version: null, timedOut: Boolean(e.timedOut) }; }
}

async function workingVersion(file, env, limitMs) {
  const modified = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (!modified) return { version: null, missing: true };
  const known = probed.get(file);
  if (known?.modified === modified && Date.now() - known.at < PROBE_CACHE_MS) return known;
  const result = await probe(file, env, limitMs);
  if (result.version !== null) probed.set(file, { ...result, modified, at: Date.now() });
  return result;
}

// settings.json may point a tool at a specific executable: {"tools":{"claude":{"path":"..."}}}
async function findTool(tool, settings, env, { limitMs = PROBE_MS } = {}) {
  const { label, command, homeExe } = TOOLS[tool];
  const custom = settings.tools?.[tool]?.path;
  const home = homeExe && env.USERPROFILE ? [path.join(env.USERPROFILE, ...homeExe)] : [];
  let slow = false;
  let broken = false;
  const files = custom ? [custom] : [...new Set([...home, ...onPath(command, env)])];
  let others = null;
  for (const [index, file] of files.entries()) {
    // One at a time, so that the first good one is the only one that runs. After one that hangs, all at once.
    if (slow) others ??= new Map(files.slice(index).map(other => [other, workingVersion(other, env, limitMs)]));
    const { version, timedOut, missing } = await (others?.get(file) || workingVersion(file, env, limitMs));
    if (version !== null) return { file, version };
    slow ||= Boolean(timedOut);
    broken ||= !missing;
  }
  const reason = slow ? `${label} did not answer in time` : custom ? `${label} ${broken ? 'does not work' : 'not found'}: ${custom}` : `${label} is not installed.`;
  // Trying again later cannot install it, so the runner must not book a retry. A slow computer can recover.
  throw Object.assign(new Error(reason), { kind: slow ? 'error' : 'missing-cli', retry: slow });
}

async function probeTools(settings, env) {
  const entries = Object.keys(TOOLS).map(async tool => {
    try {
      const { version } = await findTool(tool, settings, env);
      return [tool, { installed: true, version, problem: null }];
    } catch (e) { return [tool, { installed: false, version: '', problem: e.message }]; }
  });
  return Object.fromEntries(await Promise.all(entries));
}

function commandLine(file, args) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.js') return { file: process.execPath, args: [file, ...args], options: {} };
  if (ext !== '.cmd' && ext !== '.bat') return { file, args, options: {} };
  // Node cannot start .cmd files directly, and cmd.exe has no safe escape for these characters.
  for (const value of [file, ...args]) {
    if (/["%\r\n]/.test(value)) throw new Error(`Cannot pass this value to a .cmd file: ${value}`);
  }
  const line = [file, ...args].map(value => `"${value}"`).join(' ');
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

function killTree(pid) {
  return new Promise(resolve => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
}

const EXIT_GRACE_MS = 3000;

// Windows may already have given the number of an ended process to another program.
const hasEnded = child => child.exitCode !== null || child.signalCode !== null;

const MARK = 'CLAUDE_SCHEDULER_COMMAND';
// Another name, so that a program of this app that the agent starts does not replace it.
const RUN_MARK = 'CLAUDE_SCHEDULER_RUN';

// Git Bash breaks the chain of parents of what a hook starts, so taskkill cannot find it. The mark in its
// environment does. Resolves to null when they cannot be looked for.
function markedProcesses(mark) {
  const script = `!read mark; for p in /proc/[0-9]*; do grep -qs "$mark" $p/environ && cat $p/winpid; done; true`;
  return new Promise(resolve => {
    const child = execFile('git', ['-c', `alias.marked=${script}`, 'marked'], { env: withoutRepository(process.env), windowsHide: true, encoding: 'utf8', timeout: 20000 },
      (error, stdout) => resolve(error ? null : stdout.split(/\s+/).filter(Boolean)));
    child.stdin?.on('error', () => {});
    child.stdin?.end(`${mark}\n`);
  });
}

// Runs a program and resolves to { stdout, stderr }. Something it leaves behind can hold its output open
// for ever, so only the end of the program itself counts. After limitMs it is ended with all it started.
function runProgram(file, args, { cwd, env, input = '', limitMs, maxBuffer = 64 * 1024 * 1024, options }) {
  return new Promise((resolve, reject) => {
    const mark = randomUUID();
    let limit = null;
    let grace = null;
    let timedOut = false;
    const child = execFile(file, args, { cwd, env: { ...env, [MARK]: mark }, windowsHide: true, encoding: 'utf8', maxBuffer, ...options }, (error, stdout, stderr) => {
      clearTimeout(limit);
      clearTimeout(grace);
      if (timedOut) return; // answered below, once everything it started has ended
      if (error) reject(Object.assign(error, { stderr }));
      else resolve({ stdout, stderr });
    });
    const tooSlow = () => reject(Object.assign(new Error(`${path.basename(file)} took too long`), { stderr: '', timedOut: true }));
    child.once('exit', () => { grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, EXIT_GRACE_MS); });
    child.stdin?.on('error', () => { /* it may end without reading */ });
    child.stdin?.end(input);
    limit = setTimeout(async () => {
      if (hasEnded(child)) return;
      timedOut = true;
      await killTree(child.pid);
      await Promise.all((await markedProcesses(mark) || []).map(killTree));
      tooSlow();
    }, limitMs);
  });
}

// Ends the CLI, what it started, and what carries its mark: only those are certainly of this run.
// Resolves to nothing when all of it ended, else to the numbers still there, none when it could not look.
async function endRun(pid, mark, find) {
  await killTree(pid);
  const found = await find(mark);
  if (!found?.length) return found ? undefined : [];
  await Promise.all(found.map(killTree));
  const left = await find(mark);
  return left && !left.length ? undefined : left || [];
}

function runCli({
  file, args, cwd, env, prompt, onOutput, timeoutMs, tickMs = 5000, onAlive = () => {}, onSuspend = () => {}, shouldStop = () => false,
  markedProcesses: find = markedProcesses
}) {
  return new Promise((resolve, reject) => {
    const command = commandLine(file, args);
    const from = Date.now();
    const mark = randomUUID();
    const child = spawn(command.file, command.args, { cwd, env: { ...env, [RUN_MARK]: mark }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...command.options });
    // The number is certainly ours as long as the process has not ended.
    const confirm = () => { if (child.pid && !hasEnded(child)) onAlive({ pid: child.pid, from, to: Date.now() }); };
    confirm();
    let ticks = 0;
    let timedOut = false;
    let stopped = false;
    let awake = 0;
    let grace = null;
    let ending = null; // what could not be ended, once a stop is done
    let last = Date.now();
    let lastTick = performance.now();
    // Counts only time the computer was awake, and notices when it slept.
    const timer = setInterval(() => {
      // Setting the clock must not change the limit.
      const tick = performance.now();
      awake += Math.min(tick - lastTick, tickMs * 3);
      lastTick = tick;
      const gap = Date.now() - last;
      last = Date.now();
      if (ticks++ % 12 === 0) confirm();
      if (gap > tickMs + 60000) onSuspend(gap);
      if (timedOut || stopped || hasEnded(child)) return;
      stopped = shouldStop();
      timedOut = !stopped && awake >= timeoutMs;
      if (stopped || timedOut) {
        ending = endRun(child.pid, mark, find);
        ending.then(() => { grace ??= setTimeout(finish, EXIT_GRACE_MS, null); });
      }
    }, tickMs);
    child.stdout.on('data', chunk => onOutput(chunk, 'stdout'));
    child.stderr.on('data', chunk => onOutput(chunk, 'stderr'));
    child.stdin.on('error', () => { /* the CLI may exit without reading its input */ });
    child.on('error', e => { clearInterval(timer); reject(e); });
    // A process the CLI left behind can hold its output open, so 'close' may never come.
    const finish = async code => {
      clearInterval(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      const left = await ending;
      resolve({ code, timedOut, ...(stopped && { stopped }), ...(left && { left }) });
    };
    child.on('exit', code => { grace ??= setTimeout(finish, EXIT_GRACE_MS, code); });
    child.on('close', finish);
    child.stdin.end(prompt, 'utf8');
  });
}

const START_MARGIN_MS = 100;

// The process with this number and those it started, as [{ pid, started, name }]. Windows keeps the number of a
// parent that ended.
function processesOf(pid) {
  const script = `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)} or ParentProcessId=${Number(pid)}' | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o')) $($_.Name)" }`;
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 }, (error, stdout) => {
      if (error) return reject(error);
      resolve([...stdout.matchAll(/^(\d+) (\S+) (.*?)\r?$/gm)].map(([, id, date, name]) => ({ pid: Number(id), started: Date.parse(date), name })));
    }));
}

// When a runner dies, Windows ends the CLI it started, but not what that CLI started: behind an npm .cmd
// file, that is the agent itself. Between "from" and "to" the number belonged to our process for certain, so
// whatever started then is ours and is ended. Returns the number and name of a process that may be ours or not, or null.
async function endLeftover({ pid, from, to }) {
  let found;
  try { found = await processesOf(pid); } catch { return String(pid); }
  const isOurs = ({ started }) => started >= from - START_MARGIN_MS && started <= to + START_MARGIN_MS;
  // Another program may have received the number since.
  const other = found.find(item => item.pid === pid && from && to && !isOurs(item));
  const unclear = found.find(item => item !== other && !isOurs(item) && !(item.started < from) && !(other && item.started >= other.started));
  const describe = item => `${item.pid}, ${item.name}`;
  if (unclear) return describe(unclear);
  await Promise.all(found.filter(isOurs).map(item => killTree(item.pid)));
  const left = (await processesOf(pid).catch(() => found)).find(isOurs);
  return left ? describe(left) : null;
}

// "acOnly" withdraws the request while the computer runs on battery.
function awakeScript({ pid, acOnly = false }) {
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$p = Add-Type -PassThru -Name Power -Namespace Win32 -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
    ...(acOnly ? ['Add-Type -AssemblyName System.Windows.Forms'] : []),
    `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) {`,
    ...(acOnly ? [
      "  $offline = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Offline'",
      "  if ($offline -ne $was) { $was = $offline; [Console]::Out.WriteLine($(if ($offline) { 'battery' } else { 'mains' })) }",
      '  $flags = if ($offline) { "0x80000000" } else { "0x80000001" }'
    ] : ['  $flags = "0x80000001"']),
    '  if ($p::SetThreadExecutionState([uint32]$flags) -eq 0) { exit 1 }',
    '  Start-Sleep -Seconds 20',
    '}'
  ].join('\n');
}

// Asks Windows to stay awake for as long as this process lives or until stop() is called. With "acOnly",
// onPower hears whether the computer is on battery.
function keepAwake(onError, { acOnly = false, onPower } = {}) {
  const script = awakeScript({ pid: process.pid, acOnly });
  let stopped = false;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', onPower ? 'pipe' : 'ignore', 'ignore'] });
  child.stdout?.on('data', chunk => onPower(String(chunk).trim().endsWith('battery')));
  child.on('error', e => onError(e.message));
  child.on('exit', code => { if (!stopped) onError(`helper stopped with code ${code}`); });
  return () => { stopped = true; child.kill(); };
}

module.exports = { killTree, runProgram, findTool, probeTools, runCli, endLeftover, keepAwake, awakeScript };
