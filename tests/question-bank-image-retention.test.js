'use strict';
/*
 * Saving an edited question never drops the pictures it already carries.
 *
 * The bank list a teacher clicks «ویرایش» on carries a picture *count*, not the
 * pictures themselves, so the form opens on the full row. Two things can go
 * wrong there and both silently deleted a question's images:
 *
 *   1. the form saved from the list row (assets unknown) and posted `assets: []`;
 *   2. the detail request failed, and the form still posted an empty list.
 *
 * The test drives the real modal, saves, and reads the payload the form sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
const { CM, setup } = require('./support/harness');
require(path.join(__dirname, '..', 'src', 'ui', 'taxonomy-fields.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'statement-editor.js'));
require(path.join(__dirname, '..', 'src', 'core', 'question-images.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'question-images.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'teacher-question-bank.js'));

const { findAll, settle } = shim;
const bank = CM.teacherQuestionBank;

const PNG_DATA_URL = 'data:image/png;base64,' + 'A'.repeat(64);
const STORED_ASSET = { path: 'assets/fraction.png', dataUrl: PNG_DATA_URL, alt: 'کسر یک‌دوم', mime: 'image/png' };

/** A row as the bank list hands it to the form: a count, no pictures. */
function listRow() {
  return {
    id: 'q-1',
    type: 'mcq',
    text: 'حاصل کسر زیر چند است؟',
    options: ['۱', '۲'],
    correct: 0,
    points: 1,
    grade: 'ششم',
    subject: 'ریاضی',
    difficulty: 'آسان',
    tags: [],
    assetCount: 1,
    publishStatus: 'draft',
    status: 'active'
  };
}

/** A stand-in for the server that records what the form sent. */
function serverStub(options) {
  const opts = options || {};
  const calls = { patch: null, post: null, get: 0 };
  return {
    calls: calls,
    get: async (requestPath) => {
      calls.get += 1;
      if (requestPath === '/taxonomy') return CM.taxonomy.catalog();
      if (opts.detailFails) throw new Error('network down');
      return Object.assign({}, listRow(), { assets: [STORED_ASSET] });
    },
    post: async (requestPath, body) => {
      if (/\/questions$/.test(requestPath)) calls.post = { requestPath: requestPath, body: body };
      return { ok: true };
    },
    patch: async (requestPath, body) => {
      calls.patch = { requestPath: requestPath, body: body };
      return Object.assign({}, listRow(), body);
    }
  };
}

function mount(server) {
  setup();
  CM.serverCtx = { state: { client: server, workspaceId: 'ws-1' } };
}

function panel() {
  const overlays = findAll(document.body, (node) => node.classList.contains('modal-overlay'));
  assert.ok(overlays.length, 'a modal is open');
  return overlays[overlays.length - 1].children[0];
}

async function save() {
  const button = findAll(panel(), (node) => node.tagName === 'BUTTON' && node.textContent.indexOf('ذخیره') >= 0)[0];
  assert.ok(button, 'the save button is in the modal');
  button.click();
  await settle();
  await settle();
}

test('editing a list row keeps the pictures the detail request returned', async () => {
  const server = serverStub();
  mount(server);

  await bank.openForm(listRow(), () => {});
  await settle();
  await save();

  assert.ok(server.calls.patch, 'the form saved');
  assert.equal(server.calls.get > 0, true, 'the full row was requested');
  assert.deepEqual(
    (server.calls.patch.body.assets || []).map((asset) => asset.path),
    ['assets/fraction.png'],
    'the stored picture travels with the saved question'
  );
});

test('when the detail request fails, saving sends no asset list at all', async () => {
  const server = serverStub({ detailFails: true });
  mount(server);

  await bank.openForm(listRow(), () => {});
  await settle();
  await save();

  assert.ok(server.calls.patch, 'the question is still editable');
  assert.equal(
    Object.prototype.hasOwnProperty.call(server.calls.patch.body, 'assets'),
    false,
    'an unknown picture list is omitted instead of posted empty'
  );
  const warnings = findAll(panel(), (node) => node.classList.contains('notice-warn'));
  assert.equal(warnings.length, 1, 'the teacher is told the pictures did not load');
});

test('a new question still sends its own (empty) picture list', async () => {
  const server = serverStub();
  mount(server);

  await bank.openForm(null, () => {});
  await settle();
  const gradeHost = findAll(panel(), (node) => node.classList.contains('taxonomy-fields'))[0];
  const choose = (label, value) => {
    const select = findAll(gradeHost, (node) => node.getAttribute && node.getAttribute('aria-label') === label)[0];
    assert.ok(select, 'the ' + label + ' select exists');
    select.value = value;
    select.dispatch('change');
  };
  choose('پایه تحصیلی', 'ششم');
  choose('درس', 'ریاضی');
  // An essay question needs only its text, so the test writes nothing else.
  const typeSelect = findAll(panel(), (node) => node.tagName === 'SELECT')[0];
  assert.ok(typeSelect, 'the question type select exists');
  typeSelect.value = 'essay';
  typeSelect.dispatch('change');
  const textInput = findAll(panel(), (node) => node.tagName === 'TEXTAREA')[0];
  assert.ok(textInput, 'the question text is in the modal');
  textInput.value = 'حاصل ۲+۲ چند است؟';
  textInput.dispatch('input');
  await save();

  assert.ok(server.calls.post, 'the form saved');
  assert.deepEqual(server.calls.post.body.assets, [], 'a new question posts an empty picture list');
});
