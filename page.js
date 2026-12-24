'use strict';
const dayDefs = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];
const TOKEN = document.querySelector('meta[name="scheduler-token"]').content;
const OTHER_MODEL = 'other:'; // not a valid model name
const HOUR = 3600000;
const SCHEDULE_REFRESH = 5 * 60000;
const PENDING_REFRESH = 30000;
const CHECKS_REFRESH = 10 * 60000; // a later check can still fail after the first ones passed
const CHECKS_FRESH = 60000;
const SESSION_LIMIT = 50; // the server lists no more than this

let tasks = [];
let tasksState = 'loading'; // loading, ready or failed
let tasksError = '';
let tasksReadAt = null;
let outdated = false; // the server was restarted and no longer accepts this page
let meta = { tools: [], defaultPrompt: '' };
let metaState = 'loading';
let schedule = null; // what Windows has booked: { entries, readAt }, or { error }
const checks = new Map(); // checkKey -> Checks; undefined while the first answer is on its way
const sending = new Set(); // checkKey of the runs being sent to GitHub from this page
const working = new Set(); // actions in progress, so that a second click does nothing
const bookingErrors = new Map(); // task id -> why it could not be booked again
const watching = new Map(); // test runs in progress: task id -> { since, startedAt }

let selectedTaskId = null; // the task in the editor
let formRevision = null; // which version of the task the form shows
let loadedForm = ''; // the form as it was loaded, to notice unsaved changes
let selectedDays = new Set(dayDefs.map(([key]) => key));
let formSession = null;
let project = { state: 'none' }; // of the path in the editor: none, loading, ready or failed
let sessions = { state: 'none', list: [], unsupported: [] };
let projectRequest = 0;
let projectTimer = null;

let detail = null; // the open details: { id, runs, error, logs, open, stamp }
let calendarDate = new Date();
calendarDate.setDate(1);
let selectedCalendarDay = null;
let focusBefore = null; // what had the focus when saving began
let calendarToday = new Date(); // the day that was today when the calendar was last drawn
const openAgendaDays = new Set();
const dialogs = []; // open dialogs, the last one on top

const $ = id => document.getElementById(id);

// ---- building blocks

// Marks that reverse the order of text could make ".env" look like another file.
const visible = text => String(text).replace(/[\u202A-\u202E\u2066-\u2069]/g, mark => `[U+${mark.charCodeAt(0).toString(16).toUpperCase()}]`);
const option = (label, value) => new Option(visible(label), value);

function el(tag, { className, text, key, onclick, ...attributes } = {}, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = visible(text);
  if (key) node.dataset.key = key;
  if (onclick) node.addEventListener('click', onclick);
  for (const [name, value] of Object.entries(attributes)) if (value !== undefined) node.setAttribute(name, visible(value));
  node.append(...children.filter(Boolean));
  return node;
}

const icon = name => el('span', { className: `icon icon-${name}`, 'aria-hidden': 'true' });
const button = (label, onclick, { className = '', ...rest } = {}) =>
  el('button', { type: 'button', className: `button ${className}`.trim(), text: label, onclick, ...rest });
const small = (label, onclick, key, className = '') => button(label, onclick, { className: `button-small ${className}`.trim(), key });

// An icon and a text always come together, so no state depends on colour alone.
const statement = ({ tone, icon: name, text }, ...more) =>
  el('div', { className: `statement ${tone}` }, icon(name), el('span', { className: 'statement-text', text }), ...more);

// Runs an action unless the same one is still in progress.
async function once(key, action) {
  if (working.has(key)) return;
  working.add(key);
  try { await action(); } finally { working.delete(key); }
}

// Redrawing replaces the focused button, so the new one with the same key takes the focus.
// The first click of a double click can put another button or a dialog under the pointer.
let lastClick = null;
function ignoreStrayClick(event) {
  if (!event.detail) return; // the keyboard
  const button = event.target.closest?.('button, a, dialog');
  const click = { at: event.timeStamp, x: event.clientX, y: event.clientY, on: button?.dataset.key ?? button };
  const before = lastClick;
  const again = before && click.at - before.at < 500 && Math.hypot(click.x - before.x, click.y - before.y) < 10;
  const stray = Boolean(again && button && click.on !== before.on);
  if (!stray) lastClick = click;
  if (!stray) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

// The browser loses the scroll position while parts of the page are replaced.
function keepPlace(draw) {
  const topOf = key => {
    const node = key && [...$('app').querySelectorAll('[data-key]')].find(item => item.dataset.key === key);
    return node ? node.getBoundingClientRect().top : null;
  };
  const key = document.activeElement?.dataset?.key;
  const top = topOf(key);
  const { scrollX: x, scrollY: y } = window;
  draw();
  const now = topOf(key);
  if (top !== null && now !== null) window.scrollBy({ top: now - top, behavior: 'instant' });
  else window.scrollTo({ left: x, top: y, behavior: 'instant' });
}

function redraw(container, nodes) {
  if (nodes.length === container.children.length && nodes.every((node, i) => node === container.children[i])) return;
  const key = container.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  container.replaceChildren(...nodes);
  if (key) [...container.querySelectorAll('[data-key]')].find(node => node.dataset.key === key)?.focus({ preventScroll: true });
}

function request(method, url, body) {
  return fetch(url, {
    method,
    headers: { 'X-Scheduler-Token': TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body)
  }).catch(() => { throw new Error('The scheduler is not running. Start it and try again.'); });
}

async function api(method, url, body) {
  const response = await request(method, url, body);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok === false) throw serverError(response, data);
  return data;
}

function serverError(response, data) {
  if (/out of date/.test(data?.error)) outdated = true;
  return Object.assign(new Error(data?.error || `The scheduler answered with error ${response.status}`), { proposal: data?.proposal });
}

function openDialog(dialog) {
  if (dialog.open) return;
  // There, "Test run" would seem to be about the task in the form.
  if (dialog === $('editorDialog')) [...$('notices').children].filter(notice => notice.passing).forEach(notice => notice.remove());
  dialog.showModal();
  dialogs.push(dialog);
  placeNotices();
}

function dialogClosed(dialog) {
  if (dialogs.includes(dialog)) dialogs.splice(dialogs.indexOf(dialog), 1);
  placeNotices();
}

// Everything outside an open dialog is out of reach, so the messages move into it.
function placeNotices() {
  const host = dialogs.at(-1) || document.body;
  if ($('notices').parentNode !== host) host.append($('notices'));
}

// Resolves to true or false. A second question waits until the first one is answered.
let lastQuestion = Promise.resolve();
function ask(question) {
  lastQuestion = lastQuestion.then(() => showQuestion(question));
  return lastQuestion;
}

// "files" are listed between the text and the question.
function showQuestion({ title, text, files = [], question = '', yes, danger = false }) {
  $('askTitle').textContent = visible(title);
  $('askBody').replaceChildren(...[
    text && el('p', { text }), files.length && el('ul', { className: 'files', tabindex: '0' }, ...files.map(file => el('li', { text: file }))),
    files.length > 6 && el('p', { className: 'hint', text: `${count(files.length, 'file')} in total` }), question && el('p', { text: question })
  ].filter(Boolean));
  $('askYes').textContent = yes;
  $('askYes').className = `button ${danger ? 'button-danger' : 'button-primary'}`;
  openDialog($('askDialog'));
  $('askNo').focus();
  ask.openedAt = Date.now();
  return new Promise(resolve => { ask.resolve = resolve; });
}

function answerAsk(answer) {
  if (answer && Date.now() - ask.openedAt < 400) return; // the second half of a double click has not read the question
  const { resolve } = ask;
  ask.resolve = null;
  if ($('askDialog').open) $('askDialog').close();
  resolve?.(answer);
}

function notify(text, { type = 'info', action = null, stay = type === 'error' } = {}) {
  const names = { info: 'info', success: 'check', error: 'cross' };
  const notice = el('div', { className: `notice ${type}`, role: type === 'error' ? 'alert' : undefined },
    icon(names[type]), el('span', { className: 'notice-text', text }));
  if (action) notice.append(small(action.label, () => { notice.remove(); action.run(); }));
  notice.append(small('Dismiss', () => notice.remove(), undefined, 'button-quiet'));
  notice.passing = Boolean(action) && !stay;
  $('notices').append(notice);
  if (!stay) setTimeout(() => notice.remove(), action ? 20000 : 7000);
}

// ---- words

const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;
const sentence = text => String(text || '').trim().replace(/([^.!?])$/, '$1.');
const clock = date => date.toTimeString().slice(0, 5);

function dayText(date, today = new Date()) {
  const shifted = days => Schedule.dateKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() + days));
  const near = { [shifted(-1)]: 'yesterday', [shifted(0)]: 'today', [shifted(1)]: 'tomorrow' }[Schedule.dateKey(date)];
  if (near) return near;
  const far = Math.abs(date - today) > 180 * 24 * HOUR;
  return date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(far ? { year: 'numeric' } : {}) }).replace(',', '');
}

function whenText(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return `${dayText(date)} ${clock(date)}`;
}

