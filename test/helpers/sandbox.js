'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createStore } = require('../../store');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function sandbox(t, { repoName = 'repo', cli = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sched-')));
  const repo = path.join(root, repoName);
  const dataDir = path.join(root, 'data dir');
  fs.mkdirSync(repo);
  fs.mkdirSync(dataDir);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  const calls = path.join(root, 'calls.jsonl');
  const config = path.join(root, 'fake.json');
  const setCli = x => fs.writeFileSync(config, JSON.stringify({ calls, ...x }));
  setCli(cli);
  const worktreesDir = path.join(root, 'worktrees');
  const fake = path.join(__dirname, 'fake-cli.js');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ worktreesDir, tools: { claude: { path: fake }, codex: { path: fake } } }));
  const store = createStore(dataDir);
  const scheduled = [];
  const record = name => async (...args) => { scheduled.push([name, ...args]); };
  const scheduler = { registerRetry: record('retry'), unregisterRetry: record('unretry'), disable: record('disable') };
  const task = (x = {}) => ({
    id: 'task-0001', name: 'Test task', projectDir: repo, triggerTime: '05:00', tool: 'claude',
    model: 'claude-sonnet-4-6', days: ['daily'], runDate: null, repeat: false, isolation: 'worktree',
    branch: '', prompt: 'olá, correção', enabled: true, taskSchedulerName: 'Claude-Auto-task-0001', ...x
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return {
    root, repo, dataDir, worktreesDir, store, scheduler, scheduled, task, setCli,
    git: (...a) => git(repo, ...a),
    calls: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [],
    options: { store, scheduler, keepAwake: false, env: { ...process.env, FAKE_CONFIG: config } }
  };
}
module.exports = { sandbox, git };
