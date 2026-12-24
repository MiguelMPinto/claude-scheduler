'use strict';
const fs = require('fs');
const path = require('path');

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

// Tools whose past sessions this app can read.
const SESSION_TOOLS = ['claude', 'codex', 'copilot'];
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const withNote = ({ note, prompt }) => `${note}\n\n${prompt}`;
const firstLine = text => String(text).trim().split(/\r?\n/)[0].slice(0, 200);

// One adapter per CLI. The prompt always goes through stdin, never through the command line.
// event() turns one line of JSON output into text for the log and collects the results in "summary".
// Each permission mode has an id, a name and what it means when nobody is there to answer. The first is the default.
const BYPASS = ['bypass', 'Bypass permissions', 'Never asks. It can run any command on this computer.'];
const CLAUDE_MODES = { auto: 'auto', acceptEdits: 'acceptEdits', plan: 'plan' };
const CODEX_MODES = {
  sandbox: ['--sandbox', 'workspace-write'], auto: ['--approve-for-me'], 'read-only': ['--sandbox', 'read-only'],
  bypass: ['--dangerously-bypass-approvals-and-sandbox']
};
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
    permissions: [
      BYPASS,
      ['auto', 'Auto', 'Claude checks each action and refuses the risky ones.'],
      ['acceptEdits', 'Accept edits', 'Edits files. Most commands are refused, so tests may not run.'],
      ['plan', 'Plan only', 'Reads the project and writes a plan. It changes nothing.']
    ],
    efforts: EFFORTS,
    canFork: true,
    reportsUsage: true,
    install: { command: null, url: 'https://code.claude.com/docs' },
    blockPush: true,
    args: ({ model, effort, permissions, usageLimit, note, sessionId }) => [
      '-p', '--model', model, ...(effort ? ['--effort', effort] : []),
      ...(CLAUDE_MODES[permissions] ? ['--permission-mode', CLAUDE_MODES[permissions]] : ['--dangerously-skip-permissions']),
      '--disallowedTools', 'Bash(git push)', 'Bash(git push *)', 'PowerShell(git push)', 'PowerShell(git push *)',
      'Bash(gh pr merge *)', 'PowerShell(gh pr merge *)',
      '--output-format', 'stream-json', '--verbose', ...(usageLimit ? [] : ['--max-turns', String(MAX_TURNS)]), '--append-system-prompt', note,
      ...(sessionId ? ['--resume', sessionId, '--fork-session'] : [])
    ],
    event: (line, summary) => {
      if (line.type === 'system' && line.subtype === 'init') Object.assign(summary, { sessionId: line.session_id, model: line.model });
      if (line.type === 'rate_limit_event') {
        const percent = window => Math.floor((window?.utilization || 0) * 100 + 0.001);
        const { five_hour: hours, seven_day: week } = line.rate_limit_info.unifiedWindows;
        summary.usage = { fiveHour: percent(hours), weekly: percent(week) };
      }
      if (line.type === 'assistant') {
        summary.usedTool ||= line.message.content.some(block => block.type === 'tool_use');
        return line.message.content.map(block => {
          if (block.type === 'text') return `${block.text}\n`;
          return block.type === 'tool_use' ? `> ${block.name}\n` : '';
        }).join('');
      }
      if (line.type === 'result') {
        const { usage } = line;
        const failed = line.is_error || line.subtype !== 'success';
        summary.finished = true;
        summary.text = line.result || '';
        summary.error = failed ? line.errors?.join('\n') || line.result || line.subtype : null;
        summary.costUsd = line.total_cost_usd ?? null;
        if (usage) {
          summary.tokens = {
            input: usage.input_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0),
            output: usage.output_tokens
          };
        }
        if (failed) return `${summary.error}\n`;
      }
      return '';
    }
  },
  codex: {
    label: 'Codex',
    command: 'codex',
    models: null,
    defaultModel: '',
    permissions: [
      ['sandbox', 'Sandbox', 'Changes only the project folder, without network.'],
      ['auto', 'Auto', 'The same sandbox. An automatic review decides what may leave it.'],
      ['read-only', 'Read only', 'Reads the project. It changes nothing.'],
      BYPASS
    ],
    efforts: EFFORTS,
    canFork: true,
    install: { command: 'npm install -g @openai/codex', url: 'https://github.com/openai/codex' },
    // Its sandbox has no network, and it may drop variables with KEY in their name, which would break git.
    blockPush: false,
    // It has no option for extra instructions, and its sandbox cannot write to the git data of a worktree.
    prompt: ({ note, isolated, prompt }) => withNote({ note: `${note}${isolated ? ' Do not commit: your changes are committed for you when you finish.' : ''}`, prompt }),
    args: ({ model, effort, permissions, sessionId }) => [
      'exec', '--json', '--skip-git-repo-check', ...(CODEX_MODES[permissions] || CODEX_MODES.sandbox),
      ...(model ? ['--model', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      ...(sessionId ? ['fork', sessionId] : []), '-'
    ],
    event: (line, summary) => {
      if (line.type === 'thread.started') summary.sessionId = line.thread_id;
      if (line.type === 'turn.completed') {
        // An earlier "error" may only have announced a reconnection.
        summary.error = null;
        summary.finished = true;
        summary.tokens = { input: line.usage.input_tokens, output: line.usage.output_tokens };
      }
      if (line.type === 'turn.failed' || line.type === 'error') {
        summary.error = line.error?.message || line.message || 'Codex reported an error';
        return `${summary.error}\n`;
      }
      if (line.type !== 'item.completed') return '';
      const { type, text, command, message } = line.item;
      if (type === 'agent_message') {
        summary.text = text;
        return `${text}\n`;
      }
      if (type === 'command_execution') return `> ${firstLine(command)}\n`;
      return type === 'error' ? `Warning: ${message}\n` : '';
    }
  },
  copilot: {
    label: 'GitHub Copilot',
    command: 'copilot',
    permissions: [BYPASS],
    models: null,
    defaultModel: '',
    efforts: EFFORTS,
    canFork: false,
    install: { command: 'npm install -g @github/copilot', url: 'https://docs.github.com/en/copilot/how-tos/copilot-cli' },
    blockPush: true,
    prompt: withNote,
    // No -p: with it, piped input is ignored.
    args: ({ model, effort }) => [
      '--allow-all', '--no-ask-user', '--no-auto-update', '--no-color',
      '--deny-tool=shell(git push)', '--deny-tool=shell(gh pr merge)',
      ...(model ? [`--model=${model}`] : []), ...(effort ? [`--effort=${effort}`] : [])
    ],
    failures: { auth: /no authentication information found/i, quota: /no quota|premium requests|AI credits/i }
  },
  antigravity: {
    label: 'Antigravity',
    command: 'agy',
    permissions: [BYPASS],
    models: null,
    defaultModel: '',
    efforts: EFFORTS,
    canFork: false,
    install: { command: null, url: 'https://antigravity.google/docs/getting-started?tab=cli' },
    blockPush: true,
    prompt: withNote,
    input: text => `${JSON.stringify({ event: 'user', message: { content: text } })}\n`,
    args: ({ model, effort }) => [
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions',
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])
    ],
    event: (line, summary) => {
      if (line.event === 'init') Object.assign(summary, { sessionId: line.conversation_id, model: line.init?.model || null });
      if (line.event === 'step_update') {
        const { text_delta: text, tool_name: tool, state } = line.step_update;
        return text || (tool && state === 'DONE' ? `\n> ${tool}\n` : '');
      }
      if (line.event === 'result') {
        const { status, response, error, usage } = line.result;
        summary.finished = true;
        summary.text = response || '';
        summary.error = status === 'SUCCESS' ? null : error?.message || (typeof error === 'string' && error) || `Antigravity ended with status ${status}`;
        if (usage) summary.tokens = { input: usage.input_tokens, output: usage.output_tokens };
        return summary.error ? `\n${summary.error}\n` : '\n';
      }
      return '';
    },
    failures: { auth: /authentication required/i, quota: /RESOURCE_EXHAUSTED|quota/i }
  },
  gemini: {
    label: 'Gemini CLI',
    command: 'gemini',
    permissions: [BYPASS],
    models: null,
    defaultModel: '',
    efforts: [],
    canFork: false,
    install: { command: 'npm install -g @google/gemini-cli', url: 'https://github.com/google-gemini/gemini-cli' },
    blockPush: true,
    args: ({ model, note }) => ['--approval-mode=yolo', '--skip-trust', ...(model ? ['--model', model] : []), '-p', note]
  }
};