function durationText(run) {
  if (!run.startedAt || !run.finishedAt) return '';
  const seconds = Math.round((new Date(run.finishedAt) - new Date(run.startedAt)) / 1000);
  if (!(seconds >= 0)) return ''; // the clock was changed
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function changesText(run) {
  if (run.noChanges) return 'nothing changed';
  if (typeof run.files !== 'number') return '';
  const lines = typeof run.insertions === 'number' ? `, ${count(run.insertions, 'line')} added, ${run.deletions.toLocaleString('en-GB')} removed` : '';
  return `${count(run.files, 'file')} changed${lines}`;
}

function costText(cost) {
  if (!(cost > 0)) return '';
  return `${cost < 0.01 ? 'less than $0.01' : `about $${cost.toFixed(2)}`} at API prices`;
}

function tokensText({ input, output } = {}) {
  return input || output ? `${(input || 0).toLocaleString('en-GB')} in, ${(output || 0).toLocaleString('en-GB')} out` : '';
}

function scheduleText(task) {
  if (!task.days || !task.days.length) return `Once, ${task.runDate || 'no date'}`;
  const days = task.days[0] === 'daily' ? 'Every day' : task.days.map(capital).join(', ');
  return task.repeat ? days : `${days} until done`;
}

function basename(projectDir) {
  return String(projectDir || '').split(/[\\/]/).filter(Boolean).pop() || projectDir || '';
}

const toolLabel = id => meta.tools.find(tool => tool.id === id)?.label || id || 'Claude Code';

const permissionText = (tool, mode) => meta.tools.find(({ id }) => id === tool)?.permissions?.find(([id]) => id === mode)?.[1] || mode;

function modelText(tool, model) {
  const known = meta.tools.find(item => item.id === tool)?.models?.find(([id]) => id === model);
  return known ? known[1] : model || '';
}

function resultText(code) {
  if (code === null || code === undefined) return 'Not run yet';
  if (code === 0) return 'OK';
  if (code === 267009) return 'Running';
  return `Error (0x${(code >>> 0).toString(16).toUpperCase()})`;
}

// ---- state of a task

const isBusy = task => ['running', 'waiting'].includes(task.status);
const isUnreadable = task => task.lastErrorKind === 'unreadable'; // its record, so nobody knows how the run went
const isSending = task => task.lastRun?.publish?.status === 'publishing';

// Finished, stuck without another attempt, or a one-time task whose date has passed.
// The safety retry of an interrupted run can be hours away, so that one may run again before it.
function canRunAgain(task) {
  if (isUnreadable(task)) return false;
  if (!task.enabled || isBusy(task) || (task.nextRetryAt && task.status !== 'interrupted')) return false;
  return (task.done && !task.repeat) || ['failed', 'interrupted'].includes(task.status) || isMissed(task);
}

const isMissed = task => !task.days.length && new Date(`${task.runDate}T${task.triggerTime}`) < new Date();

function nextPlanned(task) {
  const now = new Date();
  if (!Schedule.isPending(task)) return null;
  if (task.days?.length) return Schedule.nextOccurrences([task], now, 8)[0]?.at || null;
  const at = new Date(`${task.runDate}T${task.triggerTime}`);
  return at > now ? at : null;
}

const entriesOf = task => (schedule?.entries || []).filter(entry => entry.taskId === task.id);

// The earliest run that Windows has booked. The page's own calculation fills in while Windows is not read.
function nextRun(task) {
  if (!task.enabled) return null;
  const now = new Date();
  const booked = entriesOf(task).filter(entry => entry.nextRun && entry.state !== 'Disabled').map(entry => new Date(entry.nextRun));
  const retry = task.nextRetryAt ? [new Date(task.nextRetryAt)] : [];
  const soonest = [...booked, ...retry].filter(at => at > now).sort((a, b) => a - b)[0];
  return soonest || nextPlanned(task);
}

// Codes that describe a state, such as "ready" or "running", are not results.
const isFailure = code => code > 0 && !(code >= 267008 && code <= 267013);

// The run that Windows started and that never reached the list of runs, for example because node was moved.
function lostStart(task, entry) {
  if (!entry?.lastRun || !isFailure(entry.lastResult)) return false;
  const started = new Date(entry.lastRun);
  const known = [task.startedAt, task.finishedAt, task.lastDeployed, task.lastRun?.startedAt].filter(Boolean).map(time => new Date(time));
  return known.every(time => time < started - 60000);
}

// What Windows has, compared with what the task needs. A "problem" is something that the user must know.
function windowsState(task) {
  const wait = { state: 'loading', text: 'Reading what Windows has booked' };
  if (!schedule) return wait;
  if (schedule.error) return { state: 'unreadable', text: 'What Windows has booked could not be read' };
  const entries = entriesOf(task);
  const main = entries.find(entry => !entry.retry);
  const wanted = Boolean(nextPlanned(task)) && !isBusy(task) && !isSending(task);
  const running = entries.some(entry => entry.state === 'Running');
  // Saved or finished after Windows was read, so the answer is too old to compare.
  const old = [task.lastDeployed, task.finishedAt].some(time => new Date(time) > new Date(schedule.readAt));
  const problem = (state, text, ...actions) => ({ state, text: [text, bookingErrors.get(task.id)].filter(Boolean).join(' '), problem: true, entry: main, actions });
  const book = { label: 'Book again', run: () => bookAgain(task) };
  const again = { label: 'Run Again', run: () => resetTask(task) };

  if (running) return { state: 'running', text: 'Windows is running it now', entry: main };
  if (task.enabled && !isBusy(task) && !old) {
    if (wanted && !main) return problem('missing', 'Windows has no booking for this task.', book);
    if (wanted && main.state === 'Disabled') return problem('disabled', 'The booking of this task is disabled in Windows.', book);
    if (wanted && main.state !== 'Unknown' && !main.nextRun) return problem('missing', 'Windows has this task, but no next run for it.', book);
    if (lostStart(task, main)) {
      return problem('lost', `Windows started this task ${whenText(main.lastRun)}, and it failed before it could record anything: ${resultText(main.lastResult)}.`, again);
    }
    if (new Date(task.nextRetryAt) > new Date() && !entries.some(entry => entry.retry)) return problem('missing', 'The next attempt is not booked in Windows.', again);
  }
  if (wanted && !main) return wait;
  if (main?.state === 'Unknown') return { state: 'unreadable', text: 'The booking of this task could not be read' };
  if (!entries.length) return { state: 'none', text: 'Nothing booked in Windows' };
  const at = entries.map(entry => entry.nextRun).filter(Boolean).sort()[0];
  return { state: 'booked', text: at ? `Booked in Windows for ${whenText(at)}` : 'Booked in Windows', entry: main || entries[0] };
}

// Only what was recorded: why a process ended is not known.
function howItEnded(run) {
  const seen = run?.lastSeen ? `, last seen ${whenText(run.lastSeen)}` : '';
  if (typeof run?.exitCode === 'number') return `it ended with code ${run.exitCode}${seen}`;
  return seen && `it stopped without warning${seen}`;
}

function statusLine(task) {
  let error = sentence(task.lastError || (task.status === 'interrupted' ? 'The run was interrupted' : 'no reason was recorded'));
  const ended = task.status === 'interrupted' && task.lastRun?.interrupted ? howItEnded(task.lastRun) : '';
  if (ended) error += ` ${sentence(ended[0].toUpperCase() + ended.slice(1))}`;
  const retry = task.nextRetryAt ? ` Next attempt: ${whenText(task.nextRetryAt)}.` : '';
  const subject = task.lastRun?.trigger === 'manual' ? 'Test run finished' : 'Finished';
  const changes = task.lastRun && typeof task.lastRun.files === 'number' && !task.noChanges ? `${count(task.lastRun.files, 'file')} changed` : '';
  const notes = [task.noChanges ? 'nothing changed' : changes, task.warning].filter(Boolean).join('. ');
  const lines = {
    waiting: { tone: 'busy', icon: 'pending', text: 'Waiting for another task on this project' },
    running: { tone: 'busy', icon: 'running', text: `Running since ${whenText(task.startedAt)}` },
    succeeded: { tone: 'neutral', icon: 'check', text: `${subject} ${whenText(task.finishedAt)}${notes && `, ${notes}`}` },
    failed: { tone: 'bad', icon: 'cross', text: `Failed ${whenText(task.finishedAt)}: ${error}${retry}` },
    interrupted: { tone: 'bad', icon: 'cross', text: `${error}${task.warning ? ` ${sentence(task.warning)}` : ''}${retry}` }
  };
  const waits = [task.warning, task.nextRetryAt && `Starts ${whenText(task.nextRetryAt)}`].filter(Boolean).join(' ');
  return statement(lines[task.status] || { tone: 'none', icon: 'planned', text: waits || 'Not run yet' });
}

// ---- verification on GitHub

const checkKey = (task, run) => `${task.id} ${run.startedAt}`;

const githubUrl = url => /^https:\/\/github\.com\//.test(url || '') ? url : null;

function pullRequestLink(url, number) {
  return el('a', { className: 'pull', href: url, target: '_blank', rel: 'noopener noreferrer', text: number ? `Pull request #${number}` : 'Pull request' });
}

// What GitHub says about a run: always a separate statement from its result. Null when there was nothing to verify.
// Only "passed" gets the tone "ok".
function verification(task, run, state) {
  if (!run || run.noChanges) return null;
  const { publish } = run;
  const say = (tone, icon, text, label, run) => ({ tone, icon, text, url: githubUrl(publish?.prUrl), action: label ? { label, run } : undefined });
  const send = () => sendToGitHub(task, run);
  const why = publish?.message || 'GitHub gave no reason.';
  if (sending.has(checkKey(task, run)) || publish?.status === 'publishing') return say('busy', 'pending', 'Sending to GitHub');
  if (!publish) return notSent(task, run, say, send);
  if (publish.status === 'published') return checksStatement(task, run, state, say);
  if (publish.status === 'blocked') {
    return say('warn', 'hand', `Waiting for you: ${why}`, CONFIRMATIONS[publish.reason] && 'Review and send', send);
  }
  // The branch of a run does not change.
  return say('none', 'unverified', `Not verified: ${why}`, publish.reason !== 'protected-branch' && 'Try again', send);
}

function notSent(task, run, say, send) {
  let text = 'this run was not sent to GitHub';
  if (run.notRun) text = 'it did not run';
  else if (run.ok === false) text = 'failed runs are not sent to GitHub';
  else if (run.trigger === 'manual') text = 'test runs are not sent to GitHub';
  else if (!task.github) text = 'GitHub is off for this task';
  return say('none', 'unverified', `Not verified: ${text}`, run.branch && 'Send to GitHub', send);
}

function checksStatement(task, run, state, say) {
  if (!state) return say('busy', 'pending', 'Reading the checks');
  if (state.superseded) return say('none', 'unverified', 'Replaced by a newer run');
  const end = { merged: '. Pull request merged', closed: '. Pull request closed' }[state.prState] || '';
  if (state.state === 'passed') return say('ok', 'verified', `Checks passed${end}`);
  if (state.state === 'failed') return say('bad', 'cross', `Checks failed${state.failed?.length ? `: ${state.failed.join(', ')}` : ''}${end}`);
  if (state.state === 'pending') return say('busy', 'pending', `Checks running${end}`);
  if (state.state === 'none') return say('none', 'unverified', `Not verified: this project has no GitHub checks${end}`, 'Propose a workflow', () => proposeWorkflow(task));
  return say('none', 'unverified', 'Could not read the checks', 'Try again', () => loadChecks(task, run, { refresh: true }));
}

const verificationOf = (task, run) => verification(task, run, run && checks.get(checkKey(task, run)));

// On the list, a failed run only says that it failed. The details also say that it was not sent.
function listVerification(task) {
  if (isBusy(task) || (task.lastRun && !task.lastRun.ok && !task.lastRun.publish)) return null;
  return verificationOf(task, task.lastRun);
}

function verificationNode(result, { withAction = true, key = '' } = {}) {
  return statement(result,
    result.url && pullRequestLink(result.url, result.number),
    withAction && result.action && small(result.action.label, result.action.run, `${key} verify`));
}

const checkRequests = new Map(); // checkKey -> number of the newest request; older answers are ignored

async function loadChecks(task, run, { refresh = false } = {}) {
  const key = checkKey(task, run);
  const number = (checkRequests.get(key) || 0) + 1;
  checkRequests.set(key, number);
  if (!checks.has(key)) checks.set(key, undefined);
  let answer;
  try {
    answer = await api('GET', `/api/tasks/${task.id}/checks?run=${encodeURIComponent(run.startedAt)}${refresh ? '&refresh=1' : ''}`);
  } catch (e) {
    answer = { state: 'unknown', failed: [], message: e.message };
  }
  if (checkRequests.get(key) !== number) return;
  checks.set(key, answer);
  renderAll();
}

// Three at a time: the browser only opens six connections, and the rest of the page needs some.
async function loadMissingChecks(wanted = key => !checks.has(key), options) {
  const queue = tasks.filter(task => task.lastRun?.publish?.status === 'published' && wanted(checkKey(task, task.lastRun)));
  for (const task of queue) if (!checks.has(checkKey(task, task.lastRun))) checks.set(checkKey(task, task.lastRun), undefined);
  const next = async () => { for (let task = queue.shift(); task; task = queue.shift()) await loadChecks(task, task.lastRun, options); };
  await Promise.all([next(), next(), next()]);
}

let lastFullChecks = Date.now();
function rereadChecks() {
  lastFullChecks = Date.now();
  return loadMissingChecks(key => !['merged', 'closed'].includes(checks.get(key)?.prState), { refresh: true });
}

const CONFIRMATIONS = {
  'unpushed-commits': ({ message }) => ({ text: `${message} They will become visible there.` }),
  'task-name': ({ message }) => ({ text: message }),
  secrets: ({ files, message }) => files?.length ? { text: 'Check these files first:', files } : { text: message || 'Something in this run may be a secret.' },
  workflows: ({ files }) => ({ text: 'These workflow files will run on GitHub:', files: files || [] })
};

// The server names one reason at a time, so each one is confirmed on its own. The commit says what the user
// saw: when the branch has changed since, the earlier confirmations no longer count.
const sendToGitHub = (task, run) => once(`send ${task.id}`, async () => {
  const key = checkKey(task, run);
  let { publish } = run;
  let commit, allow = [];
  const mayConfirm = () => publish?.status === 'blocked' && CONFIRMATIONS[publish.reason];
  try {
    do {
      if (mayConfirm()) {
        if (!await ask({ title: 'Review before sending', ...CONFIRMATIONS[publish.reason](publish), question: 'Send anyway?', yes: 'Send to GitHub' })) return;
        if (publish.commit !== commit) allow = [];
        commit = publish.commit;
        allow = [...new Set([...allow, publish.reason])];
      }
      sending.add(key);
      renderAll();
      ({ publish } = await api('POST', `/api/tasks/${task.id}/publish`, { run: run.startedAt, allow, commit }));
      sending.delete(key);
    } while (mayConfirm());
    if (publish.status === 'published') notify(`“${task.name}” was sent to GitHub.`, { type: 'success' });
    else notify(`“${task.name}” was not sent to GitHub: ${publish.message}`, { type: 'error' });
  } catch (e) {
    notify(`“${task.name}” was not sent to GitHub: ${e.message}`, { type: 'error' });
  } finally {
    sending.delete(key);
    checks.delete(key);
    await loadTasks();
    if (detail?.id === task.id) await loadRuns();
  }
});

async function proposeWorkflow(task) {
  const show = (...nodes) => $('workflowBody').replaceChildren(...nodes);
  const send = $('workflowSend');
  const path = task.projectDir;
  proposeWorkflow.path = path;
  send.hidden = true;
  show(el('p', { text: 'Looking at the project…' }));
  openDialog($('workflowDialog'));
  try {
    const { exists, proposal, reason } = await api('GET', `/api/project/workflow?path=${encodeURIComponent(path)}`);
    if (proposeWorkflow.path !== path) return; // another project was opened meanwhile
    if (proposal) {
      showWorkflow(proposal);
      send.hidden = false;
      send.disabled = false;
    } else {
      show(el('p', { text: reason || (exists ? 'This project already has workflows, but none of them checked this pull request.' : 'There is no proposal for this project.') }));
    }
  } catch (e) {
    show(el('p', { text: `The project could not be read: ${e.message}` }));
  }
}

function showWorkflow(proposal) {
  proposeWorkflow.content = proposal.content;
  $('workflowBody').replaceChildren(el('p', { text: 'This opens a pull request that adds one file. GitHub then tests every later run.' }),
    el('p', { className: 'path', text: proposal.file }), el('pre', { className: 'code', tabindex: '0', text: proposal.content }));
}

async function sendWorkflow() {
  $('workflowSend').disabled = true;
  $('workflowSend').textContent = 'Opening…';
  try {
    const { prUrl } = await api('POST', '/api/project/workflow', { path: proposeWorkflow.path, content: proposeWorkflow.content });
    $('workflowSend').hidden = true;
    $('workflowBody').replaceChildren(el('p', { text: 'Pull request opened. Merge it, and later runs will be checked.' }), ...(githubUrl(prUrl) ? [pullRequestLink(prUrl)] : []));
  } catch (e) {
    $('workflowSend').disabled = false;
    sendWorkflow.error?.remove();
    if (e.proposal) showWorkflow(e.proposal);
    sendWorkflow.error = el('p', { className: 'problem', role: 'alert', text: `The pull request could not be opened: ${e.message}` });
    $('workflowBody').append(sendWorkflow.error);
  }
  $('workflowSend').textContent = 'Open pull request';
}

// ---- what needs the user

// Disabled tasks are left out: switching one off is how the user says that it no longer matters.
function attention() {
  const items = [];
  if (outdated) return [{ key: 'reload', title: 'This page is out of date', icon: 'hand', text: 'The scheduler was started again after the page was opened.', actions: [{ label: 'Reload', run: reloadPage }] }];
  if (tasksState === 'failed' && tasks.length) return [{ key: 'connection', title: 'The scheduler does not answer', icon: 'hand', text: 'Runs still start on time, because Windows starts them.', actions: [{ label: 'Try again', run: loadTasks }] }];
  if (tasksState !== 'ready') return items;
  for (const task of tasks.filter(task => task.enabled)) {
    const add = (text, icon, ...actions) => items.push({ key: `${task.id} ${items.length}`, id: task.id, title: task.name, text, icon, actions, url: null });
    const windows = windowsState(task);
    if (windows.problem) add(windows.text, 'hand', ...windows.actions);
    if (isBusy(task)) continue;
    if (['failed', 'interrupted'].includes(task.status) && !task.nextRetryAt) add(sentence(task.lastError || 'No reason was recorded'), 'cross', ...(isUnreadable(task) ? [] : [{ label: 'Run Again', run: () => resetTask(task) }]));
    if (task.status === 'pending' && task.warning) add(task.warning, 'hand');
    if (task.status === 'pending' && !task.nextRetryAt && isMissed(task)) add('Its date has passed and it did not run.', 'hand', { label: 'Run Again', run: () => resetTask(task) });
    const result = listVerification(task);
    if (result && needsUser(task, result)) {
      add(result.text, result.icon, ...(result.action ? [result.action] : []));
      items.at(-1).url = result.url;
      items.at(-1).number = task.lastRun.publish?.prNumber;
    }
  }
  return [...items, ...windowsAttention()];
}

// "unavailable" is a fact about the project, unless the user only has to install or sign in to something.
function needsUser(task, result) {
  const { publish } = task.lastRun;
  if (!publish) return false;
  if (publish.status === 'published') return result.tone === 'bad' && !['merged', 'closed'].includes(checks.get(checkKey(task, task.lastRun)).prState);
  return ['blocked', 'failed'].includes(publish.status) || ['gh-missing', 'gh-signed-out'].includes(publish.reason);
}

function windowsAttention() {
  if (schedule?.error) {
    return [{ key: 'schedule', title: 'Windows Task Scheduler', icon: 'hand', text: `The bookings could not be read: ${sentence(schedule.error)}`, actions: [{ label: 'Try again', run: () => loadSchedule({ refresh: true }) }] }];
  }
  return (schedule?.entries || []).filter(entry => !entry.taskId).map(({ name, state }) => ({
    key: `orphan ${name}`, title: name, icon: 'hand',
    text: `Windows has this scheduled task, but it is not in your list. ${state === 'Disabled' ? 'It is disabled, so it will not run.' : 'It may still run.'} If you use another copy of this app, it may belong to that copy.`,
    actions: [{ label: 'Remove', run: () => removeOrphan(name) }]
  }));
}

function summary() {
  if (tasksState === 'loading') return { title: 'Loading your tasks', text: '' };
  if (outdated) return { title: 'Reload this page', text: '' };
  if (tasksState === 'failed' && tasks.length) return { title: 'No answer from the scheduler', text: `${sentence(tasksError)} The list below is from ${clock(tasksReadAt)}.` };
  if (tasksState === 'failed') return { title: 'Your tasks could not be loaded', text: tasksError };
  const waiting = attention().length;
  if (!tasks.length && !waiting) return { title: 'No tasks yet', text: 'Create one, and it runs while you are away.' };
  const allRead = schedule && tasks.every(task => task.lastRun?.publish?.status !== 'published' || checks.get(checkKey(task, task.lastRun)));
  const title = waiting ? `${count(waiting, 'thing')} ${waiting === 1 ? 'needs' : 'need'} you` : allRead ? 'Nothing needs you' : 'Nothing needs you so far';
  return { title, text: summaryText() };
}

function summaryText() {
  const since = Date.now() - 24 * HOUR;
  const runs = tasks.flatMap(task => task.history || []).filter(run => !run.notRun && new Date(run.startedAt) > since);
  const finished = runs.filter(run => run.ok).length;
  const failed = runs.length - finished;
  const running = tasks.filter(task => task.status === 'running').length;
  const unverified = tasks.filter(task => task.lastRun?.ok && listVerification(task)?.tone === 'none').length;
  const next = tasks.map(task => ({ task, at: nextRun(task) })).filter(item => item.at).sort((a, b) => a.at - b.at)[0];
  return [
    running && `${count(running, 'task')} running now.`,
    runs.length ? `In the last 24 hours ${count(finished, 'run')} finished${failed ? ` and ${failed} failed` : ''}.` : 'No runs in the last 24 hours.',
    unverified && `${count(unverified, 'result is', 'results are')} not verified.`,
    next ? `Next: ${next.task.name}, ${whenText(next.at)}.` : 'No run is booked.'
  ].filter(Boolean).join(' ');
}

// ---- drawing the page

let drawn = '';
function renderAll() {
  // Most refreshes change nothing, and redrawing would disturb a selection or a click.
  const state = JSON.stringify([tasks, tasksState, tasksError, outdated, [...checks], [...sending], [...bookingErrors], schedule, meta.tools, new Date().toString().slice(0, 21)]);
  if (state === drawn) return;
  drawn = state;
  $('app').classList.toggle('stale', outdated || (tasksState === 'failed' && tasks.length > 0));
  keepPlace(() => {
    renderSummary();
    renderAttention();
    renderTasks();
    renderAgenda();
    renderCalendar();
    renderDetails();
  });
}

function renderSummary() {
  const { title, text } = summary();
  $('headline').textContent = title;
  $('subline').textContent = visible(text);
  renderStrip();
}

function renderAttention() {
  const items = attention();
  $('attention').hidden = !items.length;
  redraw($('attention'), items.map(item => el('div', { className: 'attention-item' },
    icon(item.icon),
    el('div', { className: 'attention-text' }, el('strong', { text: item.title }), el('span', { text: item.text })),
    el('div', { className: 'attention-actions' },
      item.url && pullRequestLink(item.url, item.number),
      ...item.actions.map(action => small(action.label, action.run, `${item.key} ${action.label}`)),
      item.id && small('Details', () => openDetails(item.id), `${item.key} details`, 'button-quiet')))));
}

// ---- the strip: a stretch of real time, light by day and dark by night, with now in the middle

function stripRange() {
  const reach = (innerWidth < 700 ? 12 : 24) * HOUR;
  const now = Date.now();
  return { from: now - reach, to: now + reach, now, at: time => (time - now + reach) / (2 * reach) * 100 };
}

function stripItems({ from, to, now }) {
  const past = tasks.flatMap(task => (task.history || []).filter(run => !run.notRun).map(run => ({ task, at: new Date(run.startedAt).getTime(), kind: pastKind(task, run) })));
  const running = tasks.filter(task => task.status === 'running' && task.startedAt).map(task => ({ task, at: new Date(task.startedAt).getTime(), kind: 'running' }));
  const planned = Schedule.nextOccurrences(tasks, new Date(now), 2).map(({ task, at }) => ({ task, at: at.getTime(), kind: 'planned' }));
  const retries = tasks.filter(task => task.enabled && task.nextRetryAt).map(task => ({ task, at: new Date(task.nextRetryAt).getTime(), kind: 'planned' }));
  const live = new Set(running.map(item => `${item.task.id} ${item.at}`));
  return [...past.filter(item => !live.has(`${item.task.id} ${item.at}`)), ...running, ...planned, ...retries]
    .filter(item => item.at >= from && item.at <= to).sort((a, b) => a.at - b.at);
}

function pastKind(task, run) {
  if (!run.ok) return 'failed';
  const isLast = task.lastRun?.startedAt === run.startedAt;
  return isLast && verificationOf(task, task.lastRun)?.tone === 'ok' ? 'verified' : 'finished';
}

const MARK_WIDTH = 23; // px, with a little air
const KINDS = {
  failed: ['cross', 'Failed'], verified: ['verified', 'Checks passed'], finished: ['check', 'Finished'], running: ['running', 'Running'], planned: ['planned', 'Planned']
};

function renderStrip() {
  const range = stripRange();
  // Runs closer than a mark is wide are stacked. The ones that went wrong stay visible at the bottom.
  const width = MARK_WIDTH / ($('stripMarks').clientWidth || 1000) * (range.to - range.from);
  const stacks = [];
  for (const item of stripItems(range)) {
    const [first] = stacks.at(-1) || [];
    if (first && item.at - first.at < width && item.at > range.now === first.at > range.now) stacks.at(-1).push(item);
    else stacks.push([item]);
  }
  const order = Object.keys(KINDS);
  const nodes = stacks.map(items => {
    const start = items[0].at;
    items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    const shown = items.length > 4 ? items.slice(0, 3) : items;
    const stack = el('div', { className: 'stack' }, ...shown.map(({ task, at, kind }) => el('button', {
      type: 'button', tabindex: '-1', className: `mark mark-${kind}`, title: `${task.name}\n${KINDS[kind][1]}, ${whenText(at)}`, onclick: () => openDetails(task.id)
    }, icon(KINDS[kind][0]))), items.length > 4 && el('span', { className: 'more', text: `+${items.length - 3}` }));
    stack.style.left = `${range.at(start)}%`;
    return stack;
  });
  $('stripMarks').replaceChildren(el('div', { className: 'now' }, el('span', { text: 'now' })), ...nodes);
  $('stripSky').style.background = sky(range);
  $('stripHours').replaceChildren(...hourLabels(range));
}

function eachHour({ from, to }, action) {
  const time = new Date(from);
  time.setMinutes(0, 0, 0);
  for (; time <= to; time.setHours(time.getHours() + 1)) action(time.getHours(), time.getTime());
}

function sky(range) {
  const colors = { 0: 'night', 5: 'night', 8: 'day', 18: 'day', 21: 'night' };
  const stops = [];
  eachHour({ from: range.from - 6 * HOUR, to: range.to + 6 * HOUR }, (hour, time) => {
    if (colors[hour]) stops.push(`var(--${colors[hour]}) ${range.at(time).toFixed(2)}%`);
  });
  return `linear-gradient(to right, ${stops.join(', ')})`;
}

function hourLabels(range) {
  const labels = [];
  eachHour(range, (hour, time) => {
    const at = range.at(time);
    if (hour % 6 || at < 3 || at > 97) return;
    const midnight = hour === 0;
    const label = el('span', { className: midnight ? 'midnight' : '', text: midnight ? new Date(time).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' }) : `${String(hour).padStart(2, '0')}:00` });
    label.style.left = `${at}%`;
    labels.push(label);
  });
  return labels;
}

// ---- task list

const rows = new Map(); // task id -> { state, node }, so that unchanged rows stay in place

function renderTasks() {
  const list = $('taskList');
  if (!tasks.length) {
    rows.clear();
    return redraw(list, [emptyList()]);
  }
  const sorted = tasks.map(task => ({ task, at: nextRun(task) })).sort((a, b) => isBusy(b.task) - isBusy(a.task) || (a.at || Infinity) - (b.at || Infinity));
  const old = new Map(rows);
  rows.clear();
  const nodes = sorted.map(({ task, at }) => {
    const state = JSON.stringify([task, at && whenText(at), listVerification(task), windowsState(task).text, toolLabel(task.tool), Schedule.dateKey(new Date())]);
    const known = old.get(task.id);
    const row = known?.state === state ? known : { state, node: taskRow(task, at) };
    rows.set(task.id, row);
    return row.node;
  });
  redraw(list, nodes);
}

function emptyList() {
  if (tasksState === 'loading') return el('li', { className: 'empty', text: 'Loading…' });
  if (tasksState === 'failed') return el('li', { className: 'empty' }, el('p', { text: tasksError }), button('Try again', loadTasks, { key: 'reload' }));
  return el('li', { className: 'empty' },
    el('p', { text: 'A task is a prompt, a project folder and a time. The scheduler runs it on its own branch and shows you the result here.' }),
    button('New task', newTask, { className: 'button-primary', key: 'first' }));
}

function departure(task, at) {
  if (isBusy(task)) return ['Now', task.status];
  if (at) return [clock(at), dayText(at)];
  if (!task.enabled) return ['Off', 'will not run'];
  if (task.done) return ['Done', 'no more runs'];
  return ['None', 'no run booked'];
}

function taskRow(task, at) {
  const [big, under] = departure(task, at);
  const result = listVerification(task);
  if (result) result.number = task.lastRun.publish?.prNumber;
  const attended = result && task.enabled && needsUser(task, result); // its action is already at the top of the page
  const windows = windowsState(task);
  const facts = [basename(task.projectDir), toolLabel(task.tool), modelText(task.tool, task.model), task.effort && `${task.effort} effort`, scheduleText(task)];
  return el('li', { className: `task${task.enabled ? '' : ' task-off'}` },
    el('div', { className: `departure${at || isBusy(task) ? '' : ' departure-none'}` }, el('span', { className: 'departure-time', text: big }), el('span', { className: 'departure-day', text: under })),
    el('div', { className: 'task-main' },
      el('button', { type: 'button', className: 'task-name', text: task.name, title: 'Show details', key: `${task.id} name`, onclick: () => openDetails(task.id) }),
      statusLine(task),
      result && verificationNode(result, { withAction: !attended, key: task.id }),
      windows.problem && statement({ tone: 'warn', icon: 'hand', text: windows.text }),
      el('div', { className: 'facts' }, ...facts.filter(Boolean).map((text, i) => el('span', { text, title: i ? undefined : task.projectDir, className: i ? '' : 'fact-project' })))),
    el('button', {
      type: 'button', role: 'switch', className: 'switch', 'aria-checked': String(Boolean(task.enabled)), 'aria-label': `${task.name} enabled`,
      title: task.enabled ? 'Switch off' : 'Switch on', key: `${task.id} switch`, onclick: event => toggleTask(task, event.currentTarget)
    }, el('span')),
    el('div', { className: 'task-actions' },
      canRunAgain(task) && small('Run Again', () => resetTask(task), `${task.id} again`),
      small('Details', () => openDetails(task.id), `${task.id} details`, 'button-quiet'),
      small('Edit', () => openTask(task), `${task.id} edit`, 'button-quiet'),
      small('Delete', () => deleteTask(task), `${task.id} delete`, 'button-quiet button-delete')));
}

// ---- agenda and calendar

const AGENDA_LINES = 5;
const AGENDA_DAYS = 3;

function runLine(task, { time, kind, note }) {
  return el('button', { type: 'button', className: 'line', key: `line ${task.id} ${time} ${note}`, onclick: () => openDetails(task.id) },
    el('span', { className: 'line-time', text: time }),
    el('span', { className: 'line-text' }, el('span', { className: 'line-name', text: task.name, title: task.name }), el('span', { className: 'line-project', text: basename(task.projectDir) })),
    note && statement({ tone: kind === 'failed' ? 'bad' : 'neutral', icon: KINDS[kind][0], text: note }));
}

function renderAgenda() {
  const days = new Map();
  for (const { task, at } of Schedule.nextOccurrences(tasks, new Date(), 14)) {
    const key = Schedule.dateKey(at);
    if (!days.has(key)) days.set(key, []);
    days.get(key).push({ task, at });
  }
  if (!tasks.length && tasksState !== 'ready') return redraw($('agenda'), []);
  if (!days.size) return redraw($('agenda'), [el('p', { className: 'empty', text: 'No enabled task runs in the next 14 days.' })]);
  const wanted = openAgendaDays.has('all') ? Infinity : AGENDA_DAYS;
  const sections = [...days].slice(0, wanted).map(([key, items]) => {
    const all = openAgendaDays.has(key) || items.length <= AGENDA_LINES + 1;
    const shown = all ? items : items.slice(0, AGENDA_LINES);
    return el('section', { className: 'agenda-day' },
      el('h3', { text: capital(dayText(items[0].at)) }),
      ...shown.map(({ task, at }) => runLine(task, { time: clock(at) })),
      !all && small(`Show ${items.length - AGENDA_LINES} more`, () => { openAgendaDays.add(key); renderAgenda(); }, `more ${key}`, 'button-quiet'));
  });
  if (days.size > wanted) sections.push(small('Show all 14 days', () => { openAgendaDays.add('all'); renderAgenda(); }, 'all days'));
  redraw($('agenda'), sections);
}

// Planned runs come from the schedule; past ones only from what really ran.
function pastRuns(day) {
  const key = Schedule.dateKey(day);
  return tasks.flatMap(task => (task.history || [])
    .filter(run => !run.notRun)
    .map(run => ({ task, run, at: new Date(run.startedAt) }))
    .filter(item => Schedule.dateKey(item.at) === key))
    .sort((a, b) => a.at - b.at);
}

function dayRuns(day) {
  return [
    ...pastRuns(day).map(({ task, run, at }) => ({ task, at, kind: run.ok ? 'finished' : 'failed', note: run.ok ? 'Finished' : run.interrupted ? 'Interrupted' : 'Failed' })),
    ...Schedule.plannedOn(tasks, day, new Date()).map(({ task, at }) => ({ task, at, kind: 'planned', note: 'Planned' }))
  ];
}

const sameDate = (a, b) => Boolean(a && b) && Schedule.dateKey(a) === Schedule.dateKey(b);

function renderCalendar() {
  const today = new Date();
  // A page left open overnight still shows today.
  if (!sameDate(today, calendarToday) && sameDate(selectedCalendarDay, calendarToday)) {
    selectedCalendarDay = today;
    calendarDate = new Date(today.getFullYear(), today.getMonth(), 1);
  }
  calendarToday = today;
  const year = calendarDate.getFullYear();
  const month = calendarDate.getMonth();
  if (!selectedCalendarDay || selectedCalendarDay.getMonth() !== month || selectedCalendarDay.getFullYear() !== year) {
    selectedCalendarDay = today.getFullYear() === year && today.getMonth() === month ? today : new Date(year, month, 1);
  }
  $('monthTitle').textContent = calendarDate.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

  const blanks = (new Date(year, month, 1).getDay() + 6) % 7; // the week starts on Monday
  const length = new Date(year, month + 1, 0).getDate();
  redraw($('calendar'), [
    ...dayDefs.map(([, label]) => el('span', { className: 'weekday', text: label })),
    ...Array.from({ length: blanks }, () => el('span')),
    ...Array.from({ length }, (_, i) => calendarDay(new Date(year, month, i + 1), today))
  ]);
  renderDayDetail(selectedCalendarDay);
}

function calendarDay(day, today) {
  const runs = dayRuns(day);
  // A few runs are one dot each. Many are one dot for each kind of run, and their number.
  const kinds = ['failed', 'finished', 'planned'].flatMap(kind => runs.filter(run => run.kind === kind).slice(0, runs.length > 3 ? 1 : 3).map(() => kind));
  const label = `${day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}, ${count(runs.length, 'run')}`;
  return el('button', {
    type: 'button', className: `day${sameDate(day, today) ? ' day-today' : ''}`, key: `day ${day.getDate()}`, 'aria-label': label,
    'aria-pressed': String(sameDate(day, selectedCalendarDay)), 'aria-current': sameDate(day, today) ? 'date' : undefined,
    onclick: () => { selectedCalendarDay = day; renderCalendar(); }
  }, el('span', { className: 'day-number', text: String(day.getDate()) }),
  el('span', { className: 'dots' }, ...kinds.map(kind => el('span', { className: `dot dot-${kind}` })), runs.length > 3 && el('span', { className: 'dots-more', text: String(runs.length) })));
}

function renderDayDetail(day) {
  const items = dayRuns(day);
  redraw($('dayDetail'), [
    el('h3', { text: day.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }) }),
    ...(items.length ? items.map(({ task, at, kind, note }) => runLine(task, { time: clock(at), kind, note })) : [el('p', { className: 'empty', text: 'No runs on this day.' })])
  ]);
}

function showTab(name) {
  for (const tab of ['agenda', 'calendar']) {
    const active = tab === name;
    $(`${tab}Tab`).setAttribute('aria-selected', String(active));
    $(`${tab}Tab`).setAttribute('tabindex', active ? '0' : '-1');
    $(`${tab}Panel`).hidden = !active;
  }
}

// ---- details of a task

const taskById = id => tasks.find(task => task.id === id);

function openDetails(id, { log } = {}) {
  detail = { id, runs: null, error: '', logs: new Map(), open: new Set(), stamp: '' };
  renderDetails();
  openDialog($('detailsDialog'));
  $('detailsBody').scrollTop = 0;
  loadRuns();
  if (log) showLog(id, log);
}

async function loadRuns() {
  const current = detail;
  if (!current) return;
  try {
    const { runs } = await api('GET', `/api/tasks/${current.id}/runs`);
    current.runs = runs;
    current.error = '';
  } catch (e) {
    current.error = e.message;
  }
  if (detail === current) renderDetails();
}

async function showLog(id, startedAt) {
  const current = detail;
  current.logs.set(startedAt, { state: 'loading' });
  renderDetails();
  try {
    const { name, text } = await api('GET', `/api/tasks/${id}/log?run=${encodeURIComponent(startedAt)}`);
    current.logs.set(startedAt, { state: 'ready', name, text });
  } catch (e) {
    current.logs.set(startedAt, { state: 'failed', text: e.message });
  }
  if (detail === current) renderDetails();
}

function renderDetails() {
  const task = detail && taskById(detail.id);
  if (!task) {
    if (detail) closeDetails();
    return;
  }
  // A run that started or ended since the last look.
  const stamp = JSON.stringify([task.status, task.startedAt, task.lastRun?.startedAt, task.lastRun?.publish?.status]);
  if (detail.stamp && detail.stamp !== stamp) loadRuns();
  detail.stamp = stamp;

  // Redrawing would undo a selection or lose the place in a log, so it only happens when something changed.
  const runs = detail.runs || [];
  const state = JSON.stringify([task, runs, detail.error, [...detail.logs].map(([key, { node, ...log }]) => [key, log]), runs.map(run => verificationOf(task, run)), windowsState(task), String(nextRun(task)), Schedule.dateKey(new Date())]);
  if (detail.drawn === state) return;
  detail.drawn = state;
  $('detailsTitle').textContent = visible(task.name);
  const body = $('detailsBody');
  const { scrollTop } = body;
  const logs = [...detail.logs.values()].filter(log => log.node).map(({ node }) => ({ node: node.children[1], top: node.children[1].scrollTop }));
  redraw(body, [taskFacts(task), ...runSections(task)]);
  body.scrollTop = scrollTop;
  for (const { node, top } of logs) node.scrollTop = top;
}

function closeDetails() {
  detail = null;
  if ($('detailsDialog').open) $('detailsDialog').close();
}

const facts = pairs => el('dl', { className: 'facts-table' }, ...pairs.filter(([, value]) => value).flatMap(([name, value]) => [
  el('dt', { text: name }), typeof value === 'string' ? el('dd', { text: value }) : el('dd', {}, value)
]));

function taskFacts(task) {
  const windows = windowsState(task);
  const at = nextRun(task);
  return el('section', { className: 'detail-task' },
    facts([
      ['Next run', at ? whenText(at) : task.enabled ? 'None' : 'None, the task is switched off'],
      ['Schedule', `${scheduleText(task)}, ${task.triggerTime}`],
      ['Windows', windows.entry ? `${sentence(windows.text)} Last result: ${resultText(windows.entry.lastResult)}` : windows.text],
      ['Folder', el('span', { className: 'path', text: task.projectDir })],
      ['Tool', [toolLabel(task.tool), modelText(task.tool, task.model), task.effort && `${task.effort} effort`, permissionText(task.tool, task.permissions), task.usageLimit > 0 && `up to ${task.usageLimit}% of the usage limit`].filter(Boolean).join(', ')]
    ]),
    el('div', { className: 'actions' },
      button('Edit', () => { closeDetails(); openTask(task); }, { key: 'edit' }),
      button('Test run', () => startTestRun(task.id), { key: 'test', ...(isBusy(task) ? { disabled: '' } : {}) }),
      canRunAgain(task) && button('Run Again', () => resetTask(task), { key: 'again' }),
      ...(windows.actions || []).filter(({ label }) => label === 'Book again').map(({ label, run }) => button(label, run, { key: 'book' }))));
}

function runSections(task) {
  const sections = isBusy(task) ? [el('section', {}, el('h3', { text: 'Now' }), statusLine(task))] : [];
  const runs = detail.runs || (task.lastRun ? [task.lastRun] : []);
  if (detail.error) sections.push(el('section', { className: 'empty' }, el('p', { text: `The earlier runs could not be read: ${detail.error}` }), small('Try again', loadRuns, 'runs again')));
  if (!runs.length) {
    if (!detail.error) sections.push(el('p', { className: 'empty', text: detail.runs ? 'This task has not run yet.' : 'Loading the runs…' }));
    return sections;
  }
  sections.push(el('section', {}, el('h3', { text: 'Last run' }), runBody(task, runs[0])));
  if (runs.length > 1) sections.push(el('section', {}, el('h3', { text: 'Earlier runs' }), ...runs.slice(1).map(run => earlierRun(task, run))));
  return sections;
}

function runResult(run) {
  if (!run.finishedAt && !run.interrupted && run.ok !== false) return { tone: 'busy', icon: 'running', text: `Running since ${whenText(run.startedAt)}` };
  if (run.ok) return { tone: 'neutral', icon: 'check', text: `Finished ${whenText(run.finishedAt)}` };
  if (run.notRun) return { tone: 'none', icon: 'planned', text: `Did not run ${whenText(run.finishedAt)}` };
  const reason = run.error || (run.interrupted && howItEnded(run));
  return { tone: 'bad', icon: 'cross', text: `${run.interrupted ? 'Interrupted' : 'Failed'} ${whenText(run.finishedAt || run.lastSeen || run.startedAt)}${reason ? `: ${sentence(reason)}` : ''}` };
}

function earlierRun(task, run) {
  const node = el('details', { className: 'earlier' },
    el('summary', { key: `run ${run.startedAt}` }, statement(runResult(run)), el('span', { className: 'earlier-note', text: [durationText(run), changesText(run).split(',')[0]].filter(Boolean).join(', ') })));
  const fill = () => {
    if (run.publish?.status === 'published' && !checks.has(checkKey(task, run))) loadChecks(task, run);
    node.append(runBody(task, run, { heading: false }));
  };
  if (detail.open.has(run.startedAt)) {
    node.open = true;
    fill();
  }
  node.addEventListener('toggle', () => {
    if (node.open === detail?.open.has(run.startedAt)) return;
    detail.open[node.open ? 'add' : 'delete'](run.startedAt);
    if (node.open) fill();
    else node.children[1].remove();
  });
  return node;
}

const TRIGGERS = { schedule: 'Schedule', retry: 'New attempt after a failure', manual: 'Test run' };

function runBody(task, run, { heading = true } = {}) {
  const result = verificationOf(task, run);
  if (result) result.number = run.publish?.prNumber;
  return el('div', { className: 'run' },
    heading && statement(runResult(run)),
    result && verificationNode(result, { key: run.startedAt }),
    run.warning && statement({ tone: 'warn', icon: 'hand', text: run.warning }),
    run.summary && el('div', { className: 'answer' }, el('h4', { text: 'Final answer' }), el('p', { text: run.summary })),
    facts([
      ['Started by', TRIGGERS[run.trigger]],
      ['Duration', durationText(run)],
      ['Changes', capital(changesText(run))],
      ['Commits', typeof run.commits === 'number' ? String(run.commits) : ''],
      ['Tokens', tokensText(run.tokens || {})],
      ['Cost', costText(run.costUsd)],
      ['Tool', run.tool && [toolLabel(run.tool), modelText(run.tool, run.model), run.effort && `${run.effort} effort`, permissionText(run.tool, run.permissions)].filter(Boolean).join(', ')],
      ['Session', run.forkedFrom ? 'Continued from a copy of an earlier session' : ''],
      ['Branch', run.branch && el('span', { className: 'path', text: run.branch })]
    ]),
    logNode(task, run));
}

function logNode(task, run) {
  const log = detail?.logs.get(run.startedAt);
  if (!log) return el('div', { className: 'actions' }, small('Show log', () => showLog(task.id, run.startedAt), `log ${run.startedAt}`));
  if (log.state === 'loading') return el('p', { className: 'hint', text: 'Loading the log…' });
  if (log.state === 'failed') return el('p', { className: 'problem' }, el('span', { text: `The log could not be read: ${log.text} ` }), small('Try again', () => showLog(task.id, run.startedAt), `log ${run.startedAt}`));
  if (!log.name) return el('p', { className: 'hint', text: 'This run has no log.' });
  // The same node every time, so that a refresh does not lose the place in the log.
  log.node ||= el('div', { className: 'log' }, el('p', { className: 'path', text: log.name }), el('pre', { className: 'code', tabindex: '0', text: log.text }));
  return log.node;
}

// ---- editor

function renderDayButtons() {
  $('runDateField').hidden = selectedDays.size > 0;
  $('repeatField').hidden = selectedDays.size === 0;
  const toggle = (key, label, active, action) => el('button', {
    type: 'button', className: 'day-button', text: label, key, 'aria-pressed': String(active), onclick: () => { action(); renderDayButtons(); }
  });
  redraw($('dayBar'), [
    toggle('once', 'Once', selectedDays.size === 0, () => { selectedDays = new Set(); }),
    toggle('every', 'Every day', selectedDays.size === 7, () => { selectedDays = new Set(dayDefs.map(([key]) => key)); }),
    ...dayDefs.map(([key, label]) => toggle(key, label, selectedDays.has(key), () => { if (!selectedDays.delete(key)) selectedDays.add(key); }))
  ]);
}

function daysToSelection(days) {
  if (!Array.isArray(days) || days.length === 0) selectedDays = new Set();
  else selectedDays = new Set(days[0] === 'daily' ? dayDefs.map(([key]) => key) : days);
  renderDayButtons();
}

function formDays() {
  const days = dayDefs.map(([key]) => key).filter(key => selectedDays.has(key));
  return days.length === 7 ? ['daily'] : days;
}

function toolSpec() {
  return meta.tools.find(tool => tool.id === $('tool').value);
}

function toolOptions() {
  const missing = ({ problem }) => (!problem || problem.endsWith('is not installed.') ? 'not installed' : 'not available');
  return meta.tools.map(tool => option(tool.installed ? tool.label : `${tool.label} (${missing(tool)})`, tool.id));
}

// Without model and effort, the tool's defaults apply. A tool that the server does not know keeps its values.
function setTool(id, model, effort = '', permissions = '', usageLimit = 0) {
  if (!meta.tools.some(tool => tool.id === id) && ![...$('tool').options].some(({ value }) => value === id)) $('tool').append(option(id, id));
  $('tool').value = id;
  const spec = toolSpec() || { models: null, defaultModel: '' };
  const value = model ?? spec.defaultModel;
  const listed = Boolean(spec.models?.some(([known]) => known === value));
  $('model').hidden = !spec.models;
  $('model').replaceChildren(...[...(spec.models || []), [OTHER_MODEL, 'Other model...']].map(([known, label]) => option(label, known)));
  $('model').value = listed ? value : OTHER_MODEL;
  $('modelText').value = listed ? '' : value;
  $('modelText').placeholder = spec.models ? 'Model name' : 'CLI default';
  // An effort that the tool dropped stays visible, so that saving does not change it in silence.
  const efforts = [...(spec.efforts || []), ...(effort && !spec.efforts?.includes(effort) ? [effort] : [])];
  $('effortField').hidden = !efforts.length;
  $('effort').replaceChildren(option('CLI default', ''), ...efforts.map(name => option(capital(name), name)));
  $('effort').value = effort;
  const modes = [...(spec.permissions || [])];
  if (permissions && !modes.some(([known]) => known === permissions)) modes.push([permissions, permissions, '']);
  $('permissions').replaceChildren(...modes.map(([known, label]) => option(label, known)));
  $('permissions').value = permissions || modes[0]?.[0] || '';
  showPermissions();
  $('usageField').hidden = !spec.reportsUsage;
  const limits = [...new Set([50, 60, 70, 80, 90, 95, ...(usageLimit ? [usageLimit] : [])])].sort((a, b) => a - b);
  $('usageLimit').replaceChildren(option('The work is done, one hour at most', '0'), ...limits.map(percent => option(`${percent}% of the usage limit`, String(percent))));
  $('usageLimit').value = String(spec.reportsUsage ? usageLimit : 0);
  showModelText();
  renderTool();
  renderSessionNote();
}

function showPermissions() {
  const mode = toolSpec()?.permissions?.find(([id]) => id === $('permissions').value);
  $('permissionsHint').textContent = mode?.[2] || '';
}

function showModelText() {
  $('modelText').hidden = $('model').value !== OTHER_MODEL;
}

function renderTool() {
  const spec = toolSpec();
  const status = $('toolStatus');
  if (metaState === 'loading' && !spec) return status.replaceChildren(el('span', { text: 'Checking which tools are installed…' }));
  if (metaState === 'failed') return status.replaceChildren(el('span', { className: 'problem', text: 'The installed tools could not be read. ' }), small('Try again', loadMeta));
  if (!spec) return status.replaceChildren(el('span', { className: 'problem', text: 'This version of the scheduler does not know this tool.' }));
  if (spec.installed) return status.replaceChildren(el('span', { text: `Installed${spec.version ? `, version ${spec.version}` : ''}` }));
  const { command, url } = spec.install || {};
  status.replaceChildren(el('div', { className: 'install' },
    el('p', { className: 'problem', text: `${spec.problem || `${spec.label} is not installed.`} The task cannot run until it is.` }),
    command && el('code', { text: command }),
    el('div', { className: 'actions' },
      small('Check again', loadMeta),
      /^https:\/\//.test(url || '') && el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: 'How to install' })),
    el('p', { text: 'If it is installed and still not found, restart the scheduler.' })));
}

function setIsolation(value) {
  $('isolation').value = value;
  $('branchField').hidden = value === 'none';
  $('github').disabled = value === 'none';
  renderGithub();
  renderProject();
}

function tomorrow() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return Schedule.dateKey(date);
}

function taskFromForm(base) {
  const days = formDays();
  const branches = $('isolation').value !== 'none';
  return {
    name: $('taskName').value.trim(),
    projectDir: projectPath(),
    triggerTime: $('triggerTime').value,
    tool: $('tool').value,
    model: $('model').value === OTHER_MODEL ? $('modelText').value.trim() : $('model').value,
    effort: $('effort').value,
    permissions: $('permissions').value,
    usageLimit: Number($('usageLimit').value) || 0,
    days,
    runDate: days.length ? null : $('runDate').value,
    repeat: $('repeat').checked,
    stayAwake: $('stayAwake').checked,
    isolation: $('isolation').value,
    branch: branches ? $('branch').value.trim() : '',
    context: $('context').checked,
    session: formSession,
    github: branches && $('github').checked,
    prompt: $('prompt').value,
    enabled: base ? base.enabled !== false : true
  };
}

// Explorer copies paths with quotes around them.
const projectPath = () => $('projectDir').value.trim().replace(/^"(.*)"$/, '$1');

function rememberForm() {
  loadedForm = JSON.stringify(taskFromForm());
}

const isFormChanged = () => JSON.stringify(taskFromForm()) !== loadedForm;

async function mayDiscardForm() {
  return !isFormChanged() || ask({ title: 'Discard your changes?', text: 'The changes in the editor are not saved.', yes: 'Discard changes', danger: true });
}

function openEditor() {
  setSaveStatus('');
  openDialog($('editorDialog'));
}

async function openTask(task) {
  if (!await mayDiscardForm()) return;
  loadTask(task);
  openEditor();
  $('taskName').focus();
}

async function newTask() {
  if (!await mayDiscardForm()) return;
  clearForm();
  openEditor();
  $('taskName').focus();
}

async function clearByUser() {
  if (!await mayDiscardForm()) return;
  clearForm();
  setSaveStatus('');
}

async function closeEditor() {
  if (working.has('save')) return;
  if (!await mayDiscardForm()) return;
  clearForm();
  $('editorDialog').close();
}

const NEW_TASK = { name: '', projectDir: '', context: true, github: true, stayAwake: true };

function clearForm() {
  fillForm({ ...NEW_TASK, prompt: meta.defaultPrompt });
  selectedTaskId = null;
  formRevision = null;
  $('editorTitle').textContent = 'New task';
}

function loadTask(task) {
  fillForm(task);
  selectedTaskId = task.id;
  formRevision = task.revision || 0;
  $('editorTitle').textContent = 'Edit task';
}

function fillForm(task) {
  $('taskName').value = task.name || '';
  $('projectDir').value = task.projectDir || '';
  $('triggerTime').value = task.triggerTime || '05:00';
  $('runDate').value = task.runDate || tomorrow();
  $('repeat').checked = Boolean(task.repeat);
  $('branch').value = task.branch || '';
  $('prompt').value = task.prompt || '';
  // A task from an older version has none of these, and that means off.
  $('context').checked = task.context === true;
  $('github').checked = task.github === true;
  $('stayAwake').checked = task.stayAwake === true;
  formSession = task.session || null;
  setTool(task.tool || 'claude', task.model, task.effort, task.permissions, task.usageLimit);
  setIsolation(task.isolation || 'worktree');
  $('advanced').open = task.isolation === 'none' || Boolean(task.branch);
  daysToSelection(task.days || ['daily']);
  rememberForm();
  loadProject();
}

function setSaveStatus(text, type = 'info', ...more) {
  $('saveStatus').className = `save-status ${type}`;
  $('saveStatus').replaceChildren(...(text ? [el('span', { text }), ...more] : []));
}

// Nothing may be typed while saving: the form is emptied afterwards.
function setBusy(busy) {
  if (busy) focusBefore = document.activeElement;
  for (const id of ['saveBtn', 'testRunBtn', 'clearBtn', 'editorClose']) $(id).disabled = busy;
  $('editorForm').inert = busy;
  $('saveBtn').textContent = busy ? 'Saving…' : 'Save task';
  // The browser takes the focus away from a button that is disabled.
  if (!busy && $('editorDialog').open && document.activeElement === document.body) focusBefore?.focus();
}

// ---- the project in the editor

function projectEdited() {
  formSession = null; // it belongs to the previous folder
  clearTimeout(projectTimer);
  projectTimer = setTimeout(loadProject, 500);
  projectRequest++;
  project = { state: projectPath() ? 'loading' : 'none' };
  sessions = { state: project.state, list: [], unsupported: [] };
  renderProjectParts();
}

function chooseProject(path) {
  if (path !== projectPath()) formSession = null;
  $('projectDir').value = path;
  loadProject();
}

function renderProjectParts() {
  renderProject();
  renderGithub();
  renderSessions();
}

async function loadProject() {
  clearTimeout(projectTimer);
  const number = ++projectRequest;
  const path = projectPath();
  project = { state: path ? 'loading' : 'none' };
  sessions = { state: project.state, list: [], unsupported: [] };
  renderProjectParts();
  if (!path) return;
  const query = `path=${encodeURIComponent(path)}`;
  const load = async (url, use) => {
    let data, error;
    try { data = await api('GET', url); } catch (e) { error = e.message; }
    if (number !== projectRequest) return; // the path changed meanwhile
    use(data, error);
    renderProjectParts();
  };
  await Promise.all([
    load(`/api/project?${query}`, (data, error) => { project = error ? { state: 'failed', error } : { state: 'ready', ...data, error: data.error?.message || data.error }; }),
    load(`/api/sessions?${query}`, (data, error) => { sessions = error ? { state: 'failed', error, list: [], unsupported: [] } : { state: 'ready', list: data.sessions, unsupported: data.unsupported || [] }; })
  ]);
}

function renderProject() {
  const status = $('projectStatus');
  const say = (text, ...more) => status.replaceChildren(el('span', { text }), ...more);
  if (project.state === 'none') return say('The folder that the tool will work in.');
  if (project.state === 'loading') return say('Looking at the folder…');
  if (project.error) return status.replaceChildren(el('span', { className: 'problem', text: `${sentence(project.error)} ` }), ...(project.state === 'failed' ? [small('Try again', loadProject)] : []));
  const direct = $('isolation').value === 'none';
  if (project.git && direct) return say('Git repository. The tool changes your files directly, including work that is not committed.');
  if (project.git) return say(project.branch ? `Git repository, on ${project.branch}. Each run starts from its last commit.` : 'Git repository');
  if (direct) return say('This folder has no git. The tool changes its files directly, and nothing can undo that.');
  say('This folder has no git, so a run cannot have its own branch. Choose another folder, or let the tool change the files directly. ',
    small('Change files directly', () => { setIsolation('none'); $('advanced').open = true; }));
}

function renderGithub() {
  const status = $('githubStatus');
  const say = (text, className) => status.replaceChildren(...(text ? [el('span', { text, className })] : []));
  if ($('isolation').value === 'none') return say('Needs a separate git branch. Isolation is set to none.');
  if (project.state === 'loading') return say('Checking GitHub…');
  if (project.state !== 'ready' || !project.git || !project.github) return say('');
  const { available, message, repo, public: open } = project.github;
  if (!available) return say(`Not available: ${message}`, 'problem');
  if (!open) return say(`${repo} is private.`);
  status.replaceChildren(el('span', { text: `${repo}. ` }), el('strong', { text: 'Public repository: anyone can see the branch and the pull request.' }));
}

const sessionValue = session => session ? `${session.tool}:${session.id}` : '';
const isListed = session => sessions.list.some(item => sessionValue(item) === sessionValue(session));

function renderSessions() {
  const groups = new Map();
  for (const session of sessions.list) {
    if (!groups.has(session.tool)) groups.set(session.tool, []);
    groups.get(session.tool).push(session);
  }
  const sessionOption = session => option([session.title || 'Untitled', whenText(session.updatedAt), session.branch].filter(Boolean).join(', '), sessionValue(session));
  const nodes = [...groups].map(([tool, list]) => el('optgroup', { label: toolLabel(tool) }, ...list.map(sessionOption)));
  if (formSession && !isListed(formSession)) nodes.unshift(option(sessions.state === 'ready' ? 'The chosen session' : 'Reading the chosen session…', sessionValue(formSession)));
  $('session').replaceChildren(option('No, start fresh', ''), ...nodes);
  $('session').value = sessionValue(formSession);
  $('session').disabled = sessions.state !== 'ready' && !formSession;
  renderSessionNote();
}

function sessionNote() {
  if (sessions.state === 'loading') return 'Looking for earlier sessions…';
  if (sessions.state === 'failed') return `The sessions could not be read: ${sentence(sessions.error)}`;
  if (formSession && sessions.state === 'ready' && !isListed(formSession)) {
    // A full list says nothing about older sessions.
    return sessions.list.length < SESSION_LIMIT ? 'The chosen session no longer exists. The task runs without it.' : 'The chosen session is older than the ones listed here.';
  }
  if (formSession) {
    if (formSession.tool !== $('tool').value) return `An excerpt of this ${toolLabel(formSession.tool)} session will be sent to ${toolLabel($('tool').value)}.`;
    return toolSpec()?.canFork ? 'Continues from a copy. The original session does not change. Long sessions use more quota.' : 'An excerpt of this session will be included.';
  }
  if (sessions.state === 'none') return 'Choose a project folder to see its sessions.';
  if (!sessions.list.length) return 'This project has no earlier sessions.';
  const own = sessions.unsupported.find(({ tool }) => tool === $('tool').value);
  return own ? own.reason : '';
}

function renderSessionNote() {
  const text = sessionNote();
  $('sessionNote').replaceChildren(...(text ? [el('span', { text })] : []), ...(sessions.state === 'failed' ? [small('Try again', loadProject)] : []));
}

// ---- actions

async function readSse(response, onMessage) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let savedTask;
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true }));
    if (done && savedTask === undefined) throw new Error('The connection broke before the end. Look at the list before you save again.');
    if (done) return savedTask;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const parsed = JSON.parse(line.slice(6));
      if (parsed.done) savedTask = parsed.task;
      else onMessage(parsed);
    }
  }
}

