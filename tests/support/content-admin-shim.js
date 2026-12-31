'use strict';
/*
 * Minimal DOM shim for the super-admin content modules.
 *
 * The repository ships no DOM test dependency; the student/class tests use the
 * same approach. This helper installs the globals once per test process and
 * loads the core modules the content screens need (Persian numbers, date
 * formatting, the schema labels, the DOM helpers and the shared moderation
 * dialog). A test then requires the module it exercises.
 */
const path = require('node:path');

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.style = {};
    this.className = '';
    this.parentNode = null;
    this._text = '';
  }
  get classList() {
    const self = this;
    const list = () => String(self.className || '').split(/\s+/).filter(Boolean);
    return {
      add: (name) => { if (!list().includes(name)) self.className = list().concat(name).join(' '); },
      remove: (name) => { self.className = list().filter((x) => x !== name).join(' '); },
      contains: (name) => list().includes(name),
      toggle: (name, force) => {
        const on = force === undefined ? !list().includes(name) : Boolean(force);
        if (on) self.classList.add(name);
        else self.classList.remove(name);
        return on;
      }
    };
  }
  get childNodes() { return this.children; }
  // The <option> list of a <select>, the way a real browser exposes it: the
  // question form reads `select.options.length` to keep a stored answer key
  // when the option list is re-rendered.
  get options() { return this.children.filter((child) => child.tagName === 'OPTION'); }
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'SELECT') {
      const selected = this.children.find((child) => child.tagName === 'OPTION' && child.selected === true);
      if (selected) return selected.value;
    }
    return this.attributes.value != null ? this.attributes.value : '';
  }
  set value(next) { this._value = String(next); }
  // `disabled` behaves like the real property: reading it reflects the
  // attribute, so a control the markup disabled and one the code disabled read
  // the same way.
  get disabled() { return this.attributes.disabled !== undefined; }
  set disabled(next) {
    if (next) this.attributes.disabled = '';
    else delete this.attributes.disabled;
  }
  scrollIntoView() {}
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); }
  dispatch(type, event) {
    const payload = Object.assign({ type, preventDefault() { payload.defaultPrevented = true; }, target: this }, event || {});
    (this.listeners[type] || []).forEach((handler) => handler(payload));
    return payload;
  }
  click() { return this.dispatch('click'); }
  focus() { globalThis.document.activeElement = this; }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
}

if (!globalThis.document) {
  globalThis.Node = FakeNode;
  const appHost = new FakeNode('div');
  globalThis.document = {
    activeElement: null,
    body: new FakeNode('body'),
    getElementById: (id) => (id === 'app' ? appHost : null),
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = text; return node; },
    createElementNS: (_ns, tag) => new FakeNode(tag),
    importNode: (node) => node,
    // The shell keeps a scroll position by reading the live nav before it
    // rebuilds it, so the shim's document answers a selector the way its own
    // nodes do: nothing is found, and the caller falls back to its default.
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {}
  };
  globalThis.DOMParser = class {
    parseFromString() { return { documentElement: new FakeNode('svg') }; }
  };
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init && init.detail; }
  };
}

const root = path.join(__dirname, '..', '..');
['src/core/util.js', 'src/core/jalali.js', 'src/core/schema.js', 'src/ui/dom.js', 'src/ui/super-admin-content-shared.js']
  .forEach((file) => require(path.join(root, file)));

const CM = globalThis.CM;

const findAll = (node, predicate, out) => {
  const found = out || [];
  if (!node || !node.children) return found;
  node.children.forEach((child) => {
    if (predicate(child)) found.push(child);
    findAll(child, predicate, found);
  });
  return found;
};
const byClass = (node, name) => findAll(node, (child) => child.classList.contains(name));
const buttons = (node) => findAll(node, (child) => child.tagName === 'BUTTON');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeClient(responses) {
  const calls = [];
  const queue = (responses || []).slice();
  const next = () => {
    const value = queue.shift();
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    calls,
    get: async (requestPath) => { calls.push(requestPath); return next(); },
    post: async (requestPath, body, options) => { calls.push(['POST', requestPath, body, options]); return next(); },
    patch: async (requestPath, body, options) => { calls.push(['PATCH', requestPath, body, options]); return next(); },
    put: async (requestPath, body, options) => { calls.push(['PUT', requestPath, body, options]); return next(); },
    del: async (requestPath, options, body) => { calls.push(['DELETE', requestPath, body, options]); return next(); },
    download: async (requestPath) => { calls.push(['DOWNLOAD', requestPath]); return next(); }
  };
}

function renderHost() {
  return new FakeNode('div');
}

module.exports = { CM, FakeNode, findAll, byClass, buttons, settle, makeClient, renderHost };
