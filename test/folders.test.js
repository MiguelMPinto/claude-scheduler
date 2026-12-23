'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { listFolders, folderError, gitMarkers } = require('../folders');

const icacls = (...args) => execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), args, { stdio: 'ignore' });

function tempDir(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'folders-')));
  t.after(() => {
    const locked = path.join(root, 'locked');
    if (fs.existsSync(locked)) icacls(locked, '/remove:d', '*S-1-1-0');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return root;
}
const make = (root, ...names) => names.forEach(name => fs.mkdirSync(path.join(root, name), { recursive: true }));
const names = result => result.folders.map(folder => folder.name);
const find = (result, name) => result.folders.find(folder => folder.name === name);
const never = () => new Promise(() => {});

// Keeps even an administrator from listing the folder "locked".
const lock = root => icacls(path.join(root, 'locked'), '/deny', '*S-1-1-0:(RD)');

test('an empty path lists the drives', async () => {
  const result = await listFolders('');
  assert.equal(result.path, '');
  assert.equal(result.parent, null);
  assert.deepEqual(result.crumbs, []);
  assert.equal(result.error, null);
  const drive = path.parse(process.env.SystemRoot).root;
  assert.deepEqual(find(result, drive.slice(0, 2)), { name: drive.slice(0, 2), path: drive, git: null, hidden: false, link: false });
});

test('a folder lists its folders by name, without files, and marks git projects', async t => {
  const root = tempDir(t);
  make(root, 'b10', 'B2', 'Ação', 'repo/.git', 'worktree', '.cache', '$x', 'AppData');
  fs.writeFileSync(path.join(root, 'worktree', '.git'), 'gitdir: elsewhere');
  fs.writeFileSync(path.join(root, 'secret-file.txt'), 'x');
  const result = await listFolders(root);
  assert.equal(result.path, root);
  assert.equal(result.error, null);
  assert.equal(result.truncated, false);
  assert.deepEqual(names(result).filter(name => !find(result, name).hidden), ['Ação', 'B2', 'b10', 'repo', 'worktree']);
  assert.deepEqual(names(result).filter(name => find(result, name).hidden).sort(), ['$x', '.cache', 'AppData']);
  assert.deepEqual(names(result).filter(name => find(result, name).git), ['repo', 'worktree']);
  assert.equal(find(result, 'B2').git, false);
  assert.equal(find(result, 'B2').path, path.join(root, 'B2'));
  assert.deepEqual(result.self, { git: false });
  assert.ok(!JSON.stringify(result).includes('secret-file'));
  assert.deepEqual((await listFolders(path.join(root, 'repo'))).self, { git: true });
});

test('breadcrumbs lead from the drive to the folder, and a drive leads to the list of drives', async t => {
  const root = tempDir(t);
  make(root, 'one/two');
  const result = await listFolders(`${root.replace(/\\/g, '/')}/one/./two/`);
  assert.equal(result.path, path.join(root, 'one', 'two'));
  assert.equal(result.parent, path.join(root, 'one'));
  const drive = path.parse(root).root;
  assert.deepEqual(result.crumbs[0], { name: drive.slice(0, 2), path: drive });
  assert.deepEqual(result.crumbs.slice(-2), [{ name: 'one', path: path.join(root, 'one') }, { name: 'two', path: path.join(root, 'one', 'two') }]);
  const top = await listFolders(drive);
  assert.equal(top.path, drive);
  assert.equal(top.parent, '');
  assert.deepEqual(top.crumbs, [{ name: drive.slice(0, 2), path: drive }]);
});

test('a network folder starts its breadcrumbs at the share', async () => {
  const io = { opendir: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }, access: never };
  const result = await listFolders('\\\\server\\share\\a', { io });
  assert.deepEqual(result.crumbs, [{ name: '\\\\server\\share', path: '\\\\server\\share\\' }, { name: 'a', path: '\\\\server\\share\\a' }]);
  assert.equal(result.parent, '\\\\server\\share\\');
  assert.equal((await listFolders('\\\\server\\share', { io })).parent, '');
});

