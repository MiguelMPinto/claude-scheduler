'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const app = path.join(__dirname, '..');
const setup = path.join(app, 'setup.ps1');
const powershell = (args, env = {}) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args],
  { encoding: 'utf8', windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } });

const declaresDestination = script => /^\s*param\s*\([^)]*\$Destination\b/im.test(script.replace(/^\s*#.*$/gm, ''));

// PowerShell silently ignores an argument that a script does not declare. Without this check, a setup.ps1
// that lacks -Destination would replace the shortcut on the real desktop.
function runSetup(destination) {
  assert.ok(declaresDestination(fs.readFileSync(setup, 'utf8')), 'setup.ps1 must declare -Destination; it was not run');
  return powershell(['-File', setup, '-Destination', destination]);
}

// Both places, because OneDrive can move the desktop.
function realShortcuts() {
  const desktop = powershell(['-Command', "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop')"]).trim();
  return [...new Set([desktop, path.join(os.homedir(), 'Desktop')])].map(folder => {
    const file = path.join(folder, 'Claude Scheduler.lnk');
    return { file, bytes: fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : null };
  });
}

function desktopStaysAsItIs(t) {
  const before = realShortcuts();
  t.after(() => assert.deepEqual(realShortcuts(), before, 'the shortcut on the real desktop changed'));
}

test('a setup.ps1 without -Destination would be noticed before it runs', () => {
  assert.equal(declaresDestination('$ws = New-Object -ComObject WScript.Shell\n$shortcut = $ws.CreateShortcut("x")'), false);
  assert.equal(declaresDestination('# param([string]$Destination)\nparam([string]$Other)'), false);
  assert.equal(declaresDestination('# comment\nparam([string]$Destination)'), true);
});

test('the shortcut has its own icon and starts the launcher minimised', { timeout: 120000 }, t => {
  desktopStaysAsItIs(t);
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-setup-á-'));
  t.after(() => fs.rmSync(destination, { recursive: true, force: true }));
  // Twice, because an existing shortcut must be replaced.
  for (let i = 0; i < 2; i++) runSetup(destination);
  assert.deepEqual(fs.readdirSync(destination), ['Claude Scheduler.lnk']);

  const read = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:SHORTCUT); '
    + '@{ icon = $s.IconLocation; target = $s.TargetPath; folder = $s.WorkingDirectory; text = $s.Description; style = $s.WindowStyle } | ConvertTo-Json';
  const shortcut = JSON.parse(powershell(['-Command', read], { SHORTCUT: path.join(destination, 'Claude Scheduler.lnk') }));
  const same = (actual, expected) => assert.equal(actual.toLowerCase(), expected.toLowerCase());
  same(shortcut.icon, `${path.join(app, 'icon.ico')},0`);
  same(shortcut.target, path.join(app, 'launcher.bat'));
  same(path.resolve(shortcut.folder), path.resolve(app));
  assert.equal(shortcut.text, 'Schedule AI coding tasks');
  assert.equal(shortcut.style, 7);
});

test('a folder that does not exist is an error, not a silent success', { timeout: 60000 }, t => {
  desktopStaysAsItIs(t);
  assert.throws(() => runSetup(path.join(os.tmpdir(), 'scheduler-missing', 'folder')), /Command failed/);
});
