'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDom, find, findAll, text, load } = require('./page-dom');

const folder = (name, extra = {}) => ({ name, path: `C:\\dev\\${name}`, git: false, hidden: false, link: false, ...extra });
const answer = (path, folders, extra = {}) => ({
  path, parent: path === 'C:\\' ? '' : 'C:\\', crumbs: [{ name: 'C:', path: 'C:\\' }, { name: 'dev', path: 'C:\\dev' }],
  self: { git: false }, folders, truncated: false, error: null, ...extra
});
const DRIVES = { path: '', parent: null, crumbs: [], self: { git: false }, folders: [folder('C:', { path: 'C:\\' })], truncated: false, error: null };
const DEV = answer('C:\\dev', [folder('app', { git: true }), folder('.cache', { hidden: true }), folder('Relatório'), folder('web', { git: null })]);
const tick = () => new Promise(setImmediate);

async function picker(respond = () => undefined, start = 'C:\\dev') {
  const { context } = createDom();
  load(context, 'picker.js');
  const asked = [], chosen = [];
  const request = async (method, url) => {
    const { pathname, searchParams } = new URL(url, 'http://test');
    const path = searchParams.get('path');
    if (pathname === '/api/projects') return { projects: [{ path: 'C:\\old\\shop', name: 'shop', git: true, source: 'claude', lastUsed: null }] };
    asked.push(path);
    return await respond(path) ?? (path === '' ? DRIVES : path === 'C:\\dev' ? DEV : answer(path, []));
  };
  const opener = context.document.createElement('button');
  const instance = context.createPicker({ request, onChoose: path => chosen.push(path) });
  const dialog = context.document.body.children.at(-1);
  instance.open(start, opener);
  await tick();
  const filter = find(dialog, 'picker-filter');
  const rows = () => findAll(dialog, 'picker-folder').map(row => text(find(row, 'picker-name')).trim());
  const press = async (key, extra = {}) => { filter.fire('keydown', { key, ...extra }); dialog.fire('keydown', { key, target: filter, ...extra }); await tick(); };
  const type = value => { filter.value = value; filter.fire('input'); };
  return { context, dialog, filter, rows, press, type, asked, chosen, opener, state: () => text(find(dialog, 'picker-state')) };
}

test('the picker opens at the current path and shows git, but not hidden folders', async () => {
  const p = await picker();
  assert.equal(p.dialog.open, true);
  assert.deepEqual(p.rows(), ['app', 'Relatório', 'web']);
  assert.equal(findAll(p.dialog, 'picker-folder').filter(row => find(row, 'picker-git')).length, 1);
  assert.match(text(p.dialog), /shop/);
  const hidden = find(p.dialog, 'picker-hidden');
  hidden.checked = true;
  hidden.fire('change');
  assert.deepEqual(p.rows(), ['app', '.cache', 'Relatório', 'web']);
});

test('without a path it opens at the drives, where nothing can be chosen yet', async () => {
  const p = await picker(undefined, '');
  assert.deepEqual(p.rows(), ['C:']);
  assert.equal(find(p.dialog, 'picker-choose').disabled, true);
});

test('arrows move, Enter opens, Backspace goes up and Ctrl+Enter chooses', async () => {
  const p = await picker();
  await p.press('ArrowDown');
  await p.press('ArrowDown');
  await p.press('ArrowUp');
  await p.press('Enter');
  assert.equal(p.asked.at(-1), 'C:\\dev\\app');
  await p.press('Backspace');
  assert.equal(p.asked.at(-1), 'C:\\');
  assert.deepEqual(p.chosen, []);
  await p.press('Enter', { ctrlKey: true });
  assert.deepEqual(p.chosen, ['C:\\']);
  assert.equal(p.dialog.open, false);
});

test('Ctrl+Enter takes the highlighted folder, and the footer says which one', async () => {
  const p = await picker();
  assert.match(text(find(p.dialog, 'picker-target')), /C:\\dev$/);
  await p.press('ArrowDown');
  assert.match(text(find(p.dialog, 'picker-target')), /C:\\dev\\app$/);
  await p.press('Enter', { ctrlKey: true });
  assert.deepEqual(p.chosen, ['C:\\dev\\app']);
});

