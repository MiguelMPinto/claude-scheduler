'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { TOOLS, projectDirError, branchError, withoutRepository, cut } = require('./lib');
const { defaultWorktreesDir } = require('./store');
const { TOO_SLOW, inspectRepo, removeWorktree } = require('./git');
const { runProgram } = require('./cli');

const GH_LIMIT_MS = 60000;
const PUSH_LIMIT_MS = 10 * 60000;
const PUSH_RETRIES_MS = [30000, 120000];
const GIT_LIMIT_MS = 5 * 60000;
const MAX_TEXT = 20 * 1024 * 1024;
const NEW_CHECKS_MS = 3 * 60000;
const OUR_SUBJECT = /^Automated (changes \(|run: )/;
const INTRO = 'An unattended AI run made these changes. Review them before merging; nothing is merged automatically.';

const MESSAGES = {
  secrets: 'These files may contain secrets.',
  workflows: 'The run changed GitHub workflow files.',
  incomplete: 'Some files could not be saved to the branch.',
  'no-remote': 'The project has no GitHub remote.',
  'gh-missing': 'GitHub CLI (gh) is not installed.',
  'gh-signed-out': 'GitHub CLI is signed out. Run: gh auth login',
  'no-access': 'You cannot write to this repository, or it does not exist.',
  archived: 'The repository is archived.',
  'protected-branch': 'This branch must not be pushed by the scheduler.',
  'rate-limit': "GitHub's rate limit was reached. Try again later.",
  'push-rejected': 'GitHub has newer commits on this branch. Nothing was overwritten.',
  network: 'GitHub could not be reached.'
};
const NOT_SENT = {
  status: 'failed', reason: null, message: null, files: [], repo: null, branch: '', base: null, commit: null,
  prNumber: null, prUrl: null, hasWorkflows: false, at: null
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const linesOf = text => text.split(/\r?\n/).filter(Boolean);
const unique = list => [...new Set(list)];

// The reason why something was not sent. Everything else that is thrown is a bug or a broken project.
class Stop extends Error {
  constructor(status, reason, { message = MESSAGES[reason], files = [] } = {}) {
    super(message);
    Object.assign(this, { status, reason, files });
  }
}

// No program may wait for an answer that nobody can give.
const quiet = env => ({
  ...withoutRepository(env), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com', GIT_NO_REPLACE_OBJECTS: '1'
});

const gitIn = (cwd, env) => async (args, { input, limitMs = GIT_LIMIT_MS, maxBuffer } = {}) => {
  try {
    return (await runProgram('git', ['-c', 'core.quotePath=false', '-c', 'log.showRoot=true', ...args], { cwd, env: quiet(env), input, limitMs, maxBuffer })).stdout.trim();
  } catch (e) {
    throw e.timedOut ? Object.assign(e, { message: TOO_SLOW }) : e;
  }
};

function ghWith(env) {
  const file = env.CLAUDE_SCHEDULER_GH || 'gh';
  const isScript = path.extname(file).toLowerCase() === '.js';
  return async (args, input) => (await runProgram(isScript ? process.execPath : file, isScript ? [file, ...args] : args,
    { cwd: os.tmpdir(), env: quiet(env), input, limitMs: GH_LIMIT_MS })).stdout;
}

const NETWORK = /could not resolve (host|proxy)|error connecting|failed to connect|couldn't connect|connection (was )?(reset|refused|timed out|closed)|timed out|timeout|no such host|network is unreachable|TLS handshake|unexpected EOF|HTTP 5\d\d|error: 5\d\d/i;
const RATE_LIMIT = /rate limit/i;
const SIGNED_OUT = /gh auth login|HTTP 401|bad credentials/i;
const NO_ACCESS = /could not resolve to a repository|HTTP 40[34]|repository not found|permission to .* denied|error: 403/i;

// The first line that says something, without a password that may be part of an address.
function firstLine(error) {
  const lines = linesOf(error.stderr || error.message).map(line => line.trim())
    .filter(line => line && !/^(To |hint:|remote:$|error: failed to push some refs)/.test(line));
  return cut((lines[0] || error.message).replace(/\/\/[^/\s@]+@/g, '//'), 300);
}

function commonProblem(error) {
  const text = error.stderr || '';
  if (RATE_LIMIT.test(text)) return new Stop('failed', 'rate-limit');
  if (NETWORK.test(text)) return new Stop('failed', 'network');
  if (NO_ACCESS.test(text)) return new Stop('failed', 'no-access');
  return null;
}

function ghProblem(error) {
  if (error.code === 'ENOENT') return new Stop('unavailable', 'gh-missing');
  if (error.timedOut) return new Stop('failed', 'network');
  if (SIGNED_OUT.test(error.stderr || '')) return new Stop('unavailable', 'gh-signed-out');
  return commonProblem(error);
}

function pushProblem(error) {
  if (/\[rejected\]/.test(error.stderr || '')) return new Stop('failed', 'push-rejected');
  return commonProblem(error) || pushFailed(firstLine(error));
}

// Talks to GitHub through git. Only network problems are tried again.
async function withRetries(delays, action) {
  for (const delay of [...delays, null]) {
    try { return await action(); } catch (e) {
      const problem = pushProblem(e);
      if (problem.reason !== 'network' || delay === null) throw problem;
      await sleep(delay);
    }
  }
}
const pushFailed = text => new Stop('failed', 'push-failed', { message: `The push failed: ${text}` });

const ADDRESS = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com(?::443)?\/|(?:ssh:\/\/)?git@github\.com(?::22)?[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;
function repoOf(url) {
  const match = ADDRESS.exec(url || '');
  return match && `${match[1]}/${match[2]}`;
}

// The remote to send to, and its name on GitHub.
async function findRemote(git) {
  const names = linesOf(await git(['remote']));
  const remote = names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : null;
  if (!remote) throw new Stop('unavailable', 'no-remote');
  // The address as written comes first: the user's git settings may replace it by another one.
  const written = await git(['config', '--get', `remote.${remote}.url`]).catch(() => '');
  const repo = repoOf(written) || repoOf(await git(['remote', 'get-url', remote]).catch(() => ''));
  if (!repo) throw new Stop('unavailable', 'no-remote');
  return { remote, repo };
}

// The name on GitHub, or null for a project that is not there.
const projectRepo = (dir, env) => findRemote(gitIn(dir, env)).then(({ repo }) => repo, () => null);

// Git settings can send a push somewhere else than the repository that was checked. Unknown addresses are
// refused, except a name from the user's SSH settings in front of the same repository.
const SSH_ALIAS = /^(?:ssh:\/\/)?(?:[^@/]+@)?(?:[^./:\\]{2,}|ssh\.github\.com(?::443)?)[:/](.+?)(?:\.git)?\/?$/i;
async function pushesElsewhere(git, remote, repo) {
  const known = await git(['remote', 'get-url', remote]);
  const same = url => (repoOf(url) || SSH_ALIAS.exec(url)?.[1] || '').toLowerCase() === repo.toLowerCase();
  if (repoOf(known) && !same(known)) return true;
  return linesOf(await git(['remote', 'get-url', '--push', '--all', remote])).some(url => url !== known && !same(url));
}

async function readRepo(gh, repo) {
  let info;
  try {
    info = JSON.parse(await gh(['repo', 'view', repo, '--json', 'nameWithOwner,defaultBranchRef,visibility,viewerPermission,isArchived']));
  } catch (e) {
    throw ghProblem(e) || new Stop('failed', 'network', { message: `${MESSAGES.network} ${firstLine(e)}` });
  }
  const found = { repo: info.nameWithOwner, public: info.visibility === 'PUBLIC', defaultBranch: info.defaultBranchRef?.name || '' };
  if (info.isArchived) throw Object.assign(new Stop('failed', 'archived'), { found });
  if (!['ADMIN', 'MAINTAIN', 'WRITE'].includes(info.viewerPermission)) throw Object.assign(new Stop('failed', 'no-access'), { found });
  return found;
}

const isWorkflow = file => /^\.github\/workflows\/.+\.ya?ml$/i.test(file);
function hasWorkflowFiles(top) {
  try { return fs.readdirSync(path.join(top, '.github', 'workflows')).some(name => isWorkflow(`.github/workflows/${name}`)); } catch { return false; }
}

async function inspectProject(dir, { env = process.env } = {}) {
  const project = { path: dir, error: projectDirError(dir), git: false, branch: '', workflows: false };
  const unavailable = (reason, message = MESSAGES[reason], found = {}) => ({ available: false, reason, message, repo: null, public: null, defaultBranch: null, ...found });
  const none = { ...project, github: unavailable('no-remote') };
  if (project.error) return none;
  const git = gitIn(dir, env);
  let top;
  try { top = path.resolve(await git(['rev-parse', '--show-toplevel'])); } catch { return none; }
  const known = { ...project, git: true, branch: await git(['branch', '--show-current']).catch(() => ''), workflows: hasWorkflowFiles(top) };
  let repo = null;
  try {
    ({ repo } = await findRemote(git));
    return { ...known, github: { available: true, reason: null, message: null, ...await readRepo(ghWith(env), repo) } };
  } catch (e) {
    return { ...known, github: unavailable(e.reason || 'network', e.message, { repo, ...e.found }) };
  }
}

// ---- What a push would make public ----

// Gets commits without changing any branch, tag or remote reference of the user.
const fetchCommits = (git, remote, commits) => git(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
  'fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', remote, ...commits]);

// The commits GitHub already has. Asked now: the local copy of the remote branches can be out of date,
// or belong to another repository.
async function commitsOnGitHub(git, remote, branches, retryDelaysMs) {
  const lines = linesOf(await withRetries(retryDelaysMs, () => git(['ls-remote', remote, 'HEAD', 'refs/heads/*']))).map(line => line.split('\t'));
  const heads = unique(lines.map(([sha]) => sha));
  if (!heads.length) return [];
  const here = async () => linesOf(await git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${heads.join('\n')}\n` }))
    .filter(line => line.endsWith(' commit')).map(line => line.split(' ')[0]);
  const known = await here();
  // Work that was merged on GitHub since the user's last fetch would otherwise look unpublished.
  const wanted = ['HEAD', ...branches.map(name => `refs/heads/${name}`)];
  const missing = unique(lines.filter(([sha, ref]) => wanted.includes(ref) && !known.includes(sha)).map(([sha]) => sha));
  if (!missing.length) return known;
  try { await withRetries(retryDelaysMs, () => fetchCommits(git, remote, missing)); } catch (e) {
    if (e.reason === 'network') throw e;
    return known; // then the user is asked about more commits than needed, which is safe
  }
  return here();
}

const isCommit = (git, name) => git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).then(Boolean, () => false);

// Runs of older versions did not record where they started.
const startOf = async (git, commit, base) => (base && await isCommit(git, base) ? base : git(['merge-base', commit, 'HEAD']).catch(() => ''));

// Commits the run did not make: those it started from, those that were already there in any form, and those
// of any other branch the agent merged.
async function foreignCommits(git, { branch, commit, base, existing, published }) {
  const start = await startOf(git, commit, base);
  const refs = linesOf(await git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes']))
    .map(line => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)])
    .filter(([, ref]) => ref.replace(/^refs\/(heads|remotes\/[^/]+)\//, '') !== branch);
  const count = async excluded => Number(await git(['rev-list', '--count', '--ignore-missing', '--stdin'], { input: revisions(commit, excluded) }));
  return await count(published) - await count([...published, ...(start ? [start] : []), ...existing, ...refs.map(([sha]) => sha)]);
}
const revisions = (commit, excluded) => `${[commit, ...excluded.map(sha => `^${sha}`)].join('\n')}\n`;

const SECRET_NAME = /^(\.env(?!.*\.(example|sample|template)$).*|.*\.(pem|key|pfx|p12|ppk|kdbx)|id_(rsa|ed25519).*|credentials\.json|settings\.local\.json)$/i;
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY|\bghp_[A-Za-z0-9]{20}|\bgithub_pat_\w{20}|\bAKIA[0-9A-Z]{16}\b|\bsk-ant-[\w-]{10}|\bsk-proj-[\w-]{10}|\bxox[a-z]-[\w-]{10}|\bAIza[\w-]{30}/;

// Every commit counts, not only the final state: a file that was added and removed is still published.
const LOG = ['log', '--stdin', '--format=', '-c', '--no-renames', '--no-relative', '--no-color', '--no-show-signature', '--submodule=short'];

async function changedFiles(git, input, ...options) {
  return unique((await git([...LOG, '--name-only', '-z', ...options], { input })).split(/[\0\n]/).filter(Boolean));
}

// The files with an added line that looks like a secret. Reads git's text output, one "diff" block per file.
function filesWithSecrets(patch) {
  const found = new Set();
  let file = '';
  let inHeader = false;
  // UTF-16 text has a zero byte in every character.
  for (const line of patch.replaceAll('\0', '').split('\n')) {
    if (line.startsWith('diff ')) inHeader = true;
    else if (line.startsWith('@@')) inHeader = false;
    else if (inHeader) file = line.startsWith('+++ ') ? line.slice(4).replace(/^"?b\//, '').replace(/["\t\r]*$/, '') : file;
    else if (/^ *\+/.test(line) && SECRET_TEXT.test(line)) found.add(file);
  }
  return [...found];
}

async function findSecrets(git, input) {
  const names = (await changedFiles(git, input, '--diff-filter=d')).filter(file => SECRET_NAME.test(path.posix.basename(file)));
  let patch;
  try {
    patch = await git([...LOG, '-p', '-U0', '--text', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'], { input, maxBuffer: MAX_TEXT });
  } catch (e) {
    if (e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e;
    return { files: names, message: 'Too large to check for secrets.' };
  }
  const files = unique([...names, ...filesWithSecrets(patch)]);
  const inMessage = SECRET_TEXT.test(await git(['log', '--stdin', '--no-show-signature', '--format=%B'], { input }));
  return { files, message: !files.length && inMessage ? 'A commit message may contain a secret.' : undefined };
}

// Throws the first thing that needs the user's confirmation and does not have it.
async function askFirst(git, { run: { branch, base, baseBranch, existing }, commit, remote, allow, retryDelaysMs }) {
  const published = await commitsOnGitHub(git, remote, [branch, baseBranch], retryDelaysMs);
  const foreign = await foreignCommits(git, { branch, commit, base, existing: existing || [], published });
  if (foreign > 0 && !allow.includes('unpushed-commits')) {
    throw new Stop('blocked', 'unpushed-commits', { message: `The branch includes ${foreign} of your own commits that are not on GitHub yet.` });
  }
  const input = revisions(commit, published);
  // Older versions wrote the name of the task in the commit message.
  const named = linesOf(await git(['log', '--stdin', '--no-show-signature', '--format=%s'], { input })).find(line => line.startsWith('Automated run: '));
  if (named && !allow.includes('task-name')) {
    throw new Stop('blocked', 'task-name', { message: `A commit message shows the name of the task: “${named.slice('Automated run: '.length)}”.` });
  }
  const secrets = await findSecrets(git, input);
  if ((secrets.files.length || secrets.message) && !allow.includes('secrets')) throw new Stop('blocked', 'secrets', secrets);
  const workflows = (await changedFiles(git, input)).filter(file => /^\.github\/workflows\//i.test(file));
  if (workflows.length && !allow.includes('workflows')) throw new Stop('blocked', 'workflows', { files: workflows });
}

// ---- Sending ----

// Never forced. The user's hooks run: Git LFS needs them, and one may be a secret scanner.
const push = (git, remote, commit, branch, retryDelaysMs, limitMs = PUSH_LIMIT_MS) => withRetries(retryDelaysMs, () => git(
  ['push', '--no-follow-tags', '--recurse-submodules=no', remote, `${commit}:refs/heads/${branch}`], { limitMs }));

// One line, without invisible characters, and without notifying the people it mentions.
const plainTitle = text => cut(text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim(), 100).replace(/@(?=\w)/g, '@\u200b');

async function openPullRequest(gh, { repo, branch, base, title, body }) {
  try {
    const open = JSON.parse(await gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number,url,isCrossRepository,headRefName']));
    // A fork can have a branch with the same name.
    const ours = open.find(pr => pr.isCrossRepository === false && pr.headRefName === branch);
    if (ours) return { prNumber: ours.number, prUrl: ours.url, isNew: false };
    const opened = (text, isNew) => {
      const url = /https:\/\/\S+\/pull\/(\d+)/.exec(text);
      return url && { prNumber: Number(url[1]), prUrl: url[0], isNew };
    };
    const args = ['pr', 'create', '-R', repo, '--head', branch, '--base', base, `--title=${title}`, '--body-file', '-'];
    const pr = await gh(args, body).then(text => opened(text, true), e => {
      const existing = /already exists/.test(e.stderr) && opened(e.stderr, false);
      if (!existing) throw e;
      return existing;
    });
    if (!pr) throw new Error('gh did not answer with an address');
    return pr;
  } catch (e) {
    throw new Stop('failed', 'pr-failed', { message: `The branch was pushed, but the pull request could not be opened: ${firstLine(e)}` });
  }
}

function pullRequestBody(run) {
  const minutes = Math.round((new Date(run.finishedAt) - new Date(run.startedAt)) / 60000);
  const cells = [TOOLS[run.tool]?.label, run.model, run.effort, minutes >= 0 ? `${Math.max(1, minutes)} min` : null, run.files, run.commits];
  return [
    INTRO, '', '| Tool | Model | Effort | Duration | Files | Commits |', '| --- | --- | --- | --- | --- | --- |',
    `| ${cells.map(value => (value === 0 ? 0 : value || '-')).join(' | ')} |`, ''
  ].join('\n');
}

async function pullRequestTitle(git, run, commit, start) {
  const subjects = linesOf(await git(['log', '--stdin', '--reverse', '--no-show-signature', '--format=%s'], { input: revisions(commit, start ? [start] : []) }));
  const own = subjects.find(subject => !OUR_SUBJECT.test(subject));
  const p = n => String(n).padStart(2, '0');
  const at = new Date(run.startedAt);
  return own ? plainTitle(own) : `Automated changes, ${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}:${p(at.getMinutes())}`;
}

// Sends the branch of a finished run and opens a pull request, or says why not. Never merges, never throws.
// "allow" is what the user confirmed, for the commit they saw. "automatic" means that nobody asked for it now.
async function publishRun({ task, run, allow = [], commit: seen = null, automatic = false, env = process.env, log = () => {}, retryDelaysMs = PUSH_RETRIES_MS, pushLimitMs }) {
  const result = { ...NOT_SENT, files: [], branch: run.branch, at: new Date().toISOString() };
  try {
    if (run.incomplete) throw new Stop('blocked', 'incomplete');
    const problem = projectDirError(task.projectDir);
    if (problem) throw pushFailed(problem);
    // The agent can change the remote, because a worktree shares the settings of the project.
    if (automatic && !run.repo) throw new Stop('unavailable', 'no-remote');
    const git = gitIn(task.projectDir, env);
    const { remote, repo } = await findRemote(git);
    result.repo = repo;
    if (run.repo && run.repo.toLowerCase() !== repo.toLowerCase()) {
      throw new Stop('failed', 'remote-changed', { message: `The project points to ${repo} now, but to ${run.repo} when the run started. Nothing was sent.` });
    }
    if (await pushesElsewhere(git, remote, repo)) throw pushFailed('the remote has another address for pushing');
    const { branch } = run;
    const open = await git(['branch', '--show-current']);
    if (branchError(branch) || branch.toLowerCase() === open.toLowerCase()) throw new Stop('failed', 'protected-branch');
    if (!await isCommit(git, `refs/heads/${branch}`)) throw pushFailed(`the branch ${branch} no longer exists`);
    // Everything below is about this commit, even if the branch moves meanwhile.
    const commit = await git(['rev-parse', `refs/heads/${branch}`]);
    result.commit = commit;
    await askFirst(git, { run, commit, remote, allow: seen && seen !== commit ? [] : allow, retryDelaysMs });

    const gh = ghWith(env);
    const { repo: name, defaultBranch } = await readRepo(gh, repo);
    result.repo = name;
    if (branch.toLowerCase() === defaultBranch.toLowerCase()) throw new Stop('failed', 'protected-branch');
    const onRemote = run.baseBranch && run.baseBranch !== branch
      && await git(['ls-remote', '--heads', remote, `refs/heads/${run.baseBranch}`]).catch(() => '');
    result.base = onRemote ? run.baseBranch : defaultBranch;
    result.hasWorkflows = linesOf(await git(['ls-tree', '-r', '--name-only', '--full-tree', commit, '--', '.github/workflows'])).some(isWorkflow);
    const title = await pullRequestTitle(git, run, commit, await startOf(git, commit, run.base));

    await push(git, remote, commit, branch, retryDelaysMs, pushLimitMs);
    const { isNew, ...pr } = await openPullRequest(gh, { repo: name, branch, base: result.base, title, body: pullRequestBody(run) });
    log(`GitHub: pull request ${isNew ? 'opened' : 'updated'}: ${pr.prUrl}`);
    return { ...result, ...pr, status: 'published' };
  } catch (e) {
    const stop = e instanceof Stop ? e : pushFailed(firstLine(e));
    log(`GitHub: ${stop.message}`);
    return { ...result, status: stop.status, reason: stop.reason, message: stop.message, files: stop.files };
  }
}

// ---- Checks ----

const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];

const PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
const RUNNING = ['PENDING', 'EXPECTED'];

// Workflow runs are CheckRun (status, conclusion); older integrations are StatusContext (state).
const outcomeOf = check => ('state' in check ? check.state : check.status === 'COMPLETED' ? check.conclusion : 'PENDING');

// GitHub also lists the earlier runs of a check that was run again.
function newestOnly(checks) {
  const nameOf = check => [check.workflowName, check.name || check.context].join('/');
  const startOf = check => (RUNNING.includes(outcomeOf(check)) ? Infinity : Date.parse(check.startedAt) || 0);
  return checks.filter(check => !checks.some(other => nameOf(other) === nameOf(check) && startOf(other) > startOf(check)));
}

async function readChecks(publish, { env = process.env } = {}) {
  const checks = { state: 'unknown', failed: [], total: 0, prState: null, superseded: false, message: null, readAt: new Date().toISOString() };
  try {
    const pr = JSON.parse(await ghWith(env)(['pr', 'view', String(publish.prNumber), '-R', publish.repo, '--json', 'state,headRefOid,statusCheckRollup']));
    const all = newestOnly(pr.statusCheckRollup || []);
    const outcomes = all.map(outcomeOf);
    const failed = all.filter((check, i) => FAILED.includes(outcomes[i])).map(check => check.name || check.context);
    const starting = !all.length && publish.hasWorkflows && Math.abs(Date.now() - new Date(publish.at)) < NEW_CHECKS_MS;
    const state = failed.length ? 'failed'
      : starting || outcomes.some(outcome => RUNNING.includes(outcome)) ? 'pending'
        : !outcomes.every(outcome => PASSED.includes(outcome)) ? 'unknown'
          : outcomes.includes('SUCCESS') ? 'passed' : 'none';
    const message = state === 'unknown' ? 'GitHub reported a result that the scheduler does not know.' : null;
    return { ...checks, state, message, failed, total: all.length, prState: pr.state.toLowerCase(), superseded: pr.headRefOid !== publish.commit };
  } catch (e) {
    return { ...checks, message: ghProblem(e)?.message || firstLine(e) };
  }
}

// ---- A first workflow for a project without checks ----

const UNKNOWN_PROJECT = 'The scheduler cannot tell how to test this project. Add a workflow by hand.';
const WORKFLOW_FILE = '.github/workflows/tests.yml';

function testSteps(dir, prefix) {
  const has = name => fs.existsSync(path.join(dir, name));
  const folder = prefix.replace(/\/$/, '');
  let script = '';
  try { script = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts?.test || ''; } catch { /* no usable package.json */ }
  if (has('package-lock.json') && script && !script.includes('no test specified')) {
    return ['Node.js tests', [
      '- uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0', '  with:', '    node-version: lts/*', '    cache: npm',
      ...(folder ? [`    cache-dependency-path: ${JSON.stringify(`${folder}/package-lock.json`)}`] : []), '- run: npm ci', '- run: npm test'
    ]];
  }
  if ((has('requirements.txt') || has('pyproject.toml')) && has('tests')) {
    return ['Python tests', [
      '- uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0', '  with:', '    python-version: "3.x"',
      `- run: python -m pip install pytest ${has('requirements.txt') ? '-r requirements.txt' : '.'}`, '- run: python -m pytest'
    ]];
  }
  return null;
}

function renderWorkflow(dir, prefix, defaultBranch) {
  const found = testSteps(dir, prefix);
  if (!found) return null;
  const [name, steps] = found;
  const content = [
    'name: Tests', 'on:', '  pull_request:', '  push:', `    branches: [${JSON.stringify(defaultBranch)}]`,
    'permissions:', '  contents: read', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    timeout-minutes: 15',
    ...(prefix ? ['    defaults:', '      run:', `        working-directory: ${JSON.stringify(prefix.replace(/\/$/, ''))}`] : []),
    '    steps:',
    ...['- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1', '  with:', '    persist-credentials: false', ...steps].map(line => `      ${line}`), ''
  ].join('\n');
  return { name, file: WORKFLOW_FILE, content };
}

async function workflowProposal(dir) {
  const none = (reason, exists = false) => ({ exists, proposal: null, reason });
  const problem = projectDirError(dir);
  if (problem) return none(problem);
  const git = gitIn(dir, process.env);
  let top;
  try { top = path.resolve(await git(['rev-parse', '--show-toplevel'])); } catch { return none('The project is not a git repository.'); }
  if (hasWorkflowFiles(top)) return none(null, true);
  const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => 'origin/main');
  const proposal = renderWorkflow(dir, await git(['rev-parse', '--show-prefix']), head.slice('origin/'.length));
  return proposal ? { exists: false, proposal, reason: null } : none(UNKNOWN_PROJECT);
}

// Opens a pull request with the workflow, from a worktree of its own. The project folder is not touched.
// "content" is the workflow that the user saw. The one for the files on GitHub can be another one.
async function proposeWorkflow(dir, { env = process.env, worktreesDir = defaultWorktreesDir(), content } = {}) {
  const problem = projectDirError(dir);
  if (problem) throw new Error(problem);
  const { top, prefix } = await inspectRepo(dir);
  const git = gitIn(top, env);
  const { remote, repo: address } = await findRemote(git);
  if (await pushesElsewhere(git, remote, address)) throw new Error('The remote has another address for pushing.');
  const gh = ghWith(env);
  const { repo, defaultBranch } = await readRepo(gh, address);
  const from = (await withRetries([], () => git(['ls-remote', '--heads', remote, `refs/heads/${defaultBranch}`]))).split('\t')[0];
  if (!from) throw new Error('The repository on GitHub has no commits yet.');
  if (!await isCommit(git, from)) await fetchCommits(git, remote, [from]);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
  const tree = path.join(worktreesDir, `checks-${stamp}`);
  let committed = false;
  fs.mkdirSync(worktreesDir, { recursive: true });
  // Without a branch here: only GitHub needs one.
  await git(['worktree', 'add', '--detach', tree, from]);
  try {
    if (hasWorkflowFiles(tree)) throw new Error('The project already has workflows on GitHub.');
    const proposal = renderWorkflow(path.join(tree, prefix), prefix, defaultBranch);
    if (!proposal) throw new Error(UNKNOWN_PROJECT);
    if (content !== undefined && content !== proposal.content) {
      throw Object.assign(new Error('The files on GitHub need another workflow than the one shown. This is the new one.'), { status: 409, proposal });
    }
    // The same proposal always has the same start of the name, so an open one is found again.
    const name = `auto/add-checks-${createHash('sha1').update(proposal.content).digest('hex').slice(0, 8)}-`;
    const open = JSON.parse(await gh(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '200', '--json', 'number,url,isCrossRepository,headRefName']));
    const same = open.find(pr => pr.isCrossRepository === false && pr.headRefName.startsWith(name));
    if (same) return { prUrl: same.url };

    fs.mkdirSync(path.dirname(path.join(tree, WORKFLOW_FILE)), { recursive: true });
    fs.writeFileSync(path.join(tree, WORKFLOW_FILE), proposal.content);
    const inTree = gitIn(tree, env);
    const title = 'Add a workflow that runs the tests';
    await inTree(['add', '--', WORKFLOW_FILE]);
    await inTree(['commit', '-m', title]);
    committed = true;
    const branch = name + stamp;
    await push(git, remote, await inTree(['rev-parse', 'HEAD']), branch, []);
    const body = "Runs the project's tests on every pull request, so that the work of scheduled runs can be checked. Nothing is merged automatically.\n";
    try {
      return { prUrl: (await openPullRequest(gh, { repo, branch, base: defaultBranch, title, body })).prUrl };
    } catch (e) {
      const removed = await git(['push', '--delete', remote, `refs/heads/${branch}`], { limitMs: PUSH_LIMIT_MS }).then(() => true, () => false);
      throw removed ? new Error(e.message.replace('The branch was pushed, but the', 'The')) : e;
    }
  } finally {
    // The folder holds nothing but this file, which is either in the pull request or can be made again.
    if (!committed) await gitIn(tree, env)(['reset', '-q', '--hard', from]).catch(() => {});
    await removeWorktree(top, tree).catch(e => console.error(`Worktree kept at ${tree}: ${e.message}`));
  }
}

module.exports = { NOT_SENT, projectRepo, inspectProject, publishRun, readChecks, workflowProposal, proposeWorkflow };
