'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { TOOLS } = require('./lib');

function findOnPath(command, env) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path');
  for (const dir of (env[key] || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const file = path.join(dir.replace(/^"|"$/g, ''), command + ext);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// settings.json may point a tool at a specific executable: {"tools":{"claude":{"path":"..."}}}
function resolveTool(tool, settings, env) {
  const spec = TOOLS[tool];
  const custom = settings.tools?.[tool]?.path;
  const home = spec.homeExe && env.USERPROFILE && path.join(env.USERPROFILE, ...spec.homeExe);
  const file = custom || (home && fs.existsSync(home) ? home : findOnPath(spec.command, env));
  if (!file || !fs.existsSync(file)) {
    // Trying again later cannot help, so the runner must not book a retry.
    throw Object.assign(new Error(`${spec.label} not found${custom ? `: ${custom}` : ' in PATH'}`), { kind: 'missing-cli', retry: false });
  }
  return file;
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

function runCli({ file, args, cwd, env, prompt, onOutput, timeoutMs, tickMs = 5000, onSuspend = () => {} }) {
  return new Promise((resolve, reject) => {
    const command = commandLine(file, args);
    const child = spawn(command.file, command.args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...command.options });
    let tail = '';
    let timedOut = false;
    let awake = 0;
    let grace = null;
    let last = Date.now();
    // Counts only time the computer was awake, and notices when it slept.
    const timer = setInterval(() => {
      const gap = Date.now() - last;
      last = Date.now();
      awake += Math.min(gap, tickMs * 3);
      if (gap > tickMs + 60000) onSuspend(gap);
      if (awake >= timeoutMs && !timedOut) {
        timedOut = true;
        killTree(child.pid).then(() => { grace ??= setTimeout(finish, EXIT_GRACE_MS, null); });
      }
    }, tickMs);
    const collect = decoder => chunk => {
      onOutput(chunk);
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8000);
    };
    child.stdout.on('data', collect(new TextDecoder()));
    child.stderr.on('data', collect(new TextDecoder()));
    child.stdin.on('error', () => { /* the CLI may exit without reading its input */ });
    child.on('error', e => { clearInterval(timer); reject(e); });
    // A process the CLI left behind can hold its output open, so 'close' may never come.
    const finish = code => {
      clearInterval(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, output: tail, timedOut });
    };
    child.on('exit', code => { grace ??= setTimeout(finish, EXIT_GRACE_MS, code); });
    child.on('close', finish);
    child.stdin.end(prompt, 'utf8');
  });
}

// Asks Windows to stay awake for as long as this process lives or until stop() is called.
function keepAwake(onError) {
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    "$p = Add-Type -PassThru -Name Power -Namespace Win32 -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
    `while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) {`,
    '  if ($p::SetThreadExecutionState([uint32]"0x80000001") -eq 0) { exit 1 }',
    '  Start-Sleep -Seconds 20',
    '}'
  ].join('\n');
  let stopped = false;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'ignore' });
  child.on('error', e => onError(e.message));
  child.on('exit', code => { if (!stopped) onError(`helper stopped with code ${code}`); });
  return () => { stopped = true; child.kill(); };
}

module.exports = { resolveTool, runCli, keepAwake };
