'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const launcher = path.join(__dirname, '..', 'launcher.bat');

// CLAUDE_SCHEDULER_NO_BROWSER prints the error instead of showing it in a message box.
function launch(env, file = launcher) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${file}""`], {
      windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDE_SCHEDULER_NO_BROWSER: '1', ...env }
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('exit', code => resolve({ code, output, ms: Date.now() - started }));
  });
}

// Counts how often the launcher asked whether the server is there.
async function busyPort(t) {
  const asked = [];
  const other = net.createServer(socket => { asked.push(Date.now()); socket.destroy(); });
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => other.close());
  return { port: String(other.address().port), asked };
}

test('the launcher names the busy port at once', { timeout: 120000 }, async t => {
  const { port, asked } = await busyPort(t);
  const { code, output, ms } = await launch({ CLAUDE_SCHEDULER_PORT: port });
  assert.equal(code, 1);
  assert.match(output, new RegExp(`Port ${port} is being used by another program`));
  // It asks 22 times before it gives up. Seconds would only measure how busy this computer is.
  assert.ok(asked.length < 15, `asked ${asked.length} times in ${ms} ms`);
});

test('the launcher starts the server from a folder with special characters', { timeout: 120000 }, async t => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-')), 'R&D ^ (x) %a é');
  fs.mkdirSync(path.join(dir, 'node_modules', 'express'), { recursive: true });
  t.after(async () => {
    // The window of the server uses the folder until it has closed.
    for (let i = 0; i < 40; i++) {
      try { return fs.rmSync(path.dirname(dir), { recursive: true, force: true }); } catch { await new Promise(resolve => setTimeout(resolve, 500)); }
    }
  });
  fs.copyFileSync(launcher, path.join(dir, 'launcher.bat'));
  fs.writeFileSync(path.join(dir, 'app.js'), `require('http').createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"app":"claude-scheduler"}');
    setTimeout(() => process.exit(0), 500);
  }).listen(process.env.CLAUDE_SCHEDULER_PORT, '127.0.0.1'); setTimeout(() => process.exit(0), 60000);`);
  const { code, output } = await launch({ CLAUDE_SCHEDULER_PORT: '3973' }, path.join(dir, 'launcher.bat'));
  assert.equal(code, 0, output);
});

test('the launcher says what to do when npm install was not run', { timeout: 120000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }));
  fs.copyFileSync(launcher, path.join(dir, 'launcher.bat'));
  fs.writeFileSync(path.join(dir, 'app.js'), "require('fs').writeFileSync('started.txt', '')");
  const { code, output } = await launch({ CLAUDE_SCHEDULER_PORT: '3974' }, path.join(dir, 'launcher.bat'));
  assert.equal(code, 1);
  assert.match(output, /Run "npm install" in its folder/);
  assert.equal(fs.existsSync(path.join(dir, 'started.txt')), false);
});

test('a second server refuses a data folder that is in use', async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'one-server-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const start = port => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'app.js')], { env: { ...process.env, CLAUDE_SCHEDULER_PORT: String(port), CLAUDE_SCHEDULER_DATA: data, CLAUDE_SCHEDULER_STARTUP: data }, windowsHide: true });
    t.after(() => child.kill());
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; child.emit('said', output); });
    const ended = new Promise(resolve => child.once('close', code => resolve({ code, output })));
    return { ended, ready: new Promise(resolve => child.on('said', said => said.includes('Claude Scheduler ->') && resolve())) };
  };
  await start(3971).ready;
  const { code, output } = await start(3972).ended;
  assert.equal(code, 1);
  assert.match(output, /Another server already uses/);
});