// Saving reports its steps as it goes. Returns the saved task, or throws the error that the server sent.
async function putTask(method, url, body, onStep = () => {}) {
  const response = await request(method, url, body);
  if (!response.ok) throw serverError(response, await response.json().catch(() => null));
  let error = '';
  const saved = await readSse(response, ({ msg, type }) => {
    if (type === 'error') error = msg.replace(/^Error: /, '');
    else onStep(msg);
  });
  if (!saved) throw new Error(error || 'The task was not saved');
  return saved;
}

const isNothing = step => step.startsWith('Nothing to schedule'); // saved, but it will not run

async function afterChange() {
  bookingErrors.clear();
  schedule = null; // what was read before the change no longer counts
  await Promise.all([loadTasks(), loadSchedule()]);
}

const saveTask = () => once('save', async () => {
  const base = selectedTaskId ? taskById(selectedTaskId) : null;
  const steps = [];
  setBusy(true);
  setSaveStatus('Saving…');
  try {
    const saved = await putTask(selectedTaskId ? 'PUT' : 'POST', selectedTaskId ? `/api/tasks/${selectedTaskId}` : '/api/tasks', { ...taskFromForm(base), ...(base && { revision: formRevision }) },
      step => { steps.push(step); setSaveStatus(step); });
    clearForm();
    $('editorDialog').close();
    const nothing = steps.find(isNothing);
    notify(`“${saved.name}” is saved. ${nothing || ''}`.trim(), { type: 'success', action: { label: 'Test run', run: () => startTestRun(saved.id) } });
    afterChange(); // reading Windows takes seconds, and the editor must not wait for it
  } catch (e) {
    if (!$('editorDialog').open) notify(`“${$('taskName').value}” was not saved: ${e.message}`, { type: 'error' });
    setSaveStatus(`Not saved: ${e.message} `, 'error', ...(outdated ? [small('Reload and keep what I wrote', reloadPage)] : []));
    loadTasks();
  } finally {
    setBusy(false);
  }
});

