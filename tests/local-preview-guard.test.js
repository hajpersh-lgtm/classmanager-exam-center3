'use strict';
/*
 * The client-only demonstration workspace ("local offline preview") must not be
 * reachable on a served page.
 *
 * The same sources build two pages: the standalone single-file artifact, where
 * the local workspace is the whole product, and the production bundle, which is
 * marked `data-runtime="server"` on `<html>`. These tests pin the difference
 * from the outside — the public entry points, the global the console could call,
 * the offline screen's buttons and the internal-workspace renderer — so a later
 * change cannot quietly re-open the served site, and the offline artifact keeps
 * the capability it exists for.
 *
 * The modules are plain scripts, so they run against a minimal DOM shim instead
 * of a browser (the repository ships no DOM test dependency).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const ui = (name) => path.join(root, 'src', 'ui', name);
const core = (name) => path.join(root, 'src', 'core', name);

// ---------------------------------------------------------------- DOM shim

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
    this.id = '';
  }
  get classList() {
    const self = this;
    const list = () => String(self.className || '').split(/\s+/).filter(Boolean);
    return {
      add: (name) => {
        if (!list().includes(name)) self.className = list().concat(name).join(' ');
      },
      remove: (name) => {
        self.className = list().filter((item) => item !== name).join(' ');
      },
      contains: (name) => list().includes(name),
      toggle: (name, force) => {
        const on = force === undefined ? !list().includes(name) : Boolean(force);
        if (on) self.classList.add(name);
        else self.classList.remove(name);
        return on;
      }
    };
  }
  get childNodes() {
    return this.children;
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  appendChild(child) {
    if (!child) return child;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child) {
    return this.appendChild(child);
  }
  addEventListener(type, handler) {
    (this.listeners[type] = this.listeners[type] || []).push(handler);
  }
  removeEventListener() {}
  dispatch(type, event) {
    const payload = Object.assign(
      { type, preventDefault() { payload.defaultPrevented = true; }, target: this },
      event || {}
    );
    (this.listeners[type] || []).forEach((handler) => handler(payload));
    return payload;
  }
  click() {
    return this.dispatch('click');
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  querySelectorAll() {
    return [];
  }
  querySelector() {
    return null;
  }
}

let appHost = null;

/** A fresh document; `attributes` land on <html> exactly as the build emits them. */
function installDocument(attributes) {
  const html = new FakeNode('html');
  Object.entries(attributes || {}).forEach(([name, value]) => html.setAttribute(name, value));
  appHost = new FakeNode('div');
  globalThis.Node = FakeNode;
  globalThis.window = globalThis;
  globalThis.document = {
    // Deferred boot: the tests decide when the app starts.
    readyState: 'loading',
    documentElement: html,
    activeElement: null,
    body: new FakeNode('body'),
    getElementById: (id) => (id === 'app' ? appHost : null),
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode('#text');
      node.textContent = text;
      return node;
    },
    createElementNS: (_ns, tag) => new FakeNode(tag),
    importNode: (node) => node,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };
  globalThis.DOMParser = class {
    parseFromString() {
      return { documentElement: new FakeNode('svg') };
    }
  };
  return appHost;
}

/** Loads the plain-script modules from a clean global, in page order. */
function load(attributes, files) {
  installDocument(attributes);
  const all = [core('version.js'), core('runtime.js'), core('util.js')]
    .concat([ui('dom.js'), ui('auth-screen.js')])
    .concat(files);
  delete globalThis.CM;
  all.forEach((file) => {
    delete require.cache[require.resolve(file)];
  });
  all.forEach((file) => require(file));
  return globalThis.CM;
}

const SERVED = { 'data-runtime': 'server' };
const STANDALONE = {};

const textOf = (node) => (node ? node.textContent : '');

// --------------------------------------------------------------- the flag