function runNote(task, branch) {
  const place = task.isolation === 'none'
    ? 'You are running unattended. Do not push.'
    : `You are running unattended in an isolated git worktree on branch ${branch}. Stay on this branch. Do not push or merge.`;
  if (!task.usageLimit) return place;
  return `${place} You are ended without warning when the 5-hour or the weekly usage reaches ${task.usageLimit} percent. `
    + 'The file named in the environment variable CLAUDE_SCHEDULER_USAGE has the current percentages: read it between steps. '
    + `Commit after each finished step. From ${task.usageLimit - 5} percent on, start nothing new: commit and write down what is left.`;
}

function buildToolArgs(task, branch, { sessionId = null } = {}) {
  return TOOLS[task.tool].args({ model: task.model, effort: task.effort, permissions: task.permissions, usageLimit: task.usageLimit, note: runNote(task, branch), sessionId });
}

// The text for stdin.
function buildInput(task, branch, contextText = '') {
  const { prompt: withInstructions, input } = TOOLS[task.tool];
  const prompt = contextText ? `${contextText}\n\nTask:\n${task.prompt}` : task.prompt;
  const text = withInstructions ? withInstructions({ note: runNote(task, branch), isolated: task.isolation !== 'none', prompt }) : prompt;
  return input ? input(text) : text;
}