// A new page has an empty form, so the unsaved one waits in the tab.
function reloadPage() {
  if (isFormChanged()) sessionStorage.setItem('draft', JSON.stringify({ id: selectedTaskId, revision: formRevision, form: taskFromForm() }));
  location.reload();
}

function restoreDraft() {
  const draft = sessionStorage.getItem('draft');
  if (!draft) return;
  sessionStorage.removeItem('draft');
  const { id, revision, form } = JSON.parse(draft);
  const task = taskById(id);
  if (task) {
    loadTask(task);
    formRevision = revision;
  }
  const saved = loadedForm;
  fillForm(form);
  loadedForm = saved; // so the restored text still counts as unsaved
  openEditor();
  setSaveStatus('This is what you wrote before the page was reloaded. It is not saved yet.');
}

const toggleTask = (task, control) => once(`switch ${task.id}`, async () => {
  control?.setAttribute('aria-disabled', 'true'); // a button that is really disabled loses the focus
  try {
    let nothing = '';
    await putTask('PUT', `/api/tasks/${task.id}`, { enabled: !task.enabled }, step => { if (isNothing(step)) nothing = step; });
    if (nothing && !task.enabled) notify(`“${task.name}” is on. ${nothing}`, { stay: true });
    await afterChange();
  } catch (e) {
    notify(`“${task.name}” was not switched ${task.enabled ? 'off' : 'on'}: ${e.message}`, { type: 'error' });
  } finally {
    control?.removeAttribute('aria-disabled');
  }
});

