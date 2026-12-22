'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, windowsHide: true, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.trim());
      const reason = error.code === 'ENOENT' ? 'git was not found' : (stderr.trim() || error.message);
      reject(new Error(`git ${args[0]}: ${reason}`));
    });
  });
}

// Throws when dir is not a repository with at least one commit.
async function inspectRepo(dir) {
  let top;
  try {
    top = path.resolve(await git(dir, ['rev-parse', '--show-toplevel']));
    await git(dir, ['rev-parse', '--verify', 'HEAD']);
  } catch (e) {
    throw new Error(`Isolation needs a git repository with at least one commit (${e.message})`);
  }
  return {
    top,
    prefix: await git(dir, ['rev-parse', '--show-prefix']),
    current: await git(dir, ['branch', '--show-current'])
  };
}

async function worktreeOf(top, branch) {
  const blocks = (await git(top, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/);
  const found = blocks.find(block => block.split(/\r?\n/).includes(`branch refs/heads/${branch}`));
  return found ? path.resolve(found.split(/\r?\n/)[0].slice('worktree '.length)) : null;
}

// Starts a new branch at "from", if that branch exists, or at the current commit. "base" is the commit
// a new branch started at, or null when the branch already existed.
async function prepareWorktree({ top, branch, from, dir, ownedRoot }) {
  await git(top, ['check-ref-format', '--branch', branch]);
  await git(top, ['worktree', 'prune']);
  const existing = await worktreeOf(top, branch);
  fs.mkdirSync(ownedRoot, { recursive: true });
  if (existing) {
    // Left behind by an interrupted run of ours: carry on there. Anything else belongs to the user.
    const real = file => fs.realpathSync.native(file).toLowerCase();
    if (real(existing).startsWith(real(ownedRoot) + path.sep)) return { worktree: existing, base: null };
    throw new Error(`Branch ${branch} is already checked out in ${existing}`);
  }
  const exists = async name => Boolean(name && await git(top, ['branch', '--list', name]));
  if (await exists(branch)) {
    await git(top, ['worktree', 'add', dir, branch]);
    return { worktree: dir, base: null };
  }
  await git(top, ['worktree', 'add', '-b', branch, dir, await exists(from) ? `refs/heads/${from}` : 'HEAD']);
  return { worktree: dir, base: await git(dir, ['rev-parse', 'HEAD']) };
}

// Removes a branch that never got a commit of its own. Returns whether it did.
async function dropEmptyBranch(top, branch, base) {
  if (!base || await git(top, ['rev-parse', `refs/heads/${branch}`]) !== base) return false;
  await git(top, ['branch', '-D', branch]);
  return true;
}

// Explicit flags: the user's git settings may hide new files or submodule changes.
const changes = dir => git(dir, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);

async function commitAll(dir, branch, message) {
  const current = await git(dir, ['branch', '--show-current']);
  if (current.toLowerCase() !== branch.toLowerCase()) throw new Error(`the agent left it on ${current || 'no branch'} instead of ${branch}`);
  if (!await changes(dir)) return false;
  await git(dir, ['add', '-A']);
  // Changes only in line endings disappear once staged.
  if (!await git(dir, ['diff', '--cached', '--name-only'])) return false;
  await git(dir, ['commit', '-m', message]);
  return true;
}

// Drops links without following them. Agents often link node_modules to the real project, and
// "git worktree remove" would delete the files behind such a junction.
function unlinkLinks(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fs.unlinkSync(file);
    else if (entry.isDirectory()) unlinkLinks(file);
  }
}

// The branch stores only a pointer to a nested repository or submodule, not its files.
async function innerRepo(dir) {
  const entries = (await git(dir, ['ls-files', '--stage', '-z'])).split('\0');
  return entries.filter(entry => entry.startsWith('160000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1))
    .find(name => fs.existsSync(path.join(dir, name)) && fs.readdirSync(path.join(dir, name)).length > 0);
}

async function removeWorktree(top, dir) {
  if (await changes(dir)) throw new Error('it still has uncommitted changes');
  const inner = await innerRepo(dir);
  if (inner) throw new Error(`${inner} is a separate git repository, so its files are not in the branch`);
  // Unregister first: if deleting stops halfway, no later run can mistake the rest for its worktree.
  fs.rmSync(path.join(dir, '.git'));
  await git(top, ['worktree', 'prune']);
  unlinkLinks(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

module.exports = { inspectRepo, prepareWorktree, commitAll, removeWorktree, dropEmptyBranch };
