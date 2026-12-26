'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '..', 'src', 'core', 'math.js');
const source = fs.readFileSync(sourcePath, 'utf8');

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.parentNode = null;
    this.className = '';
    this._text = '';
    this._html = '';
    this.rel = '';
    this.href = '';
    this.src = '';
    this.async = false;
    this.onload = null;
    this.onerror = null;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  set textContent(value) {
    this._text = String(value);
    this._html = '';
    this.children = [];
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set innerHTML(value) {
    this._html = String(value);
    this._text = '';
    this.children = [];
  }

  get innerHTML() {
    return this._html;
  }
}

function loadMath(katex, deferredProduction = true, WeakRefImpl) {
  const head = new FakeNode('head');
  const documentElement = new FakeNode('html');
  const document = {
    head,
    documentElement,
    createElement: (tag) => new FakeNode(tag),
    querySelectorAll(selector) {
      if (selector !== '.math-formula > .math-fallback') return [];
      const matches = [];
      const visit = (node) => {
        (node.children || []).forEach((child) => {
          if (
            child.className === 'math-formula' &&
            child.children &&
            child.children.some((nested) => nested.className === 'cmq-formula math-fallback')
          ) {
            child.children.forEach((nested) => {
              if (nested.className === 'cmq-formula math-fallback') matches.push(nested);
            });
          }
          visit(child);
        });
      };
      visit(documentElement);
      return matches;
    }
  };
  const sandbox = { document };
  sandbox.globalThis = sandbox;
  if (katex) sandbox.katex = katex;
  if (WeakRefImpl !== undefined) sandbox.WeakRef = WeakRefImpl;
  const runtimeSource = deferredProduction
    ? source.replace('__CM_KATEX_ASSET_URL__', '/assets/katex.test.js')
    : source;
  vm.runInNewContext(runtimeSource, sandbox, { filename: sourcePath });
  return { CM: sandbox.CM, head, documentElement, document, sandbox };
}

const fakeKatex = {
  renderToString(value) {
    return '<span class="katex">' + String(value) + '</span>';
  }
};

test('a page without formulas does not request KaTeX', () => {
  const runtime = loadMath();
  const host = new FakeNode('div');
  assert.equal(runtime.CM.math.appendFormulas(host, []), null);
  assert.equal(runtime.head.children.length, 0);
});

test('Production loads KaTeX JS and CSS only when formulas are present, then upgrades fallbacks', async () => {
  const runtime = loadMath();
  const host = new FakeNode('div');
  const box = runtime.CM.math.appendFormulas(host, ['x + 1', '\\frac{1}{2}']);
  const holders = box.children;

  assert.equal(holders.length, 2);
  assert.match(holders[0].children[0].className, /math-fallback/);
  const scripts = runtime.head.children.filter((node) => node.tagName === 'SCRIPT');
  const styles = runtime.head.children.filter((node) => node.tagName === 'LINK');
  assert.equal(scripts.length, 1, 'one shared deferred script request');
  assert.equal(styles.length, 1, 'one shared deferred stylesheet request');
  assert.equal(scripts[0].src, '/assets/katex.test.js');
  assert.equal(scripts[0].async, true);
  assert.equal(styles[0].href, '/src/vendor/katex/katex.min.css');

  runtime.sandbox.katex = fakeKatex;
  styles[0].onload();
  scripts[0].onload();
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(holders[0].innerHTML, /class="katex"/);
  assert.match(holders[1].innerHTML, /class="katex"/);
});

test('a failed stylesheet keeps formulas readable and retries even after the engine loads', async () => {
  const runtime = loadMath();
  const host = new FakeNode('div');
  const firstBox = runtime.CM.math.appendFormulas(host, ['x + 1']);
  const firstHolder = firstBox.children[0];
  const firstStyle = runtime.head.children.find((node) => node.tagName === 'LINK');
  const script = runtime.head.children.find((node) => node.tagName === 'SCRIPT');

  runtime.sandbox.katex = fakeKatex;
  script.onload();
  firstStyle.onerror();
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(firstHolder.children[0].className, /math-fallback/);
  const secondBox = runtime.CM.math.appendFormulas(host, ['y + 2']);
  const secondHolder = secondBox.children[0];
  assert.match(secondHolder.children[0].className, /math-fallback/);

  const retryStyles = runtime.head.children.filter((node) => node.tagName === 'LINK');
  const scripts = runtime.head.children.filter((node) => node.tagName === 'SCRIPT');
  assert.equal(retryStyles.length, 1, 'a failed stylesheet request is retried');
  assert.equal(scripts.length, 1, 'the successfully loaded engine is not downloaded twice');

  retryStyles[0].onload();
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(firstHolder.innerHTML, /class="katex"/);
  assert.match(secondHolder.innerHTML, /class="katex"/);
});