const bookAgain = task => once(`book ${task.id}`, async () => {
  bookingErrors.delete(task.id);
  try {
    await putTask('PUT', `/api/tasks/${task.id}`, { enabled: true });
    notify(`“${task.name}” is booked in Windows again.`, { type: 'success' });
    await afterChange();
  } catch (e) {
    bookingErrors.set(task.id, sentence(e.message)); // it says what to do, so it stays at the task
    renderAll();
  }
});

const deleteTask = task => once(`delete ${task.id}`, async () => {
  if (!await ask({ title: `Delete “${task.name}”?`, text: 'Its schedule and its list of runs are deleted. Branches and pull requests stay.', yes: 'Delete task', danger: true })) return;
  try {
    await api('DELETE', `/api/tasks/${task.id}`);
    notify(`“${task.name}” is deleted.`, { type: 'success' });
    await afterChange();
    if (document.activeElement === document.body) $('newTaskBtn').focus({ preventScroll: true });
  } catch (e) {
    notify(`“${task.name}” was not deleted: ${e.message}`, { type: 'error' });
  }
});

const resetTask = task => once(`reset ${task.id}`, async () => {
  try {
    const { nextRetryAt } = await api('POST', `/api/tasks/${task.id}/reset`);
    notify(`“${task.name}” will run again ${nextRetryAt ? 'in about two minutes' : 'at its next scheduled time'}.`, { type: 'success' });
  } catch (e) {
    notify(`“${task.name}” cannot run again: ${e.message}`, { type: 'error' });
  }
  await afterChange();
});

