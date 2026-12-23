'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { inspectProject, publishRun, readChecks, workflowProposal, proposeWorkflow } = require('../github');
const { sandbox } = require('./helpers/sandbox');

const BRANCH = 'auto/task-1';

// A project on "GitHub" and a finished run with one commit of the agent in its own branch.
function setup(t, { files = { 'new.txt': 'hello\n' }, subject = 'Fix the login page', gh = {}, remote = true } = {}) {
  const s = sandbox(t);
  const hub = remote ? s.github(gh) : null;
  const base = s.git('rev-parse', 'HEAD');
  const commit = (branch, changes, message) => {
    s.git('checkout', '-q', ...(s.git('branch', '--list', branch) ? [branch] : ['-b', branch]));
    for (const [name, text] of Object.entries(changes)) {
      const file = path.join(s.repo, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (text === null) fs.rmSync(file);
      else fs.writeFileSync(file, text);
    }
    s.git('add', '-A', '-f');
    s.git('commit', '-qm', message);
    s.git('checkout', '-q', 'main');
  };
  commit(BRANCH, files, subject);
  const run = {
    startedAt: new Date(2026, 11, 22, 5, 0).toISOString(), finishedAt: new Date(2026, 11, 22, 5, 12).toISOString(), ok: true,
    tool: 'claude', model: 'sonnet', effort: 'high', branch: BRANCH, base, baseBranch: 'main', files: 1, commits: 1, warning: null,
    summary: 'PRIVATE SUMMARY', logFile: 'private.log'
  };
  const lines = [];
  const publish = ({ run: changes, task, ...options } = {}) => publishRun({
    task: s.task({ name: 'PRIVATE NAME', prompt: 'PRIVATE PROMPT', ...task }), run: { ...run, ...changes }, env: s.env, log: line => lines.push(line), ...options
  });
  return { ...s, hub, base, commit, run, publish, lines };
}
const outcome = ({ status, reason }) => [status, reason];

describe('github', { concurrency: 4 }, () => {
test('publishRun: pushes only the branch of the run and opens a pull request', async t => {
  const s = setup(t);
  s.git('tag', '-a', 'v1', '-m', 'x', BRANCH);
  s.git('config', 'push.followTags', 'true');
  const publish = await s.publish();
  const { at, ...rest } = publish;
  assert.ok(new Date(at) > 0);
  assert.deepEqual(rest, {
    status: 'published', reason: null, message: null, files: [], repo: 'test/repo', branch: BRANCH, base: 'main',
    commit: s.git('rev-parse', BRANCH), prNumber: 12, prUrl: 'https://github.com/test/repo/pull/12', hasWorkflows: false
  });
  assert.deepEqual(s.hub.git('for-each-ref', '--format=%(refname)').split('\n'), [`refs/heads/${BRANCH}`, 'refs/heads/main']);
  assert.equal(s.hub.git('rev-parse', 'main'), s.base);
  assert.deepEqual(s.lines, ['GitHub: pull request opened: https://github.com/test/repo/pull/12']);
});

test('publishRun: the title and the text say nothing private, and nothing is merged or forced', async t => {
  const s = setup(t);
  await s.publish();
  const calls = s.hub.calls();
  const { args, input } = calls.find(call => call.args[1] === 'create');
  assert.ok(args.includes('--title=Fix the login page'));
  assert.equal(input, [
    'An unattended AI run made these changes. Review them before merging; nothing is merged automatically.', '',
    '| Tool | Model | Effort | Duration | Files | Commits |', '| --- | --- | --- | --- | --- | --- |', '| Claude Code | sonnet | high | 12 min | 1 | 1 |', ''
  ].join('\n'));
  const everything = JSON.stringify(calls);
  assert.ok(!/PRIVATE|private|force/.test(everything) && !everything.includes(JSON.stringify(s.repo).slice(1, -1)));
  assert.ok(!calls.some(call => call.args.includes('merge') || call.args.includes('--auto')));
  const source = fs.readFileSync(path.join(__dirname, '..', 'github.js'), 'utf8');
  assert.doesNotMatch(source, /'merge'|--force|--no-verify|'-f'/);
});

test('publishRun: the title falls back to the date when the only commit is ours', async t => {
  const s = setup(t, { subject: 'Automated changes (Claude Code)' });
  await s.publish();
  assert.equal(s.hub.prs()[0].title, 'Automated changes, 2026-12-22 05:00');
});

test('publishRun: a second run updates the open pull request; a closed one gets a successor', async t => {
  const s = setup(t);
  await s.publish();
  s.commit(BRANCH, { 'two.txt': '2' }, 'more');
  const second = await s.publish();
  assert.deepEqual([second.status, second.prNumber, s.hub.prs().length], ['published', 12, 1]);
  assert.equal(s.hub.git('rev-parse', BRANCH), second.commit);
  assert.match(s.lines.at(-1), /updated/);
  s.hub.setGh({ prs: s.hub.prs().map(pr => ({ ...pr, state: 'MERGED' })) });
  s.commit(BRANCH, { 'three.txt': '3' }, 'even more');
  assert.equal((await s.publish()).prNumber, 13);
});

test('publishRun: the base is the branch the run started from, if GitHub has it', async t => {
  const s = setup(t);
  s.git('push', '-q', 'origin', 'main:feature');
  assert.equal((await s.publish({ run: { baseBranch: 'feature' } })).base, 'feature');
  s.hub.setGh({ prs: [] });
  assert.equal((await s.publish({ run: { baseBranch: 'only-local' } })).base, 'main');
  s.hub.setGh({ prs: [] });
  assert.equal((await s.publish({ run: { baseBranch: null } })).base, 'main');
});

test('publishRun: an old address that redirects uses the new name', async t => {
  const s = setup(t, { gh: { repo: { nameWithOwner: 'new/name' } } });
  assert.equal((await s.publish()).repo, 'new/name');
  assert.ok(s.hub.calls().filter(call => call.args[0] === 'pr').every(call => call.args[call.args.indexOf('-R') + 1] === 'new/name'));
});

test('publishRun: commits of the user that are not on GitHub need a confirmation', async t => {
  const s = setup(t);
  s.git('commit', '-q', '--allow-empty', '-m', 'private work');
  s.git('commit', '-q', '--allow-empty', '-m', 'more private work');
  s.git('branch', '-D', BRANCH);
  s.commit(BRANCH, { 'x.txt': 'x' }, 'work');
  const base = s.git('rev-parse', 'main');
  const blocked = await s.publish({ run: { base } });
  assert.deepEqual(outcome(blocked), ['blocked', 'unpushed-commits']);
  assert.equal(blocked.message, 'The branch includes 2 of your own commits that are not on GitHub yet.');
  assert.equal(s.hub.calls().length, 0);
  assert.equal(s.hub.git('branch', '--list', BRANCH), '');
  assert.equal((await s.publish({ run: { base }, allow: ['unpushed-commits'] })).status, 'published');
});

test('publishRun: a run of an older version, without a base, is checked too', async t => {
  const s = setup(t);
  const run = { base: undefined, baseBranch: undefined, files: undefined, commits: undefined, model: undefined, effort: undefined, tool: undefined };
  assert.equal((await s.publish({ run })).status, 'published');
  assert.match(s.hub.calls().find(call => call.args[1] === 'create').input, /\| - \| - \| - \| 12 min \| - \| - \|/);
});

test('publishRun: names of secret files, even when a later commit removed them', async t => {
  const names = ['.env', 'app/.env.local', 'key.pem', 'ID_RSA', 'x.kdbx', 'credentials.json', '.claude/settings.local.json'];
  const s = setup(t, { files: Object.fromEntries([...names, '.env.example', '.env.sample', 'config.env.template'].map(name => [name, 'x'])) });
  s.commit(BRANCH, Object.fromEntries(names.map(name => [name, null])), 'remove');
  const blocked = await s.publish();
  assert.deepEqual(outcome(blocked), ['blocked', 'secrets']);
  assert.equal(blocked.message, 'These files may contain secrets.');
  assert.deepEqual(blocked.files.sort(), [...names].sort());
  assert.equal((await s.publish({ allow: ['secrets'] })).status, 'published');
});

test('publishRun: secrets inside files are found and never repeated', async t => {
  const secrets = {
    'a.txt': `-----BEGIN RSA ${'PRIVATE'} KEY-----`, 'b.js': `const t = "ghp${'_'}${'a1'.repeat(18)}"`, 'c.txt': `github${'_pat_'}${'b2'.repeat(20)}`,
    'd.txt': `AKIA${'ABCD'.repeat(4)}`, 'e.txt': `sk-${'ant-'}${'c3'.repeat(20)}`, 'f.txt': `sk-${'proj-'}${'d4'.repeat(20)}`,
    'não.txt': `xoxb${'-'}${'5'.repeat(20)}`, 'h.txt': `AIza${'e6'.repeat(18)}`
  };
  const s = setup(t, { files: { ...secrets, 'clean.txt': 'the prefix sk-ant- and ghp_ alone\n' } });
  const blocked = await s.publish();
  assert.deepEqual(outcome(blocked), ['blocked', 'secrets']);
  assert.deepEqual(blocked.files.sort(), Object.keys(secrets).sort());
  assert.ok(!Object.values(secrets).some(secret => JSON.stringify(blocked).includes(secret)));
});

test('publishRun: secrets that were already there do not block', async t => {
  const s = setup(t);
  s.git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(s.repo, 'old.txt'), `ghp${'_'}${'a1'.repeat(18)}\nline\n`);
  s.git('add', '-A');
  s.git('commit', '-qm', 'old');
  s.git('push', '-q', 'origin', 'main');
  s.git('branch', '-D', BRANCH);
  s.commit(BRANCH, { 'old.txt': 'line\n', 'b.txt': 'x' }, 'clean up');
  assert.equal((await s.publish({ run: { base: s.git('rev-parse', 'main') } })).status, 'published');
});

test('publishRun: too much text to check needs a confirmation', async t => {
  const s = setup(t, { files: { 'big.txt': `${'x'.repeat(99)}\n`.repeat(220000) } });
  const blocked = await s.publish();
  assert.deepEqual([...outcome(blocked), blocked.message], ['blocked', 'secrets', 'Too large to check for secrets.']);
});

test('publishRun: changed workflows need their own confirmation', async t => {
  const s = setup(t, { files: { '.github/workflows/ci.yml': 'on: push\n', '.env': 'x' } });
  assert.deepEqual(outcome(await s.publish()), ['blocked', 'secrets']);
  const blocked = await s.publish({ allow: ['secrets'] });
  assert.deepEqual([...outcome(blocked), blocked.message], ['blocked', 'workflows', 'The run changed GitHub workflow files.']);
  assert.deepEqual(blocked.files, ['.github/workflows/ci.yml']);
  const sent = await s.publish({ allow: ['secrets', 'workflows'] });
  assert.deepEqual([sent.status, sent.hasWorkflows], ['published', true]);
});

test('publishRun: incomplete work cannot be confirmed', async t => {
  const s = setup(t);
  const publish = await s.publish({ run: { incomplete: true }, allow: ['secrets', 'incomplete'] });
  assert.deepEqual([...outcome(publish), publish.message], ['blocked', 'incomplete', 'Some files could not be saved to the branch.']);
  assert.equal((await s.publish({ run: { incomplete: false, warning: 'Worktree kept at C:\\x: it could not be deleted' } })).status, 'published');
});

test('publishRun: a project without a GitHub remote', async t => {
  const s = setup(t, { remote: false });
  const check = async () => { const p = await s.publish(); return [...outcome(p), p.message]; };
  const expected = ['unavailable', 'no-remote', 'The project has no GitHub remote.'];
  assert.deepEqual(await check(), expected);
  s.git('remote', 'add', 'origin', 'https://gitlab.com/test/repo');
  assert.deepEqual(await check(), expected);
  s.git('remote', 'set-url', 'origin', 'https://github.com.evil.example/test/repo');
  assert.deepEqual(await check(), expected);
});

test('publishRun: the only remote is used, whatever its name, and ssh addresses count', async t => {
  const s = setup(t);
  s.git('remote', 'rename', 'origin', 'upstream');
  assert.equal((await s.publish()).status, 'published');
  for (const url of ['git@github.com:test/repo.git', 'ssh://git@github.com/test/repo.git', 'https://name@github.com/test/repo/']) {
    s.git('remote', 'set-url', 'upstream', url);
    assert.equal((await inspectProject(s.repo, { env: s.env })).github.repo, 'test/repo', url);
  }
});

for (const [name, gh, expected, message] of [
  ['gh is signed out', { fail: { 'repo view': 'To get started with GitHub CLI, please run:  gh auth login' } }, ['unavailable', 'gh-signed-out'], 'GitHub CLI is signed out. Run: gh auth login'],
  ['the token expired', { fail: { 'repo view': 'HTTP 401: Bad credentials (https://api.github.com/graphql)' } }, ['unavailable', 'gh-signed-out']],
  ['the repository does not exist', { fail: { 'repo view': "GraphQL: Could not resolve to a Repository with the name 'test/repo'. (repository)" } }, ['failed', 'no-access'], 'You cannot write to this repository, or it does not exist.'],
  ['the user can only read', { repo: { viewerPermission: 'READ' } }, ['failed', 'no-access']],
  ['the repository is archived', { repo: { isArchived: true, viewerPermission: 'READ' } }, ['failed', 'archived'], 'The repository is archived.'],
  ['the branch is the default branch', { repo: { defaultBranchRef: { name: BRANCH } } }, ['failed', 'protected-branch'], 'This branch must not be pushed by the scheduler.'],
  ['gh is limited', { fail: { 'repo view': 'HTTP 403: API rate limit exceeded for user ID 1. (https://api.github.com/graphql)' } }, ['failed', 'rate-limit'], "GitHub's rate limit was reached. Try again later."],
  ['the default branch has other capitals', { repo: { defaultBranchRef: { name: BRANCH.toUpperCase() } } }, ['failed', 'protected-branch']],
  ['GitHub cannot be reached', { fail: { 'repo view': 'error connecting to api.github.com' } }, ['failed', 'network'], 'GitHub could not be reached.'],
  ['the pull request cannot be opened', { fail: { 'pr create': 'pull request create failed: GraphQL: No commits (createPullRequest)\nmore' } }, ['failed', 'pr-failed'],
    'The branch was pushed, but the pull request could not be opened: pull request create failed: GraphQL: No commits (createPullRequest)']
]) test(`publishRun: ${name}`, async t => {
  const s = setup(t, { gh });
  const publish = await s.publish();
  assert.deepEqual(outcome(publish), expected);
  if (message) assert.equal(publish.message, message);
  assert.equal(s.hub.git('branch', '--list', BRANCH) !== '', expected[1] === 'pr-failed');
  assert.equal(s.lines.length, 1);
});

test('publishRun: gh is not installed', async t => {
  const s = setup(t);
  const publish = await s.publish({ env: { ...s.env, CLAUDE_SCHEDULER_GH: path.join(s.root, 'nope.exe') } });
  assert.deepEqual([...outcome(publish), publish.message], ['unavailable', 'gh-missing', 'GitHub CLI (gh) is not installed.']);
});

test('publishRun: protected names and the branch open in the project are refused', async t => {
  const s = setup(t);
  assert.deepEqual(outcome(await s.publish({ run: { branch: 'main' } })), ['failed', 'protected-branch']);
  s.git('checkout', '-q', BRANCH);
  assert.deepEqual(outcome(await s.publish()), ['failed', 'protected-branch']);
});

test('publishRun: newer commits on GitHub are never overwritten', async t => {
  const s = setup(t);
  await s.publish();
  s.git('checkout', '-q', BRANCH);
  s.git('commit', '-q', '--allow-empty', '-m', 'from another computer');
  s.git('push', '-q', 'origin', BRANCH);
  const theirs = s.git('rev-parse', 'HEAD');
  s.git('reset', '-q', '--hard', 'HEAD~1');
  s.git('commit', '-q', '--allow-empty', '-m', 'ours');
  s.git('checkout', '-q', 'main');
  const publish = await s.publish();
  assert.deepEqual([...outcome(publish), publish.message], ['failed', 'push-rejected', 'GitHub has newer commits on this branch. Nothing was overwritten.']);
  assert.equal(s.hub.git('rev-parse', BRANCH), theirs);
});

test("publishRun: the user's own hook can stop the push", async t => {
  const s = setup(t);
  const hooks = path.join(s.root, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\necho "scanner says no" >&2\nexit 1\n', { mode: 0o755 });
  s.git('config', 'core.hooksPath', hooks);
  const publish = await s.publish();
  assert.deepEqual([...outcome(publish), publish.message], ['failed', 'push-failed', 'The push failed: scanner says no']);
});

test('publishRun: a network problem while pushing is tried again', async t => {
  const s = setup(t);
  const hooks = path.join(s.root, 'hooks');
  const count = path.join(s.root, 'count').replaceAll('\\', '/');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-push'), `#!/bin/sh\necho x >> "${count}"\n[ $(wc -l < "${count}") -gt 2 ] && exit 0\necho "fatal: unable to access: Could not resolve host: github.com" >&2\nexit 1\n`, { mode: 0o755 });
  s.git('config', 'core.hooksPath', hooks);
  assert.deepEqual(outcome(await s.publish({ retryDelaysMs: [1] })), ['failed', 'network']);
  assert.equal((await s.publish({ retryDelaysMs: [1, 1] })).status, 'published');
});

test('publishRun: a moved project or a deleted branch is a readable failure', async t => {
  const s = setup(t);
  const gone = await s.publish({ run: { branch: 'auto/gone' } });
  assert.deepEqual([...outcome(gone), gone.message], ['failed', 'push-failed', 'The push failed: the branch auto/gone no longer exists']);
  const moved = await s.publish({ task: { projectDir: path.join(s.root, 'moved') } });
  assert.deepEqual(outcome(moved), ['failed', 'push-failed']);
  assert.match(moved.message, /^The push failed: Project dir not found/);
});

test('publishRun: commits of another local branch that the agent merged are the user\'s', async t => {
  const s = setup(t);
  s.commit('private-idea', { 'idea.txt': 'idea' }, 'private idea');
  s.git('checkout', '-q', BRANCH);
  s.git('merge', '-q', '--no-edit', 'private-idea');
  s.git('checkout', '-q', 'main');
  const blocked = await s.publish();
  assert.deepEqual([...outcome(blocked), blocked.commit], ['blocked', 'unpushed-commits', s.git('rev-parse', BRANCH)]);
  assert.match(blocked.message, /includes 1 of/);
  assert.equal(s.hub.git('branch', '--list', BRANCH), '');
});

test('publishRun: old copies of the remote branches do not count as published, and stay as they are', async t => {
  const s = setup(t);
  s.commit('leak', { 'private.txt': 'x' }, 'private');
  s.git('push', '-q', 'origin', 'leak');
  s.hub.git('update-ref', '-d', 'refs/heads/leak');
  s.git('branch', '-D', BRANCH);
  s.git('checkout', '-q', 'leak');
  const base = s.git('rev-parse', 'HEAD');
  s.git('checkout', '-qb', BRANCH);
  s.git('checkout', '-q', 'main');
  s.commit(BRANCH, { 'y.txt': 'y' }, 'work');
  const refs = s.git('for-each-ref');
  assert.deepEqual(outcome(await s.publish({ run: { base } })), ['blocked', 'unpushed-commits']);
  assert.equal(s.git('for-each-ref'), refs);
});

test('publishRun: a remote that was replaced by another repository has none of the history', async t => {
  const s = setup(t);
  s.git('commit', '-q', '--allow-empty', '-m', 'only in the old one');
  s.git('push', '-q', 'origin', 'main');
  s.git('branch', '-D', BRANCH);
  s.commit(BRANCH, { 'y.txt': 'y' }, 'work');
  const other = path.join(s.root, 'other');
  s.git('init', '-q', '--bare', '-b', 'main', other);
  s.git('push', '-q', other, `${s.base}:refs/heads/main`);
  s.git('config', `url.${other.replaceAll('\\', '/')}.insteadOf`, 'https://github.com/test/other');
  s.git('remote', 'set-url', 'origin', 'https://github.com/test/other');
  assert.deepEqual(outcome(await s.publish({ run: { base: s.git('rev-parse', 'main') } })), ['blocked', 'unpushed-commits']);
});

test('publishRun: allowing the own commits still shows the secrets and workflows in them', async t => {
  const s = setup(t);
  s.git('branch', '-D', BRANCH);
  s.commit('main', { '.env': 'x', '.github/workflows/a.yml': 'x' }, 'mine');
  s.commit(BRANCH, { 'y.txt': 'y' }, 'work');
  const send = allow => s.publish({ run: { base: s.git('rev-parse', 'main') }, allow });
  const blocked = await send(['unpushed-commits']);
  assert.deepEqual([...outcome(blocked), blocked.files], ['blocked', 'secrets', ['.env']]);
  assert.deepEqual(outcome(await send(['unpushed-commits', 'secrets'])), ['blocked', 'workflows']);
  assert.equal(s.hub.git('branch', '--list', BRANCH), '');
});

test('publishRun: only the commit that was checked is sent, even if the branch moves', async t => {
  const s = setup(t);
  const checked = s.git('rev-parse', BRANCH);
  const spy = path.join(s.root, 'moves.js');
  fs.writeFileSync(spy, `
    const git = (...args) => require('child_process').execFileSync('git', args, { cwd: ${JSON.stringify(s.repo)}, encoding: 'utf8' }).trim();
    if (process.argv[2] === 'repo') git('update-ref', 'refs/heads/${BRANCH}', git('commit-tree', '${BRANCH}^{tree}', '-p', '${BRANCH}', '-m', 'late'));
    require(${JSON.stringify(s.env.CLAUDE_SCHEDULER_GH)});`);
  const publish = await s.publish({ env: { ...s.env, CLAUDE_SCHEDULER_GH: spy } });
  assert.notEqual(s.git('rev-parse', BRANCH), checked);
  assert.deepEqual([publish.status, publish.commit, s.hub.git('rev-parse', BRANCH)], ['published', checked, checked]);
});

test('publishRun: a confirmation is only for the commit the user saw', async t => {
  const s = setup(t, { files: { 'test.pem': 'x' } });
  const { commit } = await s.publish();
  s.commit(BRANCH, { '.env': 'x' }, 'later');
  const again = await s.publish({ allow: ['secrets'], commit });
  assert.deepEqual([...outcome(again), again.files.sort()], ['blocked', 'secrets', ['.env', 'test.pem']]);
  assert.equal((await s.publish({ allow: ['secrets'], commit: again.commit })).status, 'published');
});

test('publishRun: the pull request of a fork with the same branch name is not ours', async t => {
  const s = setup(t, { gh: { prs: [{ number: 99, url: 'https://github.com/test/repo/pull/99', head: BRANCH, fork: true, state: 'OPEN' }] } });
  const publish = await s.publish();
  assert.deepEqual([publish.status, publish.prNumber], ['published', 13]);
});

test('publishRun: another address for pushing is refused, the same repository through ssh is not', async t => {
  const s = setup(t);
  const elsewhere = path.join(s.root, 'elsewhere').replaceAll('\\', '/');
  s.git('init', '-q', '--bare', elsewhere);
  for (const [name, value] of [
    ['remote.origin.pushurl', elsewhere], ['remote.origin.pushurl', 'https://gitlab.com/test/repo'],
    [`url.${elsewhere}.pushInsteadOf`, 'https://github.com/test/repo'], ['url.git@github.com:test/other.pushInsteadOf', 'https://github.com/test/repo']
  ]) {
    s.git('config', name, value);
    const publish = await s.publish();
    assert.deepEqual([...outcome(publish), publish.message], ['failed', 'push-failed', 'The push failed: the remote has another address for pushing'], name);
    s.git('config', '--unset', name);
  }
  assert.equal(s.git('-C', elsewhere, 'for-each-ref'), '');
  // These cannot be reached from a test, but they are not refused for their address.
  for (const url of ['git@github.com:', 'work:', 'ssh://git@ssh.github.com:443/']) {
    s.git('config', `url.${url}test/repo.pushInsteadOf`, 'https://github.com/test/repo');
    const { message } = await s.publish({ env: { ...s.env, GIT_ALLOW_PROTOCOL: 'file' }, retryDelaysMs: [] });
    assert.match(message, /protocol|transport/i, url);
    s.git('config', '--remove-section', `url.${url}test/repo`);
  }
});

test('publishRun: a project that now points to another repository is not sent', async t => {
  const s = setup(t);
  const publish = await s.publish({ run: { repo: 'test/before' } });
  assert.deepEqual([...outcome(publish), publish.message], ['failed', 'remote-changed', 'The project points to test/repo now, but to test/before when the run started. Nothing was sent.']);
  assert.equal((await s.publish({ run: { repo: null }, automatic: true })).reason, 'no-remote');
  // The user added the remote later and asked for it.
  assert.equal((await s.publish({ run: { repo: null } })).status, 'published');
});

test('publishRun: commits that are only on GitHub count without fetching a branch', async t => {
  const s = setup(t);
  // The user pushed "main", and since then a pull request was merged there.
  s.git('commit', '-q', '--allow-empty', '-m', 'pushed');
  s.git('push', '-q', 'origin', 'main');
  s.git('branch', '-D', BRANCH);
  s.commit(BRANCH, { 'x.txt': 'x' }, 'work');
  s.hub.git('update-ref', 'refs/heads/main', s.hub.git('-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'merged'));
  // The push itself records only the branch of the run.
  const others = () => s.git('for-each-ref').split('\n').filter(line => !line.endsWith(BRANCH));
  const refs = others();
  const publish = await s.publish({ run: { base: s.git('rev-parse', 'main') } });
  assert.equal(publish.status, 'published', publish.message);
  assert.deepEqual(others(), refs);
  assert.ok(!fs.existsSync(path.join(s.repo, '.git', 'FETCH_HEAD')));
});

test('publishRun: commits that were there before the run need a confirmation', async t => {
  const s = setup(t);
  const blocked = await s.publish({ run: { existing: [s.git('rev-parse', BRANCH)] } });
  assert.deepEqual([...outcome(blocked), blocked.message], ['blocked', 'unpushed-commits', 'The branch includes 1 of your own commits that are not on GitHub yet.']);
});

test('publishRun: a pull request that gh says already exists is used', async t => {
  const s = setup(t, { gh: { fail: { 'pr create': 'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/test/repo/pull/7' } } });
  const publish = await s.publish();
  assert.deepEqual([publish.status, publish.prNumber, publish.prUrl], ['published', 7, 'https://github.com/test/repo/pull/7']);
});

test('publishRun: an old commit message with the task name needs a confirmation', async t => {
  const s = setup(t, { subject: 'Automated run: PRIVATE NAME' });
  const blocked = await s.publish();
  assert.deepEqual([...outcome(blocked), blocked.message], ['blocked', 'task-name', 'A commit message shows the name of the task: “PRIVATE NAME”.']);
  assert.equal((await s.publish({ allow: ['task-name'], commit: blocked.commit })).status, 'published');
});

test('publishRun: a git command that takes too long points at the hooks', async t => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nsleep 97532\n');
  const publish = await s.publish({ pushLimitMs: 4000 });
  assert.deepEqual([...outcome(publish), publish.message], ['failed', 'push-failed', 'The push failed: git took too long and was stopped. A hook may be hanging.']);
});

test('publishRun: secrets that git settings, encodings and merges could hide', async t => {
  const token = `ghp${'_'}${'a1'.repeat(18)}`;
  const s = setup(t, { files: { '.gitattributes': '*.txt -diff\n', 'attr.txt': token, 'utf16.log': Buffer.from(`\ufeff${token}`, 'utf16le'), 'configuração/.env': 'x' } });
  s.git('config', 'color.ui', 'always');
  s.git('config', 'diff.noprefix', 'true');
  s.commit('side', { 'side.txt': 'x' }, 'side');
  s.git('checkout', '-q', BRANCH);
  s.git('merge', '-q', '--no-commit', '--no-ff', 'side');
  fs.writeFileSync(path.join(s.repo, 'merged.key'), 'x');
  s.git('add', '-A');
  s.git('commit', '-qm', 'merge');
  s.git('checkout', '-q', 'main');
  const blocked = await s.publish({ allow: ['unpushed-commits'] });
  assert.deepEqual(blocked.files.sort(), ['attr.txt', 'configuração/.env', 'merged.key', 'utf16.log']);
  s.commit('auto/message', { 'z.md': 'z' }, `use ${token}`);
  const message = await s.publish({ run: { branch: 'auto/message' } });
  assert.deepEqual([...outcome(message), message.message], ['blocked', 'secrets', 'A commit message may contain a secret.']);
});

test('publishRun: titles are one plain line, and passwords in addresses are never repeated', async t => {
  const s = setup(t, { subject: `@someone fixes \u202e<img src=x> ${'x'.repeat(300)}` });
  s.git('config', 'remote.origin.url', 'https://user:FALSETOKEN@github.com/test/repo');
  s.git('config', '--add', `url.${s.hub.remote.replaceAll('\\', '/')}.insteadOf`, 'https://user:FALSETOKEN@github.com/test/repo');
  await s.publish();
  const { title } = s.hub.prs()[0];
  assert.ok(title.length <= 101 && !/\u202e|@\w/.test(title));
  s.git('config', 'remote.origin.url', 'https://user:FALSETOKEN@github.com/test/missing');
  s.git('config', 'url.file:///no-such-folder/.insteadOf', 'https://user:FALSETOKEN@github.com/test/missing');
  s.git('config', 'url.file:///x:FALSETOKEN@no/.insteadOf', 'https://user:FALSETOKEN@github.com/test/missing');
  const failed = await s.publish();
  assert.equal(failed.status, 'failed');
  assert.ok(!JSON.stringify([failed, s.lines, s.hub.calls()]).includes('FALSETOKEN'));
});

const RUN = (name, conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, status, conclusion });
const CONTEXT = (context, state) => ({ __typename: 'StatusContext', context, state });
const ODD = 'GitHub reported a result that the scheduler does not know.';
const PUBLISH = { status: 'published', repo: 'test/repo', prNumber: 12, commit: 'abc', hasWorkflows: true, at: new Date(Date.now() - 3600000).toISOString() };
for (const [name, rollup, publish, expected] of [
  ['a failure', [RUN('lint', 'SUCCESS'), RUN('test', 'FAILURE'), RUN('slow', '', 'IN_PROGRESS')], {}, { state: 'failed', failed: ['test'], total: 3 }],
  ['a failed status', [CONTEXT('old-ci', 'ERROR')], {}, { state: 'failed', failed: ['old-ci'], total: 1 }],
  ['cancelled, timed out and blocked checks', [RUN('a', 'CANCELLED'), RUN('b', 'TIMED_OUT'), RUN('c', 'ACTION_REQUIRED'), RUN('d', 'STARTUP_FAILURE')], {}, { state: 'failed', failed: ['a', 'b', 'c', 'd'], total: 4 }],
  ['a running check', [RUN('lint', 'SUCCESS'), RUN('test', '', 'QUEUED')], {}, { state: 'pending', total: 2 }],
  ['a pending status', [CONTEXT('ci', 'PENDING')], {}, { state: 'pending', total: 1 }],
  ['success', [RUN('test', 'SUCCESS'), RUN('docs', 'SKIPPED'), CONTEXT('ci', 'SUCCESS')], {}, { state: 'passed', total: 3 }],
  ['only skipped checks', [RUN('a', 'SKIPPED'), RUN('b', 'NEUTRAL')], {}, { state: 'none', total: 2 }],
  ['no checks long after publishing', [], {}, { state: 'none', total: 0 }],
  ['no checks yet, just after publishing', [], { fresh: true }, { state: 'pending', total: 0 }],
  ['no checks and no workflows', [], { fresh: true, hasWorkflows: false }, { state: 'none', total: 0 }],
  ['a result nobody knows', [RUN('a', 'SUCCESS'), RUN('b', 'STALE')], {}, { state: 'unknown', total: 2, message: ODD }],
  ['no result', [RUN('a', 'SUCCESS'), RUN('b', null)], {}, { state: 'unknown', total: 2, message: ODD }],
  ['a check that was run again', [{ ...RUN('t', 'FAILURE'), startedAt: '2026-12-23T01:00:00Z' }, { ...RUN('t', 'SUCCESS'), startedAt: '2026-12-23T02:00:00Z' }], {}, { state: 'passed', total: 1 }],
  ['a check that waits to run again', [{ ...RUN('t', 'SUCCESS'), startedAt: '2026-12-23T01:00:00Z' }, { ...RUN('t', '', 'QUEUED'), startedAt: '0001-01-01T00:00:00Z' }], {}, { state: 'pending', total: 1 }],
  ['the same name in two workflows', [{ ...RUN('t', 'FAILURE'), workflowName: 'A', startedAt: '2026-12-23T01:00:00Z' }, { ...RUN('t', 'SUCCESS'), workflowName: 'B', startedAt: '2026-12-23T02:00:00Z' }], {}, { state: 'failed', failed: ['t'], total: 2 }],
  ['a newer commit', [RUN('test', 'SUCCESS')], { commit: 'older' }, { state: 'passed', total: 1, superseded: true }]
]) test(`readChecks: ${name}`, async t => {
  const s = sandbox(t);
  s.github({ view: { state: 'OPEN', headRefOid: 'abc', statusCheckRollup: rollup } });
  const { readAt, ...checks } = await readChecks({ ...PUBLISH, ...publish, ...(publish.fresh && { at: new Date().toISOString() }) }, { env: s.env });
  assert.ok(new Date(readAt) > 0);
  assert.deepEqual(checks, { failed: [], prState: 'open', superseded: false, message: null, ...expected });
});

test('readChecks: gh failed', async t => {
  const s = sandbox(t);
  const hub = s.github({ fail: { 'pr view': 'error connecting to api.github.com' } });
  const checks = await readChecks(PUBLISH, { env: s.env });
  assert.deepEqual([checks.state, checks.message], ['unknown', 'GitHub could not be reached.']);
  hub.setGh({ view: { state: 'MERGED', headRefOid: 'abc', statusCheckRollup: null } });
  assert.equal((await readChecks(PUBLISH, { env: s.env })).prState, 'merged');
});

test('inspectProject: a project on GitHub', async t => {
  const s = setup(t, { gh: { repo: { visibility: 'PUBLIC' } } });
  assert.deepEqual(await inspectProject(s.repo, { env: s.env }), {
    path: s.repo, error: null, git: true, branch: 'main', workflows: false,
    github: { available: true, reason: null, message: null, repo: 'test/repo', public: true, defaultBranch: 'main' }
  });
  fs.mkdirSync(path.join(s.repo, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(s.repo, '.github', 'workflows', 'ci.yml'), 'x');
  s.hub.setGh({ fail: { 'repo view': 'gh auth login' } });
  const project = await inspectProject(s.repo, { env: s.env });
  assert.equal(project.workflows, true);
  assert.deepEqual([project.github.available, project.github.reason], [false, 'gh-signed-out']);
});

test('inspectProject: folders without git, missing folders and relative paths', async t => {
  const s = sandbox(t);
  const plain = await inspectProject(s.root, { env: s.env });
  assert.deepEqual([plain.git, plain.error, plain.github.available, plain.github.reason], [false, null, false, 'no-remote']);
  assert.match((await inspectProject(path.join(s.root, 'nope'), { env: s.env })).error, /not found/);
  assert.match((await inspectProject('test', { env: s.env })).error, /full path/);
  const victim = path.join(s.root, 'victim');
  s.git('init', '-q', '-b', 'theirs', victim);
  assert.equal((await inspectProject(s.repo, { env: { ...s.env, GIT_DIR: path.join(victim, '.git') } })).branch, 'main');
});

const NODE = { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'package-lock.json': '{}' };
const write = (dir, files) => Object.entries(files).forEach(([name, text]) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
});

test('workflowProposal: node, python, unknown and existing', async t => {
  const s = sandbox(t);
  const unknown = await workflowProposal(s.repo);
  assert.deepEqual(unknown, { exists: false, proposal: null, reason: 'The scheduler cannot tell how to test this project. Add a workflow by hand.' });
  write(s.repo, { ...NODE, 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  assert.equal((await workflowProposal(s.repo)).proposal, null);
  write(s.repo, NODE);
  const { proposal, reason } = await workflowProposal(s.repo);
  assert.equal(reason, null);
  assert.equal(proposal.file, '.github/workflows/tests.yml');
  for (const part of ['pull_request:', 'branches: ["main"]', 'permissions:\n  contents: read', 'ubuntu-latest', 'npm ci', 'npm test']) assert.ok(proposal.content.includes(part), part);
  assert.ok(!proposal.content.includes('working-directory'));
  const sub = path.join(s.repo, 'my app');
  write(sub, { 'requirements.txt': '', 'tests/test_a.py': '' });
  const python = (await workflowProposal(sub)).proposal.content;
  assert.ok(python.includes('working-directory: "my app"') && python.includes('pytest') && python.includes('requirements.txt'));
  write(s.repo, { '.github/workflows/x.yaml': 'x' });
  assert.deepEqual([(await workflowProposal(sub)).exists, (await workflowProposal(sub)).proposal], [true, null]);
});

test('proposeWorkflow: opens a pull request from the branch on GitHub and leaves the project alone', async t => {
  const s = sandbox(t);
  write(s.repo, NODE);
  s.git('add', '-A');
  s.git('commit', '-qm', 'node');
  const hub = s.github();
  s.git('commit', '-q', '--allow-empty', '-m', 'not pushed');
  fs.writeFileSync(path.join(s.repo, 'a.txt'), 'uncommitted');
  const { prUrl } = await proposeWorkflow(s.repo, { env: s.env, worktreesDir: s.worktreesDir });
  assert.equal(prUrl, 'https://github.com/test/repo/pull/12');
  const [{ head, base }] = hub.prs();
  assert.match(head, /^auto\/add-checks-/);
  assert.equal(base, 'main');
  assert.equal(hub.git('diff', '--name-only', 'main', head), '.github/workflows/tests.yml');
  assert.equal(hub.git('rev-list', '--count', `main..${head}`), '1');
  assert.deepEqual(fs.readdirSync(s.worktreesDir), []);
  assert.equal(s.git('branch', '--show-current'), 'main');
  assert.equal(fs.readFileSync(path.join(s.repo, 'a.txt'), 'utf8'), 'uncommitted');
});

test('proposeWorkflow: only sends the workflow that was shown', async t => {
  const s = sandbox(t);
  write(s.repo, NODE);
  s.git('add', '-A');
  s.git('commit', '-qm', 'node');
  const hub = s.github();
  const options = { env: s.env, worktreesDir: s.worktreesDir };
  const { proposal } = await workflowProposal(s.repo);
  await assert.rejects(proposeWorkflow(s.repo, { ...options, content: 'something else' }), e => {
    assert.deepEqual([e.status, e.proposal], [409, proposal]);
    return true;
  });
  assert.equal(hub.prs().length, 0);
  const first = await proposeWorkflow(s.repo, { ...options, content: proposal.content });
  assert.deepEqual(await proposeWorkflow(s.repo, { ...options, content: proposal.content }), first);
  assert.equal(hub.prs().length, 1);
  assert.equal(s.git('branch', '--format=%(refname:short)'), 'main');
});

test('proposeWorkflow: a failed pull request leaves no branch, here or on GitHub', async t => {
  const s = sandbox(t);
  write(s.repo, NODE);
  s.git('add', '-A');
  s.git('commit', '-qm', 'node');
  const hub = s.github({ fail: { 'pr create': 'HTTP 502: boom' } });
  await assert.rejects(proposeWorkflow(s.repo, { env: s.env, worktreesDir: s.worktreesDir }), /could not be opened/);
  assert.equal(hub.git('for-each-ref', '--format=%(refname:short)'), 'main');
  assert.equal(s.git('branch', '--format=%(refname:short)'), 'main');
  assert.deepEqual(fs.readdirSync(s.worktreesDir), []);
});

test('proposeWorkflow: problems are readable and leave nothing behind', async t => {
  const s = sandbox(t);
  const options = { env: s.env, worktreesDir: s.worktreesDir };
  await assert.rejects(proposeWorkflow(s.repo, options), /no GitHub remote/);
  s.github({ fail: { 'pr create': 'boom' } });
  await assert.rejects(proposeWorkflow(s.repo, options), /cannot tell how to test/);
  assert.deepEqual(fs.readdirSync(s.worktreesDir), []);
  assert.equal(s.git('branch', '--format=%(refname:short)'), 'main');
});
});
