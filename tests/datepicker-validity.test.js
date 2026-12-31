'use strict';
/*
 * Regression guard for the Jalali picker's validity contract.
 *
 * The picker never stores the typed text: `selected` keeps the last instant that
 * parsed, so typing garbage leaves `getValue()` returning the *previous* valid
 * value while the field shows the garbage. A form that reads `getValue()` alone
 * therefore saves a time the teacher did not choose — exactly the bug this file
 * pins. The picker's own behaviour is exercised against a minimal DOM shim (the
 * repository ships no DOM test dependency); the submit guards are pinned on the
 * forms themselves, because they live inside closures a shim cannot reach.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
    this.value = '';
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
  // A <select> exposes its option children; the picker's minute list is read
  // back through it when it adds the stored minute to the list.
  get options() { return this.children.filter((child) => child.tagName === 'OPTION'); }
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
  focus() { globalThis.document.activeElement = this; }
  blur() {}
  contains() { return false; }
  getBoundingClientRect() { return { left: 0, top: 0, bottom: 0, right: 0 }; }
}

globalThis.Node = FakeNode;
globalThis.document = {
  activeElement: null,
  body: new FakeNode('body'),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = text; return node; },
  createElementNS: (_ns, tag) => new FakeNode(tag),
  importNode: (node) => node,
  addEventListener() {},
  removeEventListener() {}
};
globalThis.DOMParser = class {
  parseFromString() { return { documentElement: new FakeNode('svg') }; }
};

require(path.join(__dirname, '..', 'src', 'core', 'util.js'));
require(path.join(__dirname, '..', 'src', 'core', 'jalali.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'dom.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'datepicker.js'));

const CM = globalThis.CM;

function picker(options) {
  const instance = CM.datepicker.create(Object.assign({ withTime: true }, options || {}));
  return instance;
}

function type(instance, text) {
  instance.input.value = text;
  instance.input.dispatch('change');
}

// ----------------------------------------------------------- picker contract

test('an empty picker is valid and carries no value', () => {
  const p = picker();
  assert.equal(p.hasText(), false);
  assert.equal(p.isValid(), true);
  assert.equal(p.getValue(), null);
});

test('a stored instant round-trips through the picker', () => {
  const iso = new Date(2026, 2, 21, 14, 30).toISOString();
  const p = picker({ value: iso });
  assert.equal(p.isValid(), true);
  assert.equal(p.hasText(), true);
  assert.equal(p.getValue(), iso);
});

test('typing a valid Jalali date replaces the value', () => {
  const p = picker();
  type(p, '۱۴۰۴/۰۹/۱۲ ۱۴:۰۷');
  assert.equal(p.isValid(), true);
  assert.equal(p.input.getAttribute('aria-invalid'), 'false');
  const saved = new Date(p.getValue());
  assert.equal(saved.getHours(), 14);
  assert.equal(saved.getMinutes(), 7);
  assert.equal(CM.jalali.partsOf(saved).jm, 9);
  assert.equal(CM.jalali.partsOf(saved).jd, 12);
});

test('invalid typed text is reported and never replaces the previous value', () => {
  const iso = new Date(2026, 2, 21, 14, 30).toISOString();
  const p = picker({ value: iso });
  type(p, '۱۴۰۴/۱۳/۴۰');
  // The control says the field is invalid ...
  assert.equal(p.isValid(), false);
  assert.equal(p.input.getAttribute('aria-invalid'), 'true');
  assert.equal(p.hasText(), true);
  // ... and it still holds the old instant. This is the trap every form has to
  // close by asking isValid() before it reads getValue().
  assert.equal(p.getValue(), iso);
});

test('an out-of-range hour or minute is invalid', () => {
  const p = picker();
  type(p, '۱۴۰۴/۰۹/۱۲ ۲۴:۰۰');
  assert.equal(p.isValid(), false);
  type(p, '۱۴۰۴/۰۹/۱۲ ۱۰:۶۰');
  assert.equal(p.isValid(), false);
});

test('clearing the field returns to the empty, valid state', () => {
  const p = picker({ value: new Date(2026, 2, 21, 14, 30).toISOString() });
  type(p, '');
  assert.equal(p.hasText(), false);
  assert.equal(p.isValid(), true);
  assert.equal(p.getValue(), null);
});

// ------------------------------------------------------------- form guards

/**
 * The save handler of one form, sliced out of its module: from the first
 * `isValid()` mention back to the enclosing save function and forward past the
 * request it guards. The assertion is ordering, not mere presence — a guard
 * that runs after `getValue()` protects nothing.
 */
function guardOrder(file, marker) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', file), 'utf8');
  const index = source.indexOf(marker);
  assert.ok(index >= 0, file + ' contains the guarded handler: ' + marker);
  return index;
}

const FORMS = [
  {
    file: 'server-teacher.js',
    // The assignment create form reads both pickers after the guard.
    read: "const startIso = start.getValue();",
    guard: 'if (!start.isValid())',
    label: 'تخصیص آزمون (ساخت)'
  },
  {
    file: 'server-teacher.js',
    read: "startsAt: start.getValue(),",
    guard: 'if (!due.isValid())',
    label: 'ویرایش تخصیص'
  },
  {
    file: 'teacher-assignments.js',
    read: 'const startIso = startsAt.getValue();',
    guard: 'if (!startsAt.isValid())',
    label: 'تخصیص کلاس'
  },
  {
    file: 'game-bank.js',
    read: 'startAt: startInput.getValue(),',
    guard: 'if (!startInput.isValid())',
    label: 'تخصیص بازی'
  },
  {
    file: 'game-assignments.js',
    read: 'startAt: startInput.getValue(),',
    guard: 'if (!startInput.isValid())',
    label: 'ویرایش تخصیص بازی'
  }
];

test('every dated save form refuses an invalid field before it reads the value', () => {
  FORMS.forEach((form) => {
    const read = guardOrder(form.file, form.read);
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', form.file), 'utf8');
    const guard = source.indexOf(form.guard);
    assert.ok(guard >= 0, form.label + ' asks isValid()');
    assert.ok(guard < read, form.label + ' checks validity before it reads getValue()');
  });
});