const removeOrphan = name => once(`remove ${name}`, async () => {
  if (!await ask({ title: 'Remove it from Windows?', text: `“${name}” is deleted from Windows Task Scheduler.`, yes: 'Remove', danger: true })) return;
  try {
    await api('DELETE', `/api/orphans/${encodeURIComponent(name)}`);
    notify(`“${name}” is removed.`, { type: 'success' });
  } catch (e) {
    notify(`“${name}” was not removed: ${e.message}`, { type: 'error' });
  }
  await loadSchedule({ refresh: true });
});

const startTestRun = id => once(`test ${id}`, async () => {
  const { name, startedAt } = taskById(id) || {};
  try {
    await api('POST', `/api/tasks/${id}/run`);
    watching.set(id, { since: Date.now(), startedAt });
    lastRefresh = 0;
    notify(`The test run of “${name}” started. Its result appears here.`);
  } catch (e) {
    notify(`The test run of “${name}” did not start: ${e.message}`, { type: 'error' });
  }
});

async function testRunFromEditor() {
  if (!selectedTaskId || isFormChanged()) return setSaveStatus('Save the task first. A test run uses the saved version.', 'error');
  const id = selectedTaskId;
  $('editorDialog').close();
  clearForm();
  await startTestRun(id);
}

// Reports test runs when they end; the page itself never opens a terminal.
async function checkTestRuns() {
  for (const [id, info] of watching) {
    const task = taskById(id);
    if (task && task.startedAt === info.startedAt && Date.now() - info.since < 30000) continue;
    if (task && isBusy(task)) continue;
    watching.delete(id);
    if (!task) continue;
    const name = `Test run of “${task.name}”`;
    if (task.startedAt === info.startedAt) {
      notify(`${name} did not start.`, { type: 'error' });
      continue;
    }
    const ok = task.status === 'succeeded';
    notify(ok ? `${name} finished.` : `${name} failed: ${task.lastError}`,
      { type: ok ? 'success' : 'error', stay: true, action: { label: 'Show log', run: () => openDetails(id, { log: task.lastRun?.startedAt || task.startedAt }) } });
  }
}