// With one of these set, as inside a git hook, every git command would work on that repository instead.
const REPOSITORY_VARIABLE = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SHALLOW_FILE|GRAFT_FILE)$/i;
const withoutRepository = env => Object.fromEntries(Object.entries(env).filter(([name]) => !REPOSITORY_VARIABLE.test(name)));

const PUSH_ADDRESSES = ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/', 'https://', 'ssh://', 'git@'];

// Points the agent's pushes at an address that does not exist. Fetching still works.
// It is a guard rail, not a sandbox: an agent with full permissions can undo it.
function agentEnv(task, env) {
  const clean = withoutRepository(env);
  if (!TOOLS[task.tool].blockPush) return clean;
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  const blocked = { ...clean, GIT_CONFIG_COUNT: String(first + PUSH_ADDRESSES.length) };
  PUSH_ADDRESSES.forEach((address, i) => {
    blocked[`GIT_CONFIG_KEY_${first + i}`] = 'url.file:///push-disabled-by-claude-scheduler/.pushInsteadOf';
    blocked[`GIT_CONFIG_VALUE_${first + i}`] = address;
  });
  return blocked;
}

// A relative path would mean one folder for the server and another for Task Scheduler.
function projectDirError(dir) {
  if (!dir) return 'Choose a project folder';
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
  if (typeof name !== 'string' || !name.trim()) return 'Enter a task name';
  const folderProblem = projectDirError(projectDir);
  if (folderProblem) return folderProblem;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(triggerTime)) return 'Choose a time (HH:MM)';
  if (!Array.isArray(days)) return 'DAYS must be an array';
  if (days.length === 0) {
    const at = parseRunDate(runDate, triggerTime);
    if (!at) return 'Choose a valid date';
    if (at <= now && !allowPast) return 'The date and time are in the past';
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
  if (typeof prompt !== 'string' || !prompt.trim()) return 'Enter what the task should do';
  return optionError(task);
}

// Tasks saved by older versions have none of these.
function optionError({ tool, effort, permissions, usageLimit, context, session, github, isolation, stayAwake }) {
  if (effort && !TOOLS[tool].efforts.includes(effort)) return 'Invalid EFFORT';
  if (permissions && !TOOLS[tool].permissions.some(([id]) => id === permissions)) return 'Invalid PERMISSIONS';
  const percentage = Number.isInteger(usageLimit) && usageLimit >= 10 && usageLimit <= 95 && TOOLS[tool].reportsUsage;
  if (usageLimit !== undefined && usageLimit !== 0 && !percentage) return 'Invalid USAGELIMIT';
  if (context !== undefined && typeof context !== 'boolean') return 'Invalid CONTEXT';
  if (session && !(SESSION_TOOLS.includes(session.tool) && UUID.test(session.id))) return 'Invalid SESSION';
  if (github !== undefined && typeof github !== 'boolean') return 'Invalid GITHUB';
  if (stayAwake !== undefined && typeof stayAwake !== 'boolean') return 'Invalid STAYAWAKE';
  return github && isolation === 'none' ? 'GITHUB needs a separate git branch' : null;
}

