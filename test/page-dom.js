'use strict';
// The few parts of a browser that the page scripts need, so the tests run the real files.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Schedule = require('../schedule');

function createDom(globals = {}) {
  const elements = new Map();
  const document = {
    hidden: false, activeElement: null, addEventListener() {},
    createElement: element,
    querySelector: () => ({ content: 'token' }),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element('div'));
      return elements.get(id);
    }
  };

  function element(tag) {
    const children = [], listeners = {}, attributes = {};
    const node = {
      tag, children, attributes, parentNode: null, value: '', textContent: '', className: '', hidden: false, disabled: false,
      checked: false, open: false, style: { setProperty() {} }, dataset: {}, scrollTop: 0, scrollHeight: 0, clientWidth: 900,
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(name, value) {
        attributes[name] = String(value);
        if (['value', 'id', 'type'].includes(name)) node[name] = String(value);
        if (['disabled', 'hidden', 'checked', 'open'].includes(name)) node[name] = true;
      },
      getAttribute: name => attributes[name] ?? null,
      removeAttribute(name) { delete attributes[name]; },
      addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
      fire(type, event = {}) {
        return Promise.all((listeners[type] || []).map(listener => listener({ target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...event })));
      },
      append(...items) { for (const item of items) { item.remove?.(); item.parentNode = node; children.push(item); } },
      appendChild(item) { node.append(item); },
      replaceChildren(...items) { children.forEach(child => { child.parentNode = null; }); children.length = 0; node.append(...items); },
      remove() {
        const siblings = node.parentNode?.children;
        if (siblings) siblings.splice(siblings.indexOf(node), 1);
        node.parentNode = null;
      },
      contains(other) { return other === node || children.some(child => child.contains(other)); },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 0 }),
      get options() { return children; }, set options(value) {},
      focus() { document.activeElement = node; },
      scrollIntoView() {},
      showModal() { node.open = true; },
      close() { if (node.open) { node.open = false; node.fire('close'); } }
    };
    return node;
  }

  document.body = element('body');
  const window = { scrollX: 0, scrollY: 0, scrollTo() {}, scrollBy() {} };
  const context = vm.createContext({
    window, Schedule, URL, URLSearchParams, console, document, location: { host: 'test' }, innerWidth: 1400,
    setInterval() {}, setTimeout(action) { context.timers.push(action); return context.timers.length; }, clearTimeout(id) { context.timers[id - 1] = null; },
    addEventListener() {}, timers: [],
    Option: function Option(label, value) { return Object.assign(element('option'), { textContent: label, value }); },
    ...globals
  });
  return { context, document, elements };
}

const load = (context, file) => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context, { filename: file });
const text = node => [node.textContent, ...node.children.map(text)].join(' ').replace(/\s+/g, ' ').trim();
const findAll = (node, name) => [...(String(node.className).split(' ').includes(name) ? [node] : []), ...node.children.flatMap(child => findAll(child, name))];
const find = (node, name) => findAll(node, name)[0];

module.exports = { createDom, load, text, find, findAll };
