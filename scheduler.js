'use strict';
const { execFile } = require('child_process');
const { renderPowerShellTaskScript, renderRetryScript, renderWatchScript, WATCH_MINUTES, psScript, psSingleQuoted, TASK_PREFIX, LEGACY_TASK_NAME } = require('./lib');

function runPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout.trim());
        reject(new Error(stderr.trim() || error.message));
      });
  });
}

const NEVER_RAN = 267011;
// Without an offset, JavaScript reads the time as local, which is what Windows means.
const toIso = local => (local ? new Date(local).toISOString() : null);

function createScheduler({ vbsPath, run = runPowerShell }) {
  const removeMatching = filter => run(psScript([
    `Get-ScheduledTask -TaskPath '\\' | Where-Object { ${filter} } | Unregister-ScheduledTask -Confirm:$false`
  ]));
  return {
    register: task => run(renderPowerShellTaskScript(task, vbsPath(task.id))),
    // Also removes the retries of this task.
    unregister: task => {
      const name = psSingleQuoted(task.taskSchedulerName);
      return removeMatching(`$_.TaskName -eq ${name} -or $_.TaskName -like (${name} + '-retry*')`);
    },
    unregisterRetries: task => removeMatching(`$_.TaskName -like (${psSingleQuoted(task.taskSchedulerName)} + '-retry*')`),
    disable: task => run(psScript([`$null = Disable-ScheduledTask -TaskName ${psSingleQuoted(task.taskSchedulerName)}`])),
    registerRetry: (task, attempt, at) => run(renderRetryScript(task, vbsPath(task.id), attempt, at)),
    unregisterRetry: (task, attempt) => removeMatching(`$_.TaskName -eq ${psSingleQuoted(`${task.taskSchedulerName}-retry${attempt}`)}`),
    // Its name is one of a retry, so whatever removes the retries removes it too.
    registerWatch: task => run(renderWatchScript(task, vbsPath(task.id), new Date(Date.now() + WATCH_MINUTES * 60000))),
    unregisterWatch: task => removeMatching(`$_.TaskName -eq ${psSingleQuoted(`${task.taskSchedulerName}-retry-watch`)}`),
    remove: name => removeMatching(`$_.TaskName -eq ${psSingleQuoted(name)}`),
    // What Windows really has booked for this app or its older version.
    list: async () => JSON.parse(await run(psScript([
      `$tasks = @(Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -like '${TASK_PREFIX}*' -or $_.TaskName -eq '${LEGACY_TASK_NAME}' })`,
      '$entries = @(foreach ($task in $tasks) {',
      '  $info = $null',
      // One task that cannot be read must not hide the others.
      '  try { $info = $task | Get-ScheduledTaskInfo } catch { }',
      '  [pscustomobject]@{',
      '    name = $task.TaskName; state = [string]$task.State; lastResult = $info.LastTaskResult',
      "    nextRun = $(if ($info.NextRunTime) { $info.NextRunTime.ToString('s') })",
      "    lastRun = $(if ($info.LastRunTime) { $info.LastRunTime.ToString('s') })",
      '  }',
      '})',
      'ConvertTo-Json -InputObject $entries -Compress'
    ]))).map(({ name, state, nextRun, lastRun, lastResult }) => {
      const ran = lastRun && lastResult !== NEVER_RAN && new Date(lastRun).getFullYear() >= 2000;
      return { name, state, nextRun: toIso(nextRun), lastRun: ran ? toIso(lastRun) : null, lastResult: ran ? lastResult : null };
    })
  };
}

module.exports = { createScheduler };