function branchError(branch) {
  if (!branch) return null;
  if (!isValidBranch(branch)) return 'Invalid BRANCH name';
  return PROTECTED_BRANCHES.includes(branch.toLowerCase()) ? `BRANCH ${branch} is protected; choose another name` : null;
}

const vbsString = value => `"${String(value).replace(/"/g, '""')}"`;

// Runs hidden and hands the runner's exit code back to Task Scheduler. It outlives a runner that is
// ended from outside, so it also writes that code down, with the start it belongs to. Only a start that
// became a run does: one that did nothing must leave the record of an interrupted run alone.
function renderRunClaudeVbs({ nodePath, runnerPath, taskId, dataDir }) {
  // shell.Run expands %NAME%, so paths travel in variables: their own percent signs stay as they are.
  return [
    'Option Explicit',
    'Dim shell, env, command, rc, launch, files, seen, record',
    'Set shell = CreateObject("WScript.Shell")',
    'Set env = shell.Environment("PROCESS")',
    `env("CLAUDE_SCHEDULER_NODE") = ${vbsString(nodePath)}`,
    `env("CLAUDE_SCHEDULER_RUNNER") = ${vbsString(runnerPath)}`,
    `env("CLAUDE_SCHEDULER_RUN_DATA") = ${vbsString(dataDir)}`,
    `command = ${vbsString(`"%CLAUDE_SCHEDULER_NODE%" "%CLAUDE_SCHEDULER_RUNNER%" "${taskId}" --data "%CLAUDE_SCHEDULER_RUN_DATA%"`)}`,
    'Randomize',
    'launch = CStr(CDbl(Now)) & "-" & CStr(Int(Rnd * 1000000000))',
    'env("CLAUDE_SCHEDULER_LAUNCH") = launch',
    // Without this the runner books no watch: an older VBS would start it as a retry.
    'env("CLAUDE_SCHEDULER_WATCH") = "1"',
    'If WScript.Arguments.Count > 0 Then command = command & " --" & WScript.Arguments(0)',
    'rc = 1',
    'On Error Resume Next',
    'rc = shell.Run(command, 0, True)',
    'If Err.Number <> 0 Then rc = 1',
    'Set files = CreateObject("Scripting.FileSystemObject")',
    'seen = ""',
    `seen = files.OpenTextFile(${vbsString(path.join(dataDir, 'state', `${taskId}.json`))}).ReadAll`,
    'If InStr(seen, Chr(34) & launch & Chr(34)) > 0 Then',
    `  Set record = files.CreateTextFile(${vbsString(path.join(dataDir, 'state', `${taskId}.exit`))}, True)`,
    '  record.WriteLine launch',
    '  record.WriteLine rc',
    '  record.Close',
    'End If',
    'WScript.Quit rc'
  ].join('\r\n');
}

// Starts the helper that keeps the computer awake after a sign-in, from the Startup folder. The paths travel
// in variables, as in the script above. Whatever fails, nothing is shown.
function renderAwakeVbs({ nodePath, scriptPath, dataDir, startupDir }) {
  return [
    "' Claude Scheduler: keeps the computer awake before a task. The app removes this file when no task needs it.",
    'On Error Resume Next',
    'Set shell = CreateObject("WScript.Shell")',
    'Set env = shell.Environment("PROCESS")',
    `env("CLAUDE_SCHEDULER_NODE") = ${vbsString(nodePath)}`,
    `env("CLAUDE_SCHEDULER_AWAKE") = ${vbsString(scriptPath)}`,
    `env("CLAUDE_SCHEDULER_RUN_DATA") = ${vbsString(dataDir)}`,
    `env("CLAUDE_SCHEDULER_STARTUP_DIR") = ${vbsString(startupDir)}`,
    `shell.Run ${vbsString('"%CLAUDE_SCHEDULER_NODE%" "%CLAUDE_SCHEDULER_AWAKE%" --data "%CLAUDE_SCHEDULER_RUN_DATA%" --startup "%CLAUDE_SCHEDULER_STARTUP_DIR%"')}, 0, False`
  ].join('\r\n');
}