test('an eagerly loaded KaTeX engine preserves synchronous rendering in development and offline builds', () => {
  const runtime = loadMath(fakeKatex, false);
  const host = new FakeNode('div');
  const box = runtime.CM.math.appendFormulas(host, ['x + 1']);
  assert.match(box.children[0].innerHTML, /class="katex"/);
  assert.equal(runtime.head.children.length, 0);
});

test('a preloaded KaTeX engine in Production still waits for its deferred stylesheet', async () => {
  const runtime = loadMath(fakeKatex);
  const host = new FakeNode('div');
  const box = runtime.CM.math.appendFormulas(host, ['x + 1']);
  const holder = box.children[0];

  assert.match(holder.children[0].className, /math-fallback/);
  const styles = runtime.head.children.filter((node) => node.tagName === 'LINK');
  const scripts = runtime.head.children.filter((node) => node.tagName === 'SCRIPT');
  assert.equal(styles.length, 1, 'the deferred stylesheet is requested');
  assert.equal(scripts.length, 0, 'an existing KaTeX engine is not downloaded again');

  styles[0].onload();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(holder.innerHTML, /class="katex"/);
});


test('Production upgrades formulas in browsers without WeakRef without retaining detached DOM nodes', async () => {
  const runtime = loadMath(null, true, null);
  const host = new FakeNode('div');
  runtime.documentElement.appendChild(host);

  const box = runtime.CM.math.appendFormulas(host, ['\\frac{1}{2}', '\\sqrt{3}']);
  const holders = box.children;
  assert.equal(holders.length, 2);
  assert.match(holders[0].children[0].className, /math-fallback/);

  const styles = runtime.head.children.filter((node) => node.tagName === 'LINK');
  const scripts = runtime.head.children.filter((node) => node.tagName === 'SCRIPT');
  assert.equal(styles.length, 1);
  assert.equal(scripts.length, 1);

  runtime.sandbox.katex = fakeKatex;
  styles[0].onload();
  scripts[0].onload();
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(holders[0].innerHTML, /class="katex"/);
  assert.match(holders[1].innerHTML, /class="katex"/);
});

test('a detached formula holder can still upgrade without being strongly retained by the renderer', async () => {
  const references = [];
  class TestWeakRef {
    constructor(target) {
      this.target = target;
      references.push(this);
    }
    deref() {
      return this.target;
    }
  }

  const runtime = loadMath(null, true, TestWeakRef);
  const holder = runtime.CM.math.formulaNode('x + 1');
  assert.match(holder.children[0].className, /math-fallback/);
  assert.equal(holder.parentNode, null, 'the holder is deliberately detached');
  assert.equal(references.length, 1, 'the renderer tracks one weak reference');

  runtime.sandbox.katex = fakeKatex;
  const style = runtime.head.children.find((node) => node.tagName === 'LINK');
  const script = runtime.head.children.find((node) => node.tagName === 'SCRIPT');
  style.onload();
  script.onload();
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(holder.innerHTML, /class="katex"/, 'a retained detached holder still upgrades');
});

test('collected pending formula holders are discarded safely when the renderer becomes ready', async () => {
  let weakReference;
  class TestWeakRef {
    constructor(target) {
      this.target = target;
      weakReference = this;
    }
    deref() {
      return this.target;
    }
  }

  const runtime = loadMath(null, true, TestWeakRef);
  let holder = runtime.CM.math.formulaNode('y + 2');
  assert.equal(holder.children.length, 1);
  assert.ok(weakReference);
  holder = null;
  weakReference.target = null; // Simulate the browser collecting a removed formula node.

  runtime.sandbox.katex = fakeKatex;
  runtime.head.children.find((node) => node.tagName === 'LINK').onload();
  runtime.head.children.find((node) => node.tagName === 'SCRIPT').onload();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(weakReference.deref(), null, 'the renderer tolerates an already-collected holder');
});

test('unsafe formula commands keep the readable fallback and do not load KaTeX', () => {
  const runtime = loadMath();
  const host = new FakeNode('div');
  const box = runtime.CM.math.appendFormulas(host, ['\\href{https://example.com}{open}']);
  assert.match(box.children[0].children[0].className, /math-fallback/);
  assert.equal(runtime.head.children.length, 0);
});
