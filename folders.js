'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const LIMIT_MS = 8000;
const MARKER_LIMIT_MS = 1500;
const MAX_ENTRIES = 5000;
const MAX_FOLDERS = 1000;
// Node reads disks with four threads. A disk that hangs must not take more requests than that.
const PARALLEL = 4;

const MESSAGES = {
  invalid: 'Use a full path, such as C:\\dev\\my-project.',
  missing: 'This folder does not exist.',
  'not-folder': 'This is a file, not a folder.',
  timeout: 'This folder took too long to answer.',
  denied: 'This folder cannot be read.'
};
const problem = code => ({ code, message: MESSAGES[code] });
const errorCode = e => ({ ENOENT: 'missing', ENOTDIR: 'not-folder', TIMEOUT: 'timeout', ERR_INVALID_ARG_VALUE: 'invalid' })[e.code] || 'denied';

// Node cannot read the hidden attribute, so only names that are usually hidden count as hidden.
const HIDDEN = new Set(['appdata', 'programdata', 'system volume information', 'recovery', 'config.msi']);
const isHidden = name => /^[.$]/.test(name) || HIDDEN.has(name.toLowerCase());

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

function withLimit(promise, ms) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Too slow'), { code: 'TIMEOUT' })), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Checks every item, a few at a time. Items that were not checked in time stay null.
async function checkAll(items, ms, check) {
  const results = items.map(() => null);
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const index = next++;
      const value = await check(items[index]);
      if (!stopped) results[index] = value;
    }
  };
  await withLimit(Promise.all(Array.from({ length: PARALLEL }, worker)), ms).catch(() => {});
  stopped = true;
  return results;
}

// In a worktree or a submodule .git is a file.
function gitMarkers(paths, { io = fs.promises, limitMs = MARKER_LIMIT_MS } = {}) {
  return checkAll(paths, limitMs, dir => io.access(path.join(dir, '.git')).then(() => true, () => false));
}

// The same rule as for a project folder, but never a device path such as \\?\ or \\.\, nor a pipe.
function fullPath(dir) {
  if (/\0/.test(dir) || !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/?.][^\\/]*[\\/]+(?!(?:pipe|mailslot)(?:[\\/]|$))[^\\/]+)/i.test(dir)) return null;
  return path.win32.resolve(dir);
}

function crumbsOf(dir) {
  const { root } = path.win32.parse(dir);
  const crumbs = [{ name: root.replace(/\\$/, ''), path: root }];
  for (const name of dir.slice(root.length).split('\\').filter(Boolean)) {
    crumbs.push({ name, path: path.win32.join(crumbs.at(-1).path, name) });
  }
  return crumbs;
}

// fsutil only names the drives, so a disconnected one cannot hang the list. Its text is translated.
function listDrives() {
  const fsutil = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'fsutil.exe');
  return new Promise((resolve, reject) => {
    execFile(fsutil, ['fsinfo', 'drives'], { encoding: 'latin1', windowsHide: true, timeout: LIMIT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout.match(/[A-Z]:\\/g) || [])));
  });
}

async function readEntries(dir, io) {
  const entries = [];
  for await (const entry of await io.opendir(dir, { bufferSize: 256 })) {
    if (entries.length === MAX_ENTRIES) return { entries, truncated: true };
    entries.push(entry);
  }
  return { entries, truncated: false };
}

// Opening a link shows that it leads to a folder that exists and can be read.
const opens = io => dir => io.opendir(dir).then(async found => { await found.close(); return true; }).catch(() => false);

async function readFolders(dir, { io, limitMs }) {
  const { entries, truncated } = await withLimit(readEntries(dir, io), limitMs);
  const at = name => path.win32.join(dir, name);
  const links = entries.filter(entry => entry.isSymbolicLink()).map(entry => entry.name);
  const working = await checkAll(links.map(at), MARKER_LIMIT_MS, opens(io));
  const linked = new Set(links.filter((name, index) => working[index]));
  const all = entries.filter(entry => entry.isDirectory() || linked.has(entry.name)).map(entry => entry.name).sort(byName);
  const names = all.slice(0, MAX_FOLDERS);
  const [self, ...git] = await gitMarkers([dir, ...names.map(at)], { io });
  return {
    self: { git: self },
    folders: names.map((name, index) => ({ name, path: at(name), git: git[index], hidden: isHidden(name), link: linked.has(name) })),
    truncated: truncated || all.length > names.length
  };
}

// Folder names only, never file names. Never throws: the page shows the error and keeps its place.
async function listFolders(input, { io = fs.promises, limitMs = LIMIT_MS } = {}) {
  const result = { path: input, parent: null, crumbs: [], self: { git: false }, folders: [], truncated: false, error: null };
  try {
    if (!input) {
      const drives = await listDrives();
      return { ...result, folders: drives.map(drive => ({ name: drive.slice(0, 2), path: drive, git: null, hidden: false, link: false })) };
    }
    const dir = fullPath(input);
    if (!dir) return { ...result, parent: '', error: problem('invalid') };
    result.path = dir;
    result.crumbs = crumbsOf(dir);
    result.parent = result.crumbs.at(-2)?.path ?? '';
    return { ...result, ...await readFolders(dir, { io, limitMs }) };
  } catch (e) {
    return { ...result, error: problem(errorCode(e)) };
  }
}

async function folderError(input, { io = fs.promises, limitMs = LIMIT_MS } = {}) {
  const dir = fullPath(input);
  if (!dir) return problem('invalid');
  try {
    const stat = await withLimit(io.stat(dir), limitMs);
    return stat.isDirectory() ? null : problem('not-folder');
  } catch (e) { return problem(errorCode(e)); }
}

module.exports = { listFolders, folderError, gitMarkers };
