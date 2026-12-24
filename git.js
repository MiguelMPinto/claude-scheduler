'use strict';
const fs = require('fs');
const path = require('path');
const { withoutRepository } = require('./lib');
const { runProgram } = require('./cli');
const { removeFile } = require('./store');

const GIT_LIMIT_MS = 5 * 60000;
const TOO_SLOW = 'git took too long and was stopped. A hook may be hanging.';

async function git(cwd, args, { input } = {}) {
  try {
    const env = { ...withoutRepository(process.env), GIT_TERMINAL_PROMPT: '0' };
    return (await runProgram('git', args, { cwd, env, input, limitMs: GIT_LIMIT_MS })).stdout.trim();
  } catch (e) {
    const missing = fs.existsSync(cwd) ? 'git was not found' : `the folder ${cwd} does not exist`;
    const reason = e.timedOut ? TOO_SLOW : e.code === 'ENOENT' ? missing : e.stderr?.trim() || e.message;
    throw new Error(`git ${args[0]}: ${reason}`);
  }
}

const linesOf = text => text.split(/\r?\n/).filter(Boolean);
const unique = list => [...new Set(list)];
const real = file => fs.realpathSync.native(file).toLowerCase();

// The same folder for a project, its subfolders and links to it.
const checkoutOf = async dir => real(await git(dir, ['rev-parse', '--show-toplevel']).catch(() => '') || dir);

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