test('relative paths and device paths are refused without touching the disk', async () => {
  const io = new Proxy({}, { get: () => { throw new Error('touched the disk'); } });
  for (const bad of ['dev\\app', '.', '\\dev', 'C:', 'C:dev', '\\\\?\\C:\\', '//?/C:/', '\\\\.\\pipe\\x', '//./C:/', '\\/?\\C:\\', '\\\\server', '\\\\server\\', '\\\\localhost\\pipe\\x', '//localhost/PIPE', '\\\\server\\mailslot\\x', 'file:///C:/', '%USERPROFILE%', '~', 'C:\\a\0b']) {
    const result = await listFolders(bad, { io });
    assert.equal(result.error?.code, 'invalid', bad);
    assert.deepEqual(result.folders, []);
  }
});

test('missing folders, files and denied folders say so and keep the way back', async t => {
  const root = tempDir(t);
  make(root, 'locked');
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  lock(root);
  for (const [name, code] of [['nope', 'missing'], ['file.txt', 'not-folder'], ['locked', 'denied']]) {
    const result = await listFolders(path.join(root, name));
    assert.equal(result.error?.code, code, name);
    assert.ok(result.error.message);
    assert.equal(result.parent, root);
    assert.equal(result.crumbs.at(-1).name, name);
    assert.deepEqual(result.folders, []);
  }
});

test('links to folders are listed; broken or denied ones are not', async t => {
  const root = tempDir(t);
  make(root, 'target/inner', 'gone', 'locked', 'list');
  const link = (name, to) => fs.symlinkSync(path.join(root, to), path.join(root, 'list', name), 'junction');
  link('good', 'target');
  link('broken', 'gone');
  link('denied', 'locked');
  fs.rmdirSync(path.join(root, 'gone'));
  lock(root);
  const result = await listFolders(path.join(root, 'list'));
  assert.deepEqual(result.folders, [{ name: 'good', path: path.join(root, 'list', 'good'), git: false, hidden: false, link: true }]);
  assert.deepEqual(names(await listFolders(path.join(root, 'list', 'good'))), ['inner']);
});

test('a very large folder is cut to the first thousand', { timeout: 60000 }, async t => {
  const root = tempDir(t);
  for (let i = 0; i < 1005; i++) fs.mkdirSync(path.join(root, `d${String(i).padStart(4, '0')}`));
  const result = await listFolders(root);
  assert.equal(result.folders.length, 1000);
  assert.equal(result.truncated, true);
  assert.equal(result.folders[999].name, 'd0999');
});

test('at most five thousand entries are read', async () => {
  let read = 0;
  const io = {
    access: async () => { throw new Error('no'); },
    opendir: async () => (async function* entries() {
      for (;;) { read++; yield { name: `f${read}`, isDirectory: () => false, isSymbolicLink: () => false }; }
    })()
  };
  const result = await listFolders('C:\\big', { io });
  assert.equal(result.truncated, true);
  assert.ok(read <= 5001, `${read} entries`);
});

test('a folder that does not answer times out', async () => {
  const result = await listFolders('\\\\server\\share', { io: { opendir: never, access: never }, limitMs: 30 });
  assert.equal(result.error.code, 'timeout');
  assert.deepEqual(result.folders, []);
});

test('git markers that take too long are unknown, and the slow disk gets only a few requests', async () => {
  let asked = 0;
  const io = { access: () => { asked++; return never(); } };
  const paths = Array.from({ length: 100 }, (_, i) => `C:\\p${i}`);
  assert.deepEqual(await gitMarkers(paths, { io, limitMs: 30 }), paths.map(() => null));
  assert.ok(asked < 10, `${asked} requests`);
});

test('a path is checked without blocking', async t => {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  assert.equal(await folderError(root), null);
  assert.equal((await folderError('')).code, 'invalid');
  assert.equal((await folderError('app')).code, 'invalid');
  assert.equal((await folderError(path.join(root, 'nope'))).code, 'missing');
  assert.equal((await folderError(path.join(root, 'file.txt'))).code, 'not-folder');
  assert.equal((await folderError('\\\\server\\share', { io: { stat: never }, limitMs: 30 })).code, 'timeout');
});
