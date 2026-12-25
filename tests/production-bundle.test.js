'use strict';
/*
 * The production bundle must not carry the local workspace at all.
 *
 * The audit finding was that the served page decided its mode from a DOM
 * attribute (`data-runtime="server"`) that any visitor can remove, while the
 * whole local workspace — its renderer, its browser-local store and the API that
 * starts it — shipped inside the same bundle. These tests pin the replacement:
 * `index.html` marks those modules, `tools/build-frontend.mjs` leaves every
 * marked module out, and the published asset is checked before it is written.
 *
 * The checks run on the real minified output, and each one is paired with a
 * control build of the full page so a broken marker list cannot pass silently.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { minify } = require('terser');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const html = read('index.html');

/** The local workspace and its browser-local data layer, as index.html marks it. */
const LOCAL_MODULES = [
  '/src/core/runtime.js',
  '/src/core/dedup.js',
  '/src/core/storage.js',
  '/src/core/store.js',
  '/src/core/auth.js',
  '/src/core/import-service.js',
  '/src/ui/shell.js',
  '/src/ui/teacher-dashboard.js',
  '/src/ui/teacher-classes.js',
  '/src/ui/teacher-exams.js',
  '/src/ui/teacher-import.js',
  '/src/ui/teacher-assignments.js',
  '/src/ui/teacher-reports.js',
  '/src/ui/teacher-settings.js',
  '/src/ui/student.js',
  '/src/ui/local-preview.js'
];

/** Modules the served page cannot work without. */
const REQUIRED_MODULES = [
  '/src/ui/server.js',
  '/src/ui/server-teacher.js',
  '/src/ui/super-admin.js',
  '/src/ui/auth-screen.js',
  '/src/ui/app.js'
];

const loadBundleTools = () =>
  import(pathToFileURL(path.join(root, 'tools', 'production-bundle.mjs')).href);