const worktreesOf = async top => (await git(top, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/).map(linesOf);

async function worktreeOf(top, branch) {
  const found = (await worktreesOf(top)).find(lines => lines.includes(`branch refs/heads/${branch}`));
  return found ? path.resolve(found[0].slice('worktree '.length)) : null;
}

const branchExists = async (top, name) => Boolean(name && await git(top, ['branch', '--list', name]));
const branchCommit = (top, name) => git(top, ['rev-parse', `refs/heads/${name}`]);

const READY = 'claude-scheduler-ready';

// If creating a worktree is cut short, files are missing, and they would be committed as deleted.
// Completes it before any agent starts there; the mark tells later that missing files are the agent's work.
async function completeWorktree(top, dir) {
  const gitDir = await git(dir, ['rev-parse', '--absolute-git-dir']);
  // Whoever held this lock is gone: only one run at a time uses this folder.
  removeFile(path.join(gitDir, 'index.lock'));
  if (fs.existsSync(path.join(gitDir, READY))) return;
  const missing = () => git(dir, ['diff', '--name-only', '--diff-filter=D', '--ignore-submodules=all', 'HEAD']);
  if (await missing()) {
    await git(top, ['worktree', 'unlock', dir]).catch(() => { /* it was not locked */ });
    await git(dir, ['reset', '-q']);
    const others = (await git(dir, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(line => !/^ ?D /.test(line));
    if (!others.length) await git(dir, ['checkout-index', '-a']);
    if (others.length || await missing()) throw new Error(`The folder ${dir} was not created completely. Check it, delete it, and run again.`);
  }
  fs.writeFileSync(path.join(gitDir, READY), '');
}

const gitDirOf = dir => git(dir, ['rev-parse', '--absolute-git-dir']);
// A git command that is ended halfway leaves these, and nothing can be committed while they are there.
const unlockIndex = gitDir => ['index.lock', 'HEAD.lock'].forEach(name => removeFile(path.join(gitDir, name)));

// Starts a new branch at "from", if that branch exists, or at the current commit. "base" is the commit
// a new branch started at, or null when the branch already existed. "tip" is the commit of the branch now.
async function prepareWorktree({ top, branch, from, dir, ownedRoot }) {
  await git(top, ['check-ref-format', '--branch', branch]);
  await git(top, ['worktree', 'prune']);
  const ready = async (worktree, isNew) => {
    await completeWorktree(top, worktree);
    const tip = await branchCommit(top, branch);
    return { worktree, base: isNew ? tip : null, tip };
  };
  let existing = await worktreeOf(top, branch);
  fs.mkdirSync(ownedRoot, { recursive: true });
  if (existing && !fs.existsSync(existing)) {
    // Git keeps the entry of a worktree whose creation was cut short, even without its folder.
    await git(top, ['worktree', 'unlock', existing]);
    await git(top, ['worktree', 'prune']);
    existing = null;
  }
  if (existing) {
    // Left behind by an interrupted run of ours: carry on there. Anything else belongs to the user.
    if (real(existing).startsWith(real(ownedRoot) + path.sep)) return ready(existing, false);
    throw new Error(`Branch ${branch} is already checked out in ${existing}`);
  }
  if (await branchExists(top, branch)) {
    await git(top, ['worktree', 'add', dir, branch]);
    return ready(dir, false);
  }
  await git(top, ['worktree', 'add', '-b', branch, dir, await branchExists(top, from) ? `refs/heads/${from}` : 'HEAD']);
  return ready(dir, true);
}

// Removes a branch that never got a commit of its own. Returns whether it did.
async function dropEmptyBranch(top, branch, base) {
  if (!base || await branchCommit(top, branch) !== base) return false;
  await git(top, ['branch', '-D', branch]);
  return true;
}

// What the branch changed since "base".
async function branchStats(top, branch, base) {
  const ref = `refs/heads/${branch}`;
  const lines = (await git(top, ['diff', '--numstat', '--no-renames', '--no-ext-diff', base, ref, '--'])).split('\n').filter(Boolean);
  // Binary files have "-" instead of numbers.
  const total = column => lines.reduce((sum, line) => sum + (Number(line.split('\t')[column]) || 0), 0);
  return {
    files: lines.length, insertions: total(0), deletions: total(1),
    commits: Number(await git(top, ['rev-list', '--count', `${base}..${ref}`]))
  };
}

// What the repository holds before a run, apart from the run's own branch: "refs" by name, and "tips", the
// commits from which everything else can be reached. The latter includes stashes and what only a reflog knows.
async function takeSnapshot(top, branch) {
  const own = `refs/heads/${branch}`;
  const refs = await readRefs(top);
  const heads = (await worktreesOf(top)).filter(lines => !lines.includes(`branch ${own}`)).flatMap(lines => lines.filter(line => line.startsWith('HEAD ')));
  const ownLog = linesOf(await git(top, ['reflog', 'show', '--format=%H', own, '--']).catch(() => ''));
  const logs = linesOf(await git(top, ['rev-list', '--no-walk', '--ignore-missing', '--reflog'])).filter(sha => !ownLog.includes(sha));
  return { refs, tips: unique([...refs].filter(([name]) => name !== own).map(([, sha]) => sha).concat(heads.map(line => line.slice('HEAD '.length)), logs)) };
}

const readRefs = async top => new Map(linesOf(await git(top, ['for-each-ref', '--format=%(refname) %(objectname)'])).map(line => line.split(' ')));

// The newest commits that the branch got since "base" but that were in the repository before the run.
// Everything older that they bring with them can be reached from these.
async function commitsFromBefore(top, branch, base, { tips }) {
  const list = async excluded => linesOf(await git(top, ['rev-list', '--parents', '--ignore-missing', '--stdin'],
    { input: `${[`refs/heads/${branch}`, ...excluded.map(sha => `^${sha}`)].join('\n')}\n` })).map(line => line.split(' '));
  const made = new Set((await list([base, ...tips])).map(([sha]) => sha));
  const older = (await list([base])).filter(([sha]) => !made.has(sha));
  const parents = new Set(older.flatMap(([, ...rest]) => rest));
  return older.map(([sha]) => sha).filter(sha => !parents.has(sha));
}

// The user's branches, tags and stash that are not as they were, by whoever changed them.
async function changedRefs(top, branch, { refs }) {
  const now = await readRefs(top);
  const own = `refs/heads/${branch}`.toLowerCase();
  return unique([...refs.keys(), ...now.keys()]).filter(name => /^refs\/(heads\/|tags\/|stash$)/.test(name) && name.toLowerCase() !== own && refs.get(name) !== now.get(name))
    .map(name => name.replace(/^refs\/heads\//, '').replace(/^refs\/tags\//, 'tag ').replace(/^refs\/stash$/, 'the stash'));
}

// Explicit flags: the user's git settings may hide new files or submodule changes.
const changes = dir => git(dir, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);

async function commitAll(top, dir, branch, message) {
  // Without its link, git would look for a repository in the folders around it.
  const [root, repository] = linesOf(await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']));
  const ours = await git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (real(root) !== real(dir) || real(repository) !== real(ours)) throw new Error('it no longer belongs to the project');
  const current = await git(dir, ['branch', '--show-current']);
  if (current.toLowerCase() !== branch.toLowerCase()) throw new Error(`the agent left it on ${current || 'no branch'} instead of ${branch}`);
  // Git follows a junction as if it were a normal folder, and would commit files from outside the project.
  const tracked = await trackedAs(dir, '120000');
  unlinkLinks(dir, new Set(tracked.map(name => path.join(dir, name))));
  if (!await changes(dir)) return false;
  await git(dir, ['add', '-A']);
  // Changes only in line endings disappear once staged.
  if (!await git(dir, ['diff', '--cached', '--name-only'])) return false;
  await git(dir, ['commit', '-m', message]);
  return true;
}

async function trackedAs(dir, mode) {
  const entries = (await git(dir, ['ls-files', '--stage', '-z'])).split('\0');
  return entries.filter(entry => entry.startsWith(`${mode} `)).map(entry => entry.slice(entry.indexOf('\t') + 1));
}

// Drops links without following them. Agents often link node_modules to the real project, and
// "git worktree remove" would delete the files behind such a junction.
function unlinkLinks(dir, keep = new Set()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      if (!keep.has(file)) fs.unlinkSync(file);
    } else if (entry.isDirectory()) unlinkLinks(file, keep);
  }
}

// The branch stores only a pointer to a nested repository or submodule, not its files. A submodule that is as
// it was in "base" can be downloaded again.
async function innerRepo(dir, base) {
  for (const name of await trackedAs(dir, '160000')) {
    const inner = path.join(dir, name);
    if (!fs.existsSync(inner) || !fs.readdirSync(inner).length) continue;
    if (!base || !fs.existsSync(path.join(inner, '.git'))) return name;
    const recorded = await git(dir, ['rev-parse', '--verify', '--quiet', `${base}:${name}`]).catch(() => '');
    if (!recorded || await git(inner, ['rev-parse', 'HEAD']) !== recorded) return name;
    if (await git(inner, ['rev-list', '-n', '1', '--all', `^${recorded}`, '--not', '--remotes'])) return name;
  }
  return null;
}

async function caseTwins(dir) {
  const names = (await git(dir, ['ls-files', '-z'])).split('\0').filter(Boolean);
  const count = new Map();
  for (const name of names) count.set(name.toLowerCase(), (count.get(name.toLowerCase()) || 0) + 1);
  return names.filter(name => count.get(name.toLowerCase()) > 1);
}

// An error with "leftover" means that everything is in the branch and only the folder could not be deleted.
async function removeWorktree(top, dir, base = null) {
  if (await changes(dir)) {
    const twins = await caseTwins(dir);
    throw new Error(twins.length ? `Windows cannot hold two names that differ only in case: ${twins.join(', ')}` : 'it still has uncommitted changes');
  }
  const inner = await innerRepo(dir, base);
  if (inner) throw new Error(`${inner} is a separate git repository, so its files are not in the branch`);
  // Unregister first: if deleting stops halfway, no later run can mistake the rest for its worktree.
  try {
    fs.unlinkSync(path.join(dir, '.git'));
    await git(top, ['worktree', 'prune']);
    unlinkLinks(dir);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (e) { throw Object.assign(e, { leftover: true }); }
}

module.exports = {
  git, TOO_SLOW, branchExists, checkoutOf, inspectRepo, prepareWorktree, commitAll, gitDirOf, unlockIndex, removeWorktree, dropEmptyBranch, branchStats,
  takeSnapshot, commitsFromBefore, changedRefs
};
