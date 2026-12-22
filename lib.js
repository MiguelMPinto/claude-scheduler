'use strict';
const fs = require('fs');

const TASK_PREFIX = 'Claude-Auto-';
const LEGACY_TASK_NAME = 'Claude Auto Plan Execute';
const MAX_TURNS = 60;
// The runner enforces its own time limit; this outer limit also covers waiting for the project lock.
const SCHEDULER_LIMIT_HOURS = 6;
const RETRY_DELAYS_MINUTES = [15, 60, 300];

const DEFAULT_PROMPT = `You are operating in headless, non-interactive mode. There is no human to ask
clarifying questions. Complete the whole job before stopping. If a step is
ambiguous, make a reasonable choice, document it, and continue.

STEP 1 - ANALYSE
Read the repository structure. Identify language, framework, build/test/lint
commands. Pick ONE concrete scoped task: failing tests, TODOs marked URGENT, or
if nothing obvious: "clean up dead code in the most recently modified file".

STEP 2 - IMPLEMENT
Make the changes directly.

STEP 3 - VALIDATE
Run the project's validation command (npm test / pytest / cargo test / etc).
If it fails: make ONE targeted fix, re-run. If still failing: document and stop.

STEP 4 - REPORT
Print a 5-line summary: task chosen, files changed, validation result (PASS/FAIL).`;

const WEEK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const POWERSHELL_DAYS = {
  mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday',
  fri: 'Friday', sat: 'Saturday', sun: 'Sunday'
};
const PROTECTED_BRANCHES = ['main', 'master', 'develop', 'trunk', 'head'];
const ISOLATION_MODES = ['worktree', 'none'];
const FREE_MODEL = /^$|^[A-Za-z0-9][\w.:/-]{0,79}$/;

// One adapter per CLI. The prompt always goes through stdin, never through the command line.
const TOOLS = {
  claude: {
    label: 'Claude Code',
    command: 'claude',
    homeExe: ['.local', 'bin', 'claude.exe'],
    // The CLI maps these names to its newest models. Any other model name is accepted too.
    models: [
      ['opus', 'Claude Opus, latest (Most capable)'],
      ['sonnet', 'Claude Sonnet, latest'],
      ['haiku', 'Claude Haiku, latest (Fastest)']
    ],
    defaultModel: 'sonnet',
    args: ({ model, note }) => [
      '-p', '--model', model, '--dangerously-skip-permissions',
      '--disallowedTools', 'Bash(git push)', 'Bash(git push *)', 'PowerShell(git push)', 'PowerShell(git push *)',
      '--output-format', 'text', '--max-turns', String(MAX_TURNS), '--append-system-prompt', note
    ]
  },
  codex: {
    label: 'Codex',
    command: 'codex',
    models: null,
    defaultModel: '',
    // It has no option for extra instructions, and its sandbox cannot write to the git data of a worktree.
    prompt: ({ note, isolated, prompt }) => `${note}${isolated ? ' Do not commit: your changes are committed for you when you finish.' : ''}\n\n${prompt}`,
    args: ({ model }) => ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', ...(model ? ['--model', model] : []), '-']
  },
  gemini: {
    label: 'Gemini CLI',
    command: 'gemini',
    models: null,
    defaultModel: '',
    args: ({ model, note }) => ['--approval-mode=yolo', '--skip-trust', ...(model ? ['--model', model] : []), '-p', note]
  }
};

function runNote(task, branch) {
  return task.isolation === 'none'
    ? 'You are running unattended. Do not push.'
    : `You are running unattended in an isolated git worktree on branch ${branch}. Stay on this branch. Do not push or merge.`;
}

function buildToolArgs(task, branch) {
  return TOOLS[task.tool].args({ model: task.model, note: runNote(task, branch) });
}

function buildPrompt(task, branch) {
  const { prompt } = TOOLS[task.tool];
  return prompt ? prompt({ note: runNote(task, branch), isolated: task.isolation !== 'none', prompt: task.prompt }) : task.prompt;
}

// A relative path would mean one folder for the server and another for Task Scheduler.
function projectDirError(dir) {
  if (!dir) return 'PROJECT PATH is required';
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(dir)) return 'PROJECT PATH must be a full path, such as C:\\dev\\my-project';
  const stat = fs.statSync(dir, { throwIfNoEntry: false });
  if (!stat) return `Project dir not found: ${dir}`;
  return stat.isDirectory() ? null : 'PROJECT PATH must be a folder';
}