async function postSimple(url) {
  try { await api('POST', url); } catch (e) { notify(e.message, { type: 'error' }); }
}

// ---- loading

const AWAKE_STATES = {
  holding: 'Keeping the computer awake.',
  waiting: 'The computer will be kept awake from 12 hours before the next start.',
  battery: 'On battery, so the computer is not being kept awake.',
  off: 'The helper that keeps the computer awake is not running.'
};

// The helper needs a moment to start, so it is called missing only after a second look.
async function loadAwake(sure = false) {
  let state;
  try { ({ state } = await api('GET', '/api/awake')); } catch { /* say nothing rather than something old */ }
  if (state === 'off' && !sure) return void setTimeout(() => loadAwake(true), 5000);
  $('awakeState').hidden = !AWAKE_STATES[state];
  $('awakeState').textContent = AWAKE_STATES[state] || '';
}

let tasksRequest = 0;
async function loadTasks() {
  loadAwake();
  const number = ++tasksRequest;
  let answer, error = '';
  try { answer = await api('GET', '/api/tasks'); } catch (e) { error = e.message; }
  if (number !== tasksRequest) return;
  tasksState = error ? 'failed' : 'ready';
  tasksError = error;
  if (answer) {
    const status = list => JSON.stringify(list.map(task => [task.id, task.status]));
    // A run that started or ended also changed what Windows has.
    if (tasksReadAt && schedule && status(tasks) !== status(answer)) loadSchedule({ refresh: true });
    tasks = answer;
    tasksReadAt = new Date();
  }
  renderAll();
  loadMissingChecks();
}

