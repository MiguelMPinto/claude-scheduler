'use strict';
const { execFile } = require('child_process');
const { renderPowerShellTaskScript, renderRetryScript, psScript, psSingleQuoted, TASK_PREFIX, LEGACY_TASK_NAME } = require('./lib');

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
    remove: name => removeMatching(`$_.TaskName -eq ${psSingleQuoted(name)}`),
    // Every task this app or its older version created, one "name<TAB>state" per line.
    list: async () => {
      const out = await run(psScript([
        `Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -like '${TASK_PREFIX}*' -or $_.TaskName -eq '${LEGACY_TASK_NAME}' } | ForEach-Object { $_.TaskName + "\`t" + $_.State }`
      ]));
      return out.split(/\r?\n/).filter(Boolean).map(line => {
        const [name, state] = line.split('\t');
        return { name, state };
      });
    }
  };
}

module.exports = { createScheduler };