function isValidBranch(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name)
    && !/\.\.|\/\/|\/\.|\.lock(\/|$)|[./]$/.test(name);
}

function parseRunDate(runDate, triggerTime) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(runDate || '');
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const [hour, minute] = String(triggerTime).split(':').map(Number);
  const date = new Date(year, month - 1, day, hour, minute);
  return date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

function validateTaskInput(task, now = new Date(), { allowPast = false } = {}) {
  const { name, projectDir, triggerTime, days, prompt, tool, model, runDate, branch, isolation } = task;
  if (typeof name !== 'string' || !name.trim()) return 'TASK NAME is required';
  const folderProblem = projectDirError(projectDir);
  if (folderProblem) return folderProblem;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(triggerTime)) return 'TRIGGER TIME must be HH:MM';
  if (!Array.isArray(days)) return 'DAYS must be an array';
  if (days.length === 0) {
    const at = parseRunDate(runDate, triggerTime);
    if (!at) return 'RUN DATE must be a valid date (YYYY-MM-DD)';
    if (at <= now && !allowPast) return 'RUN DATE and TRIGGER TIME are in the past';
  } else if (days.includes('daily')) {
    if (days.length !== 1) return 'DAYS must be either daily or specific weekdays';
  } else {
    const seen = new Set();
    for (const day of days) {
      if (!WEEK_DAYS.includes(day)) return `Invalid day: ${day}`;
      if (seen.has(day)) return `Duplicate day: ${day}`;
      seen.add(day);
    }
  }
  if (!Object.hasOwn(TOOLS, tool)) return `Invalid TOOL: ${tool}`;
  const { models } = TOOLS[tool];
  if (typeof model !== 'string' || !FREE_MODEL.test(model) || (models && !model)) return 'Invalid MODEL';
  if (!ISOLATION_MODES.includes(isolation)) return 'Invalid ISOLATION';
  const problem = branchError(branch);
  if (problem) return problem;
  if (typeof prompt !== 'string' || !prompt.trim()) return 'TASK PROMPT is required';
  return null;
}

function branchError(branch) {
  if (!branch) return null;
  if (!isValidBranch(branch)) return 'Invalid BRANCH name';
  return PROTECTED_BRANCHES.includes(branch.toLowerCase()) ? `BRANCH ${branch} is protected; choose another name` : null;
}

const vbsString = value => `"${String(value).replace(/"/g, '""')}"`;

// Runs hidden and hands the runner's exit code back to Task Scheduler.
function renderRunClaudeVbs({ nodePath, runnerPath, taskId, dataDir }) {
  // shell.Run expands %NAME%, so paths travel in variables: their own percent signs stay as they are.
  return [
    'Option Explicit',
    'Dim shell, env, command, rc',
    'Set shell = CreateObject("WScript.Shell")',
    'Set env = shell.Environment("PROCESS")',
    `env("CLAUDE_SCHEDULER_NODE") = ${vbsString(nodePath)}`,
    `env("CLAUDE_SCHEDULER_RUNNER") = ${vbsString(runnerPath)}`,
    `env("CLAUDE_SCHEDULER_RUN_DATA") = ${vbsString(dataDir)}`,
    `command = ${vbsString(`"%CLAUDE_SCHEDULER_NODE%" "%CLAUDE_SCHEDULER_RUNNER%" "${taskId}" --data "%CLAUDE_SCHEDULER_RUN_DATA%"`)}`,
    'If WScript.Arguments.Count > 0 Then command = command & " --retry"',
    'rc = 1',
    'On Error Resume Next',
    'rc = shell.Run(command, 0, True)',
    'If Err.Number <> 0 Then rc = 1',
    'WScript.Quit rc'
  ].join('\r\n');
}

// Windows Script Host reads UTF-16LE with BOM reliably; UTF-8 breaks paths with accents.
function encodeVbs(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

function psSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function psScript(lines) {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    'try {',
    ...lines,
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }'
  ].join('\n');
}

function localStamp(date) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}:00`;
}

function actionLine(vbsPath, flag = '') {
  return `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B //Nologo "' + ${psSingleQuoted(vbsPath)} + '"${flag}')`;
}