test('typing filters without accents, and Backspace edits the filter first', async () => {
  const p = await picker();
  p.type('relatorio');
  assert.deepEqual(p.rows(), ['Relatório']);
  await p.press('Backspace');
  assert.deepEqual(p.asked.filter(path => path === 'C:\\'), []);
  p.type('zzz');
  assert.deepEqual(p.rows(), []);
  assert.match(p.state(), /No folder here matches “zzz”/);
});

test('an answer to an older request is ignored', async () => {
  let late;
  const p = await picker(path => path === 'C:\\dev\\app' ? new Promise(resolve => { late = resolve; }) : undefined);
  await p.press('ArrowDown');
  await p.press('Enter');
  assert.match(p.state(), /Loading/);
  await p.press('Backspace');
  late(answer('C:\\dev\\app', [folder('late')]));
  await tick();
  assert.deepEqual(p.rows(), []);
  assert.match(text(find(p.dialog, 'picker-target')), /C:\\$/);
});

test('a folder that cannot be read says why and cannot be chosen', async () => {
  for (const code of ['denied', 'missing', 'timeout', 'not-folder', 'invalid']) {
    const p = await picker(path => path === 'C:\\dev' ? answer(path, [], { error: { code, message: `Reason ${code}.` } }) : undefined);
    assert.match(p.state(), new RegExp(`Reason ${code}`));
    assert.equal(find(p.dialog, 'picker-choose').disabled, true);
    await p.press('Enter', { ctrlKey: true });
    assert.deepEqual(p.chosen, []);
  }
});

test('a request that fails can be tried again', async () => {
  let broken = true;
  const p = await picker(path => { if (path === 'C:\\dev' && broken) throw new Error('The scheduler is not running.'); });
  assert.match(p.state(), /not running/);
  broken = false;
  find(p.dialog, 'picker-retry').fire('click');
  await tick();
  assert.deepEqual(p.rows(), ['app', 'Relatório', 'web']);
});

test('empty and shortened lists say so', async () => {
  const empty = await picker(path => path === 'C:\\dev' ? answer(path, []) : undefined);
  assert.match(empty.state(), /no folders/i);
  const long = await picker(path => path === 'C:\\dev' ? { ...DEV, truncated: true } : undefined);
  assert.match(long.state(), /first 4 folders/);
  long.type('zzz');
  assert.match(long.state(), /matches “zzz”.*first 4 folders/);
});

test('a typed path opens with Enter, and closing gives the focus back', async () => {
  const p = await picker();
  const field = find(p.dialog, 'picker-path');
  assert.equal(field.value, 'C:\\dev');
  field.value = ' C:\\dev\\web ';
  field.fire('keydown', { key: 'Enter' });
  await tick();
  assert.equal(p.asked.at(-1), 'C:\\dev\\web');
  p.dialog.close();
  assert.equal(p.context.document.activeElement, p.opener);
  assert.deepEqual(p.chosen, []);
});

test('folder names are plain text', async () => {
  const p = await picker(path => path === 'C:\\dev' ? answer(path, [folder('<img src=x onerror=alert(1)>')]) : undefined);
  assert.deepEqual(p.rows(), ['<img src=x onerror=alert(1)>']);
});

test('a path copied from Explorer keeps working with its quotes, and nothing is chosen while loading', async () => {
  const p = await picker(path => path === 'C:\\dev\\web' ? new Promise(() => {}) : undefined);
  const field = find(p.dialog, 'picker-path');
  field.value = '"C:\\dev\\web"';
  field.fire('keydown', { key: 'Enter' });
  await tick();
  assert.equal(p.asked.at(-1), 'C:\\dev\\web');
  await p.press('Enter', { ctrlKey: true });
  assert.deepEqual(p.chosen, []);
});

test('the filter takes signs literally, and hidden text marks are visible', async () => {
  const p = await picker(path => path === 'C:\\dev' ? answer(path, [folder('a.*[b'), folder('x\u202Egnp')]) : undefined);
  assert.deepEqual(p.rows(), ['a.*[b', 'x[U+202E]gnp']);
  p.type('.*[');
  assert.deepEqual(p.rows(), ['a.*[b']);
});