test('only the served page reports itself as a server build', () => {
  let CM = load(STANDALONE, []);
  assert.equal(CM.runtime.isServerBuild(), false, 'the standalone artifact is not a server build');
  assert.equal(CM.runtime.localModeAllowed(), true, 'the standalone artifact keeps its local workspace');

  CM = load(SERVED, []);
  assert.equal(CM.runtime.isServerBuild(), true);
  assert.equal(CM.runtime.localModeAllowed(), false, 'a served page never allows the local workspace');

  // The flag is read at call time, never cached at load time.
  globalThis.document.documentElement.removeAttribute('data-runtime');
  assert.equal(CM.runtime.localModeAllowed(), true, 'the attribute decides at call time');
});

// ------------------------------------------------------- app.js entry points

test('a served page exposes no global that starts the local workspace', () => {
  const CM = load(SERVED, [ui('app.js')]);
  assert.equal(typeof CM.app.startLocal, 'undefined', 'CM.app.startLocal must not exist on a served page');
  assert.equal(typeof CM.app.boot, 'function');
});

test('a served page never hands the server workspace a local-workspace handle', () => {
  const CM = load(SERVED, [ui('app.js')]);
  const calls = [];
  CM.server = { start: (options) => calls.push(options) };
  CM.app.boot();
  assert.equal(calls.length, 1, 'boot starts the server workspace once');
  assert.equal(calls[0], undefined, 'boot hands the server workspace no local-workspace options');
  assert.equal(CM.localDemo, undefined, 'a served page carries no local-preview module to offer');
});

test('the standalone offline build keeps its local workspace', () => {
  const CM = load(STANDALONE, [ui('local-preview.js'), ui('app.js')]);
  assert.equal(typeof CM.app.startLocal, 'function', 'the offline artifact can still open it');
  assert.equal(typeof CM.localDemo, 'object', 'the offline artifact keeps the entry points server.js asks for');
  assert.equal(typeof CM.localDemo.offlineButton, 'function', 'the offline screen can still offer it');
  assert.equal(typeof CM.localDemo.offlineNote, 'function', 'the offline note is still offered');
  assert.equal(CM.localDemo.signInLink, undefined, 'the sign-in link is no longer part of the handle');
});

test('the offline artifact opens its workspace from a page that created no data layer', () => {
  // The served page builds CM.store and CM.auth from its server session
  // (src/ui/server.js). The standalone artifact has no session to borrow, so
  // its workspace must build both itself — otherwise start() reads an
  // undefined CM.store and the offline screen's entry does nothing.
  const CM = load(STANDALONE, [ui('local-preview.js')]);
  const adapters = [];
  let initialized = 0;
  globalThis.addEventListener = () => {};
  CM.storage = { createLocalStorageAdapter: (win) => ({ kind: 'local', available: true, win: win }) };
  CM.createStore = (adapter) => {
    adapters.push(adapter);
    return {
      init: () => { initialized += 1; },
      getDiagnostics: () => ({ available: true, loadError: null, notes: [] })
    };
  };
  CM.createAuth = () => ({ local: true });
  CM.shell = { init: () => {}, addNotice: () => {} };
  CM.schema = { STORAGE_KEY: 'cmec_state_v1' };

  assert.equal(CM.store, undefined, 'the artifact starts with no store, like the real page');
  CM.localDemo.start();

  assert.equal(adapters.length, 1, 'start() builds the local store from the browser storage adapter');
  assert.equal(initialized, 1, 'the store is initialized before the workspace renders');
  assert.equal(typeof CM.store.getDiagnostics, 'function', 'the workspace reads the store it just built');
  assert.equal(CM.auth.local, true, 'the workspace gets its own local auth');
});

// ------------------------------------------------- the offline screen's UI

async function offlineScreen(attributes, options) {
  const withLocal = Boolean(options && options.withLocal);
  const files = (withLocal ? [ui('local-preview.js')] : []).concat([ui('server.js')]);
  const CM = load(attributes, files);
  CM.api = {
    createClient: () => ({
      on() {},
      health: async () => false,
      get: async () => {
        const error = new Error('offline');
        error.status = 0;
        throw error;
      }
    })
  };
  await CM.server.start();
  return { CM, text: textOf(globalThis.document.getElementById('app')) };
}