// Windows Script Host reads UTF-16LE with BOM reliably; UTF-8 breaks paths with accents.
function encodeVbs(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

// PowerShell treats the curly quotes like the straight one.
function psSingleQuoted(value) {
  return `'${String(value).replace(/['\u2018-\u201b]/g, '$&$&')}'`;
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

const WATCH_MINUTES = 10;

// Looks, every few minutes while a run lasts, for a run that stopped without ending. It does not wake the
// computer: a run in progress keeps it awake, and after a shutdown the next look is soon enough.
function renderWatchScript(task, vbsPath, from) {
  const stamp = localStamp(from);
  return psScript([
    actionLine(vbsPath, ' watch'),
    `$trigger = New-ScheduledTaskTrigger -Once -At '${stamp}' -RepetitionInterval (New-TimeSpan -Minutes ${WATCH_MINUTES}) -RepetitionDuration (New-TimeSpan -Days 7)`,
    `$trigger.StartBoundary = '${stamp}'`,
    `$trigger.EndBoundary = '${localStamp(new Date(from.getTime() + 7 * 86400000))}'`,
    `$settings = ${SETTINGS.replace(' -WakeToRun', '')} -DeleteExpiredTaskAfter (New-TimeSpan -Days 1)`,
    `$null = Register-ScheduledTask -TaskName ${psSingleQuoted(`${task.taskSchedulerName}-retry-watch`)} -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force`
  ]);
}

const AUTH_FAILURE = /failed to authenticate|not logged in|please run \/login|401 (oauth|unauthorized)|oauth (access )?token (has expired|is invalid)/i;
const QUOTA_FAILURE = /(hit|reached|exceeded) (your|the) [\w -]*limit|usage limit reached|rate.?limit(ed| exceeded)|quota exceeded/i;
const NETWORK_FAILURE = /unable to connect|connectionrefused|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|network error/i;

const AUTH_MESSAGE = /^(failed to authenticate\b|not logged in\b.*\/login|please run \/login|(api error: )?401 (oauth|unauthorized))/im;
const QUOTA_MESSAGE = /^(you.ve (hit|reached|exceeded) your [\w -]*limit|claude( ai)? usage limit reached|[\w-]+ limit reached\b.*reset|api error: (429|rate limit))/im;

// "error" is what the CLI itself reported as the reason of its failure, if it can tell.
// The start of a text, without half of a character such as an emoji at its end.
const cut = (text, length) => text.slice(0, length).replace(/[\ud800-\udbff]$/, '');

function classifyResult({ tool, code, output = '', error = null, timedOut = false, answered = true }) {
  const fail = (kind, retry = true) => ({ ok: false, kind, retry });
  if (timedOut) return fail('timeout');
  const text = output.trim();
  if (code === 0 && !error) {
    // A CLI can print a login or limit message and still exit 0. Only trust its exact messages in a
    // short output, so that a report about logins or limits is not mistaken for a failure.
    if (text.length < 300 && AUTH_MESSAGE.test(text)) return fail('auth', false);
    if (text.length < 300 && QUOTA_MESSAGE.test(text)) return fail('quota');
    return answered ? { ok: true, kind: null, retry: false } : fail('error');
  }
  const tail = error || text.slice(-2000);
  const { auth, quota } = TOOLS[tool]?.failures || {};
  if (AUTH_FAILURE.test(tail) || auth?.test(tail)) return fail('auth', false);
  // The exact message in plain text counts even when the events say only that the CLI stopped early.
  if (QUOTA_FAILURE.test(tail) || quota?.test(tail) || QUOTA_MESSAGE.test(text.slice(-2000))) return fail('quota');
  return fail(NETWORK_FAILURE.test(tail) ? 'network' : 'error');
}

function retryDelayMinutes(attempt) {
  return RETRY_DELAYS_MINUTES[attempt - 1] ?? null;
}

module.exports = {
  TASK_PREFIX, LEGACY_TASK_NAME, SCHEDULER_LIMIT_HOURS, DEFAULT_PROMPT, WEEK_DAYS, TOOLS, SESSION_TOOLS, UUID, PROTECTED_BRANCHES,
  validateTaskInput, projectDirError, branchError, parseRunDate, buildToolArgs, buildInput, agentEnv, withoutRepository,
  renderRunClaudeVbs, renderAwakeVbs, encodeVbs, renderPowerShellTaskScript, renderRetryScript, renderWatchScript, WATCH_MINUTES, psScript, psSingleQuoted,
  classifyResult, retryDelayMinutes, cut
};