let lastSchedule = 0;
let scheduleRequest = 0;
async function loadSchedule({ refresh = false } = {}) {
  const number = ++scheduleRequest;
  lastSchedule = Date.now();
  let answer;
  try {
    answer = await api('GET', `/api/schedule${refresh ? '?refresh=1' : ''}`);
  } catch (e) {
    answer = { error: e.message };
  }
  if (number !== scheduleRequest) return;
  schedule = answer;
  renderAll();
}

async function loadMeta() {
  const first = metaState !== 'ready';
  metaState = 'loading';
  renderTool();
  try {
    meta = await api('GET', '/api/meta');
    metaState = 'ready';
  } catch {
    metaState = 'failed';
  }
  fillTools(first);
  renderAll();
}

// The list of tools can arrive after the editor was opened, so what is already in the form stays.
function fillTools(first) {
  const changed = isFormChanged();
  const { tool, model, effort, permissions, usageLimit, prompt } = taskFromForm();
  const fresh = first && !selectedTaskId;
  if (fresh && !prompt) $('prompt').value = meta.defaultPrompt;
  $('tool').replaceChildren(...toolOptions());
  setTool(tool, fresh && !model ? undefined : model, effort, permissions, usageLimit);
  if (!changed) rememberForm();
}

let lastRefresh = 0;
let lastPoll = Date.now();
async function refresh() {
  if (document.hidden) return;
  const now = Date.now();
  if (now - lastSchedule >= SCHEDULE_REFRESH) loadSchedule();
  if (now - lastFullChecks >= CHECKS_REFRESH) rereadChecks();
  if (now - lastPoll >= PENDING_REFRESH) {
    lastPoll = now;
    loadMissingChecks(key => checks.get(key)?.state === 'pending');
  }
  const interval = watching.size || tasks.some(task => isBusy(task) || isSending(task)) ? 3000 : 30000;
  if (now - lastRefresh < interval) return;
  lastRefresh = now;
  await loadTasks();
  await checkTestRuns();
}

async function pageShown() {
  if (document.hidden) return;
  if (Date.now() - lastFullChecks >= CHECKS_FRESH) rereadChecks();
  await refresh();
}

// ---- start

function connect() {
  document.addEventListener('click', ignoreStrayClick, true);
  const on = (id, action, type = 'click') => $(id).addEventListener(type, action);
  on('newTaskBtn', newTask);
  on('viewLogsBtn', () => postSimple('/api/open-logs'));
  on('taskSchdBtn', () => postSimple('/api/open-taskschd'));
  on('saveBtn', saveTask);
  on('testRunBtn', testRunFromEditor);
  on('clearBtn', clearByUser);
  on('loadDefaultBtn', () => { $('prompt').value = meta.defaultPrompt; });
  on('tool', () => setTool($('tool').value), 'change');
  on('model', () => {
    showModelText();
    if (!$('modelText').hidden) $('modelText').focus();
  }, 'change');
  on('permissions', showPermissions, 'change');
  on('isolation', () => setIsolation($('isolation').value), 'change');
  on('projectDir', projectEdited, 'input');
  on('session', () => {
    const [tool, id] = $('session').value.split(':');
    formSession = id ? { tool, id } : null;
    renderSessionNote();
  }, 'change');

  const picker = createPicker({ request: api, onChoose: chooseProject });
  on('browseBtn', () => picker.open(projectPath(), $('browseBtn')));

  for (const id of ['editorDialog', 'detailsDialog', 'askDialog', 'workflowDialog']) on(id, () => dialogClosed($(id)), 'close');
  on('editorClose', closeEditor);
  on('editorDialog', event => { event.preventDefault(); closeEditor(); }, 'cancel');
  // Chrome closes a dialog on repeated Esc without asking, so closedby="none" leaves this key to the page.
  on('editorDialog', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    if (!event.repeat) closeEditor();
  }, 'keydown');
  on('detailsClose', closeDetails);
  on('detailsDialog', () => { detail = null; }, 'close');
  on('detailsDialog', event => { if (event.target === $('detailsDialog')) closeDetails(); });
  on('askYes', () => answerAsk(true));
  on('askNo', () => answerAsk(false));
  // This event arrives late, when the next question may already be open.
  on('askDialog', () => { if (!$('askDialog').open) answerAsk(false); }, 'close');
  on('workflowClose', () => $('workflowDialog').close());
  on('workflowSend', sendWorkflow);

  const moveMonth = step => {
    calendarDate = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + step, 1);
    selectedCalendarDay = null;
    renderCalendar();
  };
  on('prevMonth', () => moveMonth(-1));
  on('nextMonth', () => moveMonth(1));
  for (const [name, other] of [['agenda', 'calendar'], ['calendar', 'agenda']]) {
    on(`${name}Tab`, () => showTab(name));
    on(`${name}Tab`, event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      showTab(other);
      $(`${other}Tab`).focus();
    }, 'keydown');
  }
  addEventListener('resize', renderStrip);
  // A held Enter key would confirm the next question before it is read.
  document.addEventListener('keydown', event => { if (event.repeat && event.key === 'Enter' && event.target.tagName === 'BUTTON') event.preventDefault(); }, true);
}

async function start() {
  $('host').textContent = location.host;
  connect();
  clearForm();
  renderAll();
  $('outdated').hidden = true;
  $('app').hidden = false;
  lastRefresh = Date.now();
  loadSchedule();
  loadMeta(); // it starts every tool once, so the list does not wait for it
  await loadTasks();
  restoreDraft();
  setInterval(refresh, 1000);
  document.addEventListener('visibilitychange', pageShown);
}
start();