test('the production offline screen offers no way into the local workspace', async () => {
  const { CM, text } = await offlineScreen(SERVED);
  assert.match(text, /سرور در دسترس نیست/, 'the connection message is still shown');
  assert.equal(text.includes('نمایشی محلی'), false, 'no local-preview control or note is rendered');
  assert.equal(text.includes('ورود به نسخه نمایشی'), false);
  assert.equal(CM.localDemo, undefined, 'the production page carries no local-preview module at all');
});

test('the offline artifact still offers its local workspace', async () => {
  const { text } = await offlineScreen(STANDALONE, { withLocal: true });
  assert.match(text, /ورود به نسخه نمایشی محلی/, 'the offline artifact keeps the entry it exists for');
});

test('the development sign-in screen carries no local-preview link', async () => {
  // The development page serves the local-preview module (index.html marks it
  // `data-local-preview`), so this is the page that used to show the link.
  const CM = load(STANDALONE, [ui('local-preview.js'), ui('server.js')]);
  CM.api = {
    createClient: () => ({
      on() {},
      health: async () => true,
      get: async () => {
        const error = new Error('unauthorized');
        error.status = 401;
        throw error;
      }
    })
  };
  await CM.server.start();
  const text = textOf(globalThis.document.getElementById('app'));
  assert.match(text, /ورود/, 'the sign-in form is rendered');
  assert.equal(text.includes('نمایشی محلی'), false, 'the sign-in form has no local-preview link or button');
  assert.equal(text.includes('نسخه نمایشی'), false, 'no demonstration wording is left on the sign-in form');

  // The offline screen — the artifact's own product — still offers its entry.
  const offline = await offlineScreen(STANDALONE, { withLocal: true });
  assert.match(offline.text, /ورود به نسخه نمایشی محلی/, 'the offline artifact keeps its entry');
});

test('the sign-in screen of a served page carries no local-preview link', async () => {
  const CM = load(SERVED, [ui('server.js')]);
  CM.api = {
    createClient: () => ({
      on() {},
      health: async () => true,
      get: async () => {
        const error = new Error('unauthorized');
        error.status = 401;
        throw error;
      }
    })
  };
  await CM.server.start();
  const text = textOf(globalThis.document.getElementById('app'));
  assert.match(text, /ورود/, 'the sign-in form is rendered');
  assert.equal(text.includes('نمایشی محلی'), false, 'the sign-in screen has no local-preview link');
});

// ------------------------------------- the internal workspace renderer

test('the internal workspace renderer refuses to run on a served page', () => {
  const CM = load(SERVED, [ui('shell.js')]);
  assert.throws(() => CM.shell.init(), /غیرفعال/, 'init() cannot open the internal workspace');
  assert.throws(() => CM.shell.render(), /غیرفعال/, 'render() cannot paint the internal workspace');
});

test('the standalone build does not refuse on the same guard', () => {
  const CM = load(STANDALONE, [ui('shell.js')]);
  let message = '';
  try {
    CM.shell.init();
  } catch (error) {
    message = String((error && error.message) || '');
  }
  assert.equal(/غیرفعال/.test(message), false, 'the guard is the only thing this test rules out');
});

// ------------------------------------------------ the production build

test('the production page build marks itself as the server build', () => {
  const build = fs.readFileSync(path.join(root, 'tools', 'build-frontend.mjs'), 'utf8');
  assert.match(build, /data-runtime="server"/, 'the build injects the flag');
  assert.match(build, /missing data-runtime="server"/, 'the build refuses to emit a page without it');
  // The standalone build must NOT add the flag: the local workspace is the product there.
  const standalone = fs.readFileSync(path.join(root, 'build.mjs'), 'utf8');
  assert.equal(standalone.includes('data-runtime'), false, 'the standalone build never closes its own workspace');
});

test('the served page ships the runtime module before anything that reads it', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const runtime = html.indexOf('/src/core/runtime.js');
  const shell = html.indexOf('/src/ui/shell.js');
  const server = html.indexOf('/src/ui/server.js');
  const app = html.indexOf('/src/ui/app.js');
  assert.ok(runtime > 0, 'runtime.js is part of the page');
  assert.ok(runtime < shell && runtime < server && runtime < app, 'runtime.js loads first');
});
