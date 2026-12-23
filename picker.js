// The folder picker. A page can't get a full path from the Windows one, so the server lists the folders.
function createPicker({ request, onChoose }) {
  const PAGE = 10;

  let current = null; // the last answer of /api/folders
  let shown = []; // the folders that pass the filter
  let highlighted = -1;
  let loading = false;
  let asked = 0; // number of the newest request; older answers are ignored
  let wanted = '';
  let opener = null;

  const visible = text => String(text).replace(/[\u202A-\u202E\u2066-\u2069]/g, mark => `[U+${mark.charCodeAt(0).toString(16).toUpperCase()}]`);
  const typedPath = () => field.value.trim().replace(/^"(.*)"$/, '$1'); // Explorer copies paths with quotes

  function make(tag, className, attributes = {}) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    for (const [name, value] of Object.entries(attributes)) {
      if (name === 'text') node.textContent = visible(value);
      else node.setAttribute(name, visible(value));
    }
    return node;
  }

  function makeButton(className, label, action) {
    const node = make('button', className, { type: 'button', text: label });
    node.addEventListener('click', action);
    return node;
  }

  const icon = name => make('span', `icon icon-${name}`, { 'aria-hidden': 'true' });

  const dialog = make('dialog', 'picker', { 'aria-labelledby': 'pickerTitle' });
  const field = make('input', 'picker-path input', { type: 'text', id: 'pickerPath', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Folder path' });
  const filter = make('input', 'picker-filter input', {
    type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Type to filter', 'aria-label': 'Filter folders',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pickerFolders', 'aria-autocomplete': 'list'
  });
  const crumbs = make('nav', 'picker-crumbs', { 'aria-label': 'Location' });
  const places = make('div', 'picker-places');
  const drives = make('div', 'picker-group');
  const recent = make('div', 'picker-group');
  const list = make('div', 'picker-folders', { id: 'pickerFolders', role: 'listbox', 'aria-label': 'Folders' });
  const state = make('div', 'picker-state', { role: 'status' });
  const hidden = make('input', 'picker-hidden', { type: 'checkbox' });
  const target = make('div', 'picker-target');
  const chooseButton = makeButton('picker-choose button button-primary', 'Choose this folder', choose);

  function layout() {
    const head = make('header', 'picker-head');
    head.append(make('h2', '', { id: 'pickerTitle', text: 'Choose a project folder' }), makeButton('button button-quiet', 'Cancel', () => dialog.close()));
    const go = makeButton('button', 'Go', () => open(typedPath()));
    const pathRow = make('div', 'picker-row');
    pathRow.append(field, go);
    const showHidden = make('label', 'check');
    showHidden.append(hidden, make('span', '', { text: 'Show hidden folders' }));
    const filterRow = make('div', 'picker-row');
    filterRow.append(filter, showHidden);
    const main = make('div', 'picker-main');
    main.append(crumbs, filterRow, list, state);
    places.append(recent, drives);
    const body = make('div', 'picker-body');
    body.append(places, main);
    const foot = make('footer', 'picker-foot');
    foot.append(target, chooseButton);
    dialog.append(head, pathRow, body, foot);
    document.body.append(dialog);
  }

  const plain = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

  // What would be chosen now: the highlighted folder, otherwise the open one.
  function selection() {
    if (loading) return '';
    if (shown[highlighted]) return shown[highlighted].path;
    return current && !current.error ? current.path : '';
  }

  function choose() {
    const path = selection();
    if (!path) return;
    dialog.close();
    onChoose(path);
  }

  function highlight(index) {
    highlighted = shown.length ? Math.max(-1, Math.min(index, shown.length - 1)) : -1;
    [...list.children].forEach(markRow);
    if (highlighted < 0) filter.removeAttribute('aria-activedescendant');
    else filter.setAttribute('aria-activedescendant', `pickerFolder${highlighted}`);
    renderTarget();
  }

  function markRow(row, index) {
    row.setAttribute('aria-selected', String(index === highlighted));
    if (index === highlighted) row.scrollIntoView({ block: 'nearest' });
  }

  function renderTarget() {
    const path = selection();
    target.replaceChildren(...(path ? [make('span', 'picker-target-label', { text: 'Selected' }), make('span', 'picker-target-path', { text: path })] : []));
    chooseButton.disabled = !path;
  }

  function folderRow(folder, index) {
    const row = make('div', 'picker-folder', { role: 'option', id: `pickerFolder${index}`, 'aria-selected': 'false' });
    row.append(icon(folder.link ? 'link' : 'folder'), make('span', 'picker-name', { text: folder.name }));
    if (folder.git) row.append(make('span', 'picker-git', { text: 'git' }));
    row.addEventListener('mousedown', event => event.preventDefault()); // the filter keeps the focus
    row.addEventListener('click', () => open(folder.path));
    return row;
  }

  function renderFolders() {
    const query = plain(filter.value.trim());
    const all = loading || !current ? [] : current.folders;
    shown = all.filter(folder => (hidden.checked || !folder.hidden) && plain(folder.name).includes(query));
    list.replaceChildren(...shown.map(folderRow));
    renderState(all);
    highlight(query ? 0 : -1);
  }

  function stateText(all) {
    if (loading) return 'Loading…';
    if (current.error) return current.error.message;
    const cut = current.truncated ? `Only the first ${all.length.toLocaleString('en-GB')} folders are listed. Type a path above to open another one.` : '';
    if (shown.length) return cut;
    if (filter.value.trim()) return `No folder here matches “${filter.value.trim()}”. ${cut}`.trim();
    if (all.length) return 'Only hidden folders here.';
    return current.path ? 'There are no folders inside. You can still choose this one.' : 'No drives were found.';
  }

  function renderState(all) {
    const message = stateText(all);
    const failed = !loading && Boolean(current.error);
    state.className = `picker-state${failed ? ' picker-failed' : ''}`;
    state.replaceChildren(...(message ? [make('span', '', { text: message })] : []));
    if (failed) state.append(makeButton('picker-retry button button-small', 'Try again', () => open(wanted)));
  }

  function renderCrumbs() {
    const steps = [{ name: 'This PC', path: '' }, ...(current?.crumbs || [])];
    crumbs.replaceChildren(...steps.map((step, index) => {
      const button = makeButton('picker-crumb', step.name, () => open(step.path));
      if (index === steps.length - 1) button.setAttribute('aria-current', 'location');
      return button;
    }));
  }

  function renderPlaces(box, title, items) {
    box.replaceChildren(...(items.length ? [make('h3', '', { text: title })] : []), ...items.map(({ name, path, detail, kind }) => {
      const button = makeButton('picker-place', '', () => open(path));
      const label = make('span', 'picker-place-text');
      label.append(make('span', 'picker-place-name', { text: name }));
      if (detail) label.append(make('span', 'picker-place-path', { text: detail }));
      button.setAttribute('title', visible(path));
      button.append(icon(kind), label);
      return button;
    }));
  }

  async function open(path, from = '') {
    const number = ++asked;
    wanted = path;
    loading = true;
    filter.value = '';
    list.setAttribute('aria-busy', 'true');
    renderFolders();
    filter.focus();
    let answer;
    try {
      answer = await request('GET', `/api/folders?path=${encodeURIComponent(path)}`);
    } catch (e) {
      answer = { path, parent: '', crumbs: [], folders: [], truncated: false, error: { code: 'failed', message: e.message } };
    }
    if (number !== asked) return;
    current = answer;
    loading = false;
    field.value = answer.path;
    list.setAttribute('aria-busy', 'false');
    renderCrumbs();
    renderFolders();
    // Coming back up by keyboard continues from the folder that was left.
    if (from) highlight(shown.findIndex(folder => folder.path === from));
  }

  function goUp() {
    if (!current?.path) return;
    open(current.parent ?? '', current.path);
  }

  async function loadPlaces() {
    renderPlaces(recent, 'Recent projects', []);
    renderPlaces(drives, 'Drives', []);
    request('GET', '/api/projects').then(({ projects }) => {
      renderPlaces(recent, 'Recent projects', projects.map(({ name, path }) => ({ name, path, detail: path, kind: 'folder' })));
    }).catch(() => {}); // only a shortcut; the folders themselves report errors
    request('GET', '/api/folders?path=').then(({ folders }) => {
      renderPlaces(drives, 'Drives', folders.map(({ name, path }) => ({ name, path, kind: 'drive' })));
    }).catch(() => {});
  }

  function onFilterKey(event) {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const moves = { ArrowDown: 1, ArrowUp: -1, PageDown: PAGE, PageUp: -PAGE };
    if (moves[event.key]) {
      event.preventDefault();
      highlight(highlighted + moves[event.key]);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!loading && shown[highlighted]) open(shown[highlighted].path);
    } else if (event.key === 'Backspace' && !filter.value) {
      event.preventDefault();
      if (!event.repeat) goUp(); // holding the key to clear the filter must not leave the folder
    }
  }

  function onDialogKey(event) {
    if (event.key === 'Enter' && event.ctrlKey && event.target !== field) {
      event.preventDefault();
      choose();
    } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.altKey && !event.metaKey && ![field, filter].includes(event.target)) {
      filter.focus(); // typing filters, wherever the focus is
    }
  }

  layout();
  filter.addEventListener('input', renderFolders);
  filter.addEventListener('keydown', onFilterKey);
  hidden.addEventListener('change', renderFolders);
  field.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    open(typedPath());
  });
  dialog.addEventListener('keydown', onDialogKey);
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    asked++; // forget any answer still on its way
    opener?.focus();
  });

  return {
    open(path, from) {
      opener = from;
      current = null;
      hidden.checked = false;
      dialog.showModal();
      renderCrumbs();
      loadPlaces();
      return open(path);
    }
  };
}
