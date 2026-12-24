'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { createStore } = require('../../store');

// No test may read the real sessions of this computer or reach the real GitHub.
const NOWHERE = path.join(os.tmpdir(), 'sched-no-such-home');
Object.assign(process.env, {
  LOCALAPPDATA: NOWHERE, CLAUDE_CONFIG_DIR: NOWHERE, CODEX_HOME: NOWHERE, COPILOT_HOME: NOWHERE,
  CLAUDE_SCHEDULER_GH: path.join(__dirname, 'fake-gh.js'), FAKE_GH: path.join(NOWHERE, 'gh.json')
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Starting git is slow on Windows, so every sandbox copies one repository.
let template;
function templateRepo() {
  if (template) return template;
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-template-'));
  process.on('exit', () => fs.rmSync(template, { recursive: true, force: true }));
  git(template, 'init', '-q', '-b', 'main');
  git(template, 'config', 'user.email', 'test@example.invalid');
  git(template, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(template, 'a.txt'), 'a\n');
  git(template, 'add', '-A');
  git(template, 'commit', '-qm', 'init');
  return template;
}

function sandbox(t, { repoName = 'repo', cli = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sched-')));
  const repo = path.join(root, repoName);
  const dataDir = path.join(root, 'data dir');
  fs.mkdirSync(dataDir);
  // The filter avoids a faster copy of Node 24 that breaks names with accents.
  fs.cpSync(templateRepo(), repo, { recursive: true, preserveTimestamps: true, filter: () => true });
  const calls = path.join(root, 'calls.jsonl');
  const config = path.join(root, 'fake.json');
  const setCli = x => fs.writeFileSync(config, JSON.stringify({ calls, ...x }));
  setCli(cli);
  const worktreesDir = path.join(root, 'worktrees');
  const fake = path.join(__dirname, 'fake-cli.js');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ worktreesDir, tools: { claude: { path: fake }, codex: { path: fake } } }));
  const home = name => path.join(root, name);
  const env = { ...process.env, FAKE_CONFIG: config, CLAUDE_CONFIG_DIR: home('claude'), CODEX_HOME: home('codex'), COPILOT_HOME: home('copilot'), FAKE_GH: home('gh.json') };
  // Connects the project to "github.com/test/repo": git reaches a local bare repository, gh is a fake.
  const github = (changes = {}) => {
    const remote = path.join(root, 'remote');
    const ghCalls = path.join(root, 'gh-calls.jsonl');
    const main = { nameWithOwner: 'test/repo', defaultBranchRef: { name: 'main' }, visibility: 'PRIVATE', viewerPermission: 'ADMIN', isArchived: false };
    const setGh = x => fs.writeFileSync(env.FAKE_GH, JSON.stringify({ calls: ghCalls, prs: [], ...x, repo: { ...main, ...x.repo } }));
    setGh(changes);
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(repo, 'remote', 'add', 'origin', 'https://github.com/test/repo');
    git(repo, 'config', `url.${remote.replaceAll('\\', '/')}.insteadOf`, 'https://github.com/test/repo');
    git(repo, 'push', '-q', 'origin', 'main');
    return {
      remote, setGh,
      git: (...a) => git(remote, ...a),
      prs: () => JSON.parse(fs.readFileSync(env.FAKE_GH, 'utf8')).prs,
      calls: () => fs.existsSync(ghCalls) ? fs.readFileSync(ghCalls, 'utf8').trim().split('\n').map(JSON.parse) : []
    };
  };
  const store = createStore(dataDir);
  const scheduled = [];
  const record = name => async (...args) => { scheduled.push([name, ...args]); };
  const scheduler = { registerRetry: record('retry'), unregisterRetry: record('unretry'), disable: record('disable'), registerWatch: record('watch'), unregisterWatch: record('unwatch') };
  const task = (x = {}) => ({
    // Due now, so that a scheduled run is not a late one.
    id: 'task-0001', name: 'Test task', projectDir: repo, triggerTime: new Date().toTimeString().slice(0, 5), tool: 'claude',
    model: 'claude-sonnet-4-6', days: ['daily'], runDate: null, repeat: false, isolation: 'worktree',
    branch: '', prompt: 'olá, correção', enabled: true, taskSchedulerName: 'Claude-Auto-task-0001', ...x
  });
  // A test without its own worktrees folder would otherwise use the real one. Windows itself may write beside it.
  t.after(() => assert.ok(!fs.existsSync(path.join(NOWHERE, 'claude-scheduler')), `a test wrote to a default folder: ${NOWHERE}`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return {
    root, repo, dataDir, worktreesDir, env, github, store, scheduler, scheduled, task, setCli,
    git: (...a) => git(repo, ...a),
    calls: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [],
    options: { store, scheduler, keepAwake: false, env }
  };
}
module.exports = { sandbox, git };