const SETTINGS = `New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours ${SCHEDULER_LIMIT_HOURS}) -MultipleInstances IgnoreNew -StartWhenAvailable -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`;

function renderPowerShellTaskScript(task, vbsPath) {
  const { days, triggerTime, runDate, taskSchedulerName } = task;
  let trigger;
  if (days.length === 0) {
    trigger = [`$trigger = New-ScheduledTaskTrigger -Once -At '${runDate}T${triggerTime}:00'`];
  } else {
    const when = days[0] === 'daily' ? '-Daily' : `-Weekly -DaysOfWeek ${days.map(day => POWERSHELL_DAYS[day]).join(',')}`;
    trigger = [`$trigger = New-ScheduledTaskTrigger ${when} -At "${triggerTime}"`];
  }
  return psScript([
    actionLine(vbsPath),
    ...trigger,
    // Without a UTC offset Windows keeps the local time when the clocks change.
    "$trigger.StartBoundary = ([datetime]$trigger.StartBoundary).ToString('s')",
    `$settings = ${SETTINGS}`,
    `$null = Register-ScheduledTask -TaskName ${psSingleQuoted(taskSchedulerName)} -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force`
  ]);
}

function renderRetryScript(task, vbsPath, attempt, at) {
  const stamp = localStamp(at);
  return psScript([
    actionLine(vbsPath, ' retry'),
    `$trigger = New-ScheduledTaskTrigger -Once -At '${stamp}'`,
    `$trigger.StartBoundary = '${stamp}'`,
    `$trigger.EndBoundary = '${localStamp(new Date(at.getTime() + 7 * 86400000))}'`,
    `$settings = ${SETTINGS} -DeleteExpiredTaskAfter (New-TimeSpan -Days 1)`,
    `$null = Register-ScheduledTask -TaskName ${psSingleQuoted(`${task.taskSchedulerName}-retry${attempt}`)} -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force`
  ]);
}

const AUTH_FAILURE = /failed to authenticate|not logged in|please run \/login|401 (oauth|unauthorized)|oauth (access )?token (has expired|is invalid)/i;
const QUOTA_FAILURE = /(hit|reached|exceeded) (your|the) [\w -]*limit|usage limit reached|rate.?limit(ed| exceeded)|quota exceeded/i;
const NETWORK_FAILURE = /unable to connect|connectionrefused|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|network error/i;

const AUTH_MESSAGE = /^(failed to authenticate\b|not logged in\b.*\/login|please run \/login|(api error: )?401 (oauth|unauthorized))/im;
const QUOTA_MESSAGE = /^(you.ve (hit|reached|exceeded) your [\w -]*limit|claude( ai)? usage limit reached|[\w-]+ limit reached\b.*reset|api error: (429|rate limit))/im;

function classifyResult({ code, output = '', timedOut = false }) {
  const fail = (kind, retry = true) => ({ ok: false, kind, retry });
  if (timedOut) return fail('timeout');
  const text = output.trim();
  if (code === 0) {
    // A CLI can print a login or limit message and still exit 0. Only trust its exact messages in a
    // short output, so that a report about logins or limits is not mistaken for a failure.
    if (text.length < 300 && AUTH_MESSAGE.test(text)) return fail('auth', false);
    if (text.length < 300 && QUOTA_MESSAGE.test(text)) return fail('quota');
    return { ok: true, kind: null, retry: false };
  }
  const tail = text.slice(-2000);
  if (AUTH_FAILURE.test(tail)) return fail('auth', false);
  if (QUOTA_FAILURE.test(tail)) return fail('quota');
  return fail(NETWORK_FAILURE.test(tail) ? 'network' : 'error');
}

function retryDelayMinutes(attempt) {
  return RETRY_DELAYS_MINUTES[attempt - 1] ?? null;
}

module.exports = {
  TASK_PREFIX, LEGACY_TASK_NAME, SCHEDULER_LIMIT_HOURS, DEFAULT_PROMPT, WEEK_DAYS, TOOLS,
  validateTaskInput, projectDirError, branchError, parseRunDate, buildToolArgs, buildPrompt,
  renderRunClaudeVbs, encodeVbs, renderPowerShellTaskScript, renderRetryScript, psScript, psSingleQuoted,
  classifyResult, retryDelayMinutes
};