/** Minifies a module list exactly the way tools/build-frontend.mjs publishes it. */
async function buildBundle(sources) {
  const bundle = sources
    .map((source) => '\n/* ' + source + ' */\n' + read(source.replace(/^\//, '')))
    .join('\n;\n');
  const minified = await minify(bundle, {
    compress: { toplevel: false },
    mangle: { toplevel: false },
    format: { comments: false },
    sourceMap: false
  });
  return minified.code;
}

// ------------------------------------------------------- the selection

test('the production page leaves every marked module out of its bundle', async () => {
  const { selectProductionSources } = await loadBundleTools();
  const { selected, excluded } = selectProductionSources(html);
  assert.deepEqual(excluded.slice().sort(), LOCAL_MODULES.slice().sort(), 'every marked module is excluded');
  for (const source of REQUIRED_MODULES) {
    assert.ok(selected.includes(source), 'the served page keeps ' + source);
  }
  for (const source of LOCAL_MODULES) {
    assert.equal(selected.includes(source), false, 'the published bundle never carries ' + source);
  }
});

test('index.html marks the local workspace and its browser-local data layer', () => {
  for (const source of LOCAL_MODULES) {
    const tag = '<script src="' + source + '" data-local-preview></script>';
    assert.ok(html.includes(tag), source + ' is marked data-local-preview');
  }
  // The served screens themselves stay unmarked: production still needs them.
  for (const source of REQUIRED_MODULES) {
    assert.ok(html.includes('<script src="' + source + '"></script>'), source + ' is part of the served page');
  }
});

// ------------------------------------------------------ the published asset

test('production brand PNG data URIs become byte-identical fingerprinted assets', async () => {
  const { externalizeBrandPngDataUris } = await loadBundleTools();
  const source = read('src/ui/brand.js');
  const result = externalizeBrandPngDataUris(source);

  assert.deepEqual(result.assets.map((asset) => asset.key).sort(), ['icon', 'logo']);
  assert.doesNotMatch(result.code, /data:image\\/png;base64,/);
  for (const asset of result.assets) {
    const original = new RegExp('\\\\b' + asset.key + ": '(?:data:image\\\\/png;base64,)([^']+)'").exec(source);
    assert.ok(original, 'the source still contains the original ' + asset.key + ' data URI');
    assert.equal(asset.bytes.toString('base64'), original[1], 'the emitted PNG bytes are unchanged');
    assert.equal(asset.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.match(asset.filename, new RegExp('^brand-' + asset.key + '\\\\.[a-f0-9]{16}\\\\.png
  const { selectProductionSources, findLocalPreviewLeaks, LOCAL_PREVIEW_MARKERS } = await loadBundleTools();
  const { selected, excluded } = selectProductionSources(html);

  // Control: the full page trips EVERY marker, so the detector still matches the
  // code it is meant to watch. A stale marker list fails here instead of passing
  // the production check below for the wrong reason.
  const full = await buildBundle(selected.concat(excluded));
  assert.deepEqual(
    findLocalPreviewLeaks(full).slice().sort(),
    LOCAL_PREVIEW_MARKERS.slice().sort(),
    'the control bundle is expected to trip every marker'
  );

  const published = await buildBundle(selected);
  assert.deepEqual(findLocalPreviewLeaks(published), [], 'the published bundle carries no local-workspace API');
  // …and it is still the application: the served entry points are in it.
  for (const name of ['serverTeacher', 'superAdmin', 'authScreen', 'publicCreator']) {
    assert.ok(published.includes(name), 'the published bundle keeps ' + name);
  }
});

test('the published bundle never assigns the local-workspace starter', async () => {
  const { selectProductionSources, assignsLocalPreviewStarter } = await loadBundleTools();
  const { selected, excluded } = selectProductionSources(html);
  assert.equal(assignsLocalPreviewStarter(await buildBundle(selected.concat(excluded))), true, 'control: the full page assigns it');
  assert.equal(assignsLocalPreviewStarter(await buildBundle(selected)), false, 'the published bundle never assigns it');
});

// ------------------------------------------- a tampered document opens nothing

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

/**
 * Loads the production module set into a document with NO `data-runtime`
 * attribute — the state an attacker reaches by deleting it in devtools — and
 * returns the globals it produced.
 */
function loadProductionPage(files) {
  const htmlElement = new FakeNode('html');
  const appHost = new FakeNode('div');
  globalThis.Node = FakeNode;
  globalThis.window = globalThis;
  globalThis.document = {
    readyState: 'loading',
    documentElement: htmlElement,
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
  delete globalThis.CM;
  files.forEach((file) => {
    const resolved = require.resolve(path.join(root, file.replace(/^\//, '')));
    delete require.cache[resolved];
    require(resolved);
  });
  return globalThis.CM;
}

test('a tampered production page has no local workspace to open', async () => {
  const { selectProductionSources } = await loadBundleTools();
  const { selected } = selectProductionSources(html);
  const files = selected.filter((source) =>
    ['/src/core/version.js', '/src/core/util.js', '/src/ui/dom.js', '/src/ui/auth-screen.js', '/src/ui/server.js', '/src/ui/app.js'].includes(source)
  );
  assert.equal(files.length, 6, 'the production page is loaded without the local-preview modules');
  const CM = loadProductionPage(files);

  // The flag the old design trusted is gone entirely — and stripping it was the
  // attack, so this page is loaded in exactly that state.
  assert.equal(globalThis.document.documentElement.getAttribute('data-runtime'), null);
  assert.equal(CM.runtime, undefined, 'the runtime flag module is not part of the published page');
  assert.equal(CM.shell, undefined, 'the workspace renderer is not part of the published page');
  assert.equal(CM.localDemo, undefined, 'the demo entry points are not part of the published page');
  assert.equal(CM.app.startLocal, undefined, 'the starter does not exist on the published page');
  assert.throws(() => CM.shell.init(), TypeError, 'a console call reaches nothing at all');

  // The page still boots the real workspace, and its offline screen offers no way in.
  CM.api = { createClient: () => ({ on() {}, health: async () => false }) };
  CM.app.boot();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const text = globalThis.document.getElementById('app').textContent;
  assert.match(text, /سرور در دسترس نیست/, 'the served page still renders its connection message');
  assert.equal(text.includes('نمایشی محلی'), false, 'no local-preview control or note is rendered');
  assert.equal(text.includes('ورود به نسخه نمایشی'), false);
});
));
    assert.ok(result.code.includes("'/assets/" + asset.filename + "'"));
  }
});

test('the published bundle carries no local-workspace API', async () => {
  const { selectProductionSources, findLocalPreviewLeaks, LOCAL_PREVIEW_MARKERS } = await loadBundleTools();
  const { selected, excluded } = selectProductionSources(html);

  // Control: the full page trips EVERY marker, so the detector still matches the
  // code it is meant to watch. A stale marker list fails here instead of passing
  // the production check below for the wrong reason.
  const full = await buildBundle(selected.concat(excluded));
  assert.deepEqual(
    findLocalPreviewLeaks(full).slice().sort(),
    LOCAL_PREVIEW_MARKERS.slice().sort(),
    'the control bundle is expected to trip every marker'
  );

  const published = await buildBundle(selected);
  assert.deepEqual(findLocalPreviewLeaks(published), [], 'the published bundle carries no local-workspace API');
  // …and it is still the application: the served entry points are in it.
  for (const name of ['serverTeacher', 'superAdmin', 'authScreen', 'publicCreator']) {
    assert.ok(published.includes(name), 'the published bundle keeps ' + name);
  }
});

test('the published bundle never assigns the local-workspace starter', async () => {
  const { selectProductionSources, assignsLocalPreviewStarter } = await loadBundleTools();
  const { selected, excluded } = selectProductionSources(html);
  assert.equal(assignsLocalPreviewStarter(await buildBundle(selected.concat(excluded))), true, 'control: the full page assigns it');
  assert.equal(assignsLocalPreviewStarter(await buildBundle(selected)), false, 'the published bundle never assigns it');
});

// ------------------------------------------- a tampered document opens nothing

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

/**
 * Loads the production module set into a document with NO `data-runtime`
 * attribute — the state an attacker reaches by deleting it in devtools — and
 * returns the globals it produced.
 */
function loadProductionPage(files) {
  const htmlElement = new FakeNode('html');
  const appHost = new FakeNode('div');
  globalThis.Node = FakeNode;
  globalThis.window = globalThis;
  globalThis.document = {
    readyState: 'loading',
    documentElement: htmlElement,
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
  delete globalThis.CM;
  files.forEach((file) => {
    const resolved = require.resolve(path.join(root, file.replace(/^\//, '')));
    delete require.cache[resolved];
    require(resolved);
  });
  return globalThis.CM;
}

test('a tampered production page has no local workspace to open', async () => {
  const { selectProductionSources } = await loadBundleTools();
  const { selected } = selectProductionSources(html);
  const files = selected.filter((source) =>
    ['/src/core/version.js', '/src/core/util.js', '/src/ui/dom.js', '/src/ui/auth-screen.js', '/src/ui/server.js', '/src/ui/app.js'].includes(source)
  );
  assert.equal(files.length, 6, 'the production page is loaded without the local-preview modules');
  const CM = loadProductionPage(files);

  // The flag the old design trusted is gone entirely — and stripping it was the
  // attack, so this page is loaded in exactly that state.
  assert.equal(globalThis.document.documentElement.getAttribute('data-runtime'), null);
  assert.equal(CM.runtime, undefined, 'the runtime flag module is not part of the published page');
  assert.equal(CM.shell, undefined, 'the workspace renderer is not part of the published page');
  assert.equal(CM.localDemo, undefined, 'the demo entry points are not part of the published page');
  assert.equal(CM.app.startLocal, undefined, 'the starter does not exist on the published page');
  assert.throws(() => CM.shell.init(), TypeError, 'a console call reaches nothing at all');

  // The page still boots the real workspace, and its offline screen offers no way in.
  CM.api = { createClient: () => ({ on() {}, health: async () => false }) };
  CM.app.boot();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const text = globalThis.document.getElementById('app').textContent;
  assert.match(text, /سرور در دسترس نیست/, 'the served page still renders its connection message');
  assert.equal(text.includes('نمایشی محلی'), false, 'no local-preview control or note is rendered');
  assert.equal(text.includes('ورود به نسخه نمایشی'), false);
});
