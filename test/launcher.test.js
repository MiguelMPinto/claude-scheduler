'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const launcher = path.join(__dirname, '..', 'launcher.bat');

// CLAUDE_SCHEDULER_NO_BROWSER prints the error instead of showing it in a message box.
function launch(env) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${launcher}""`], {
      windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDE_SCHEDULER_NO_BROWSER: '1', ...env }
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('exit', code => resolve({ code, output, ms: Date.now() - started }));
  });
}

async function busyPort(t) {
  const other = net.createServer(socket => socket.destroy());
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => other.close());
  return String(other.address().port);
}

test('the launcher names the busy port at once', { timeout: 60000 }, async t => {
  const port = await busyPort(t);
  const { code, output, ms } = await launch({ CLAUDE_SCHEDULER_PORT: port });
  assert.equal(code, 1);
  assert.match(output, new RegExp(`Port ${port} is being used by another program`));
  assert.ok(ms < 20000, `took ${ms} ms`);
});
