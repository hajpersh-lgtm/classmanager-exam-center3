'use strict';
/*
 * Server mode: importing a CMQ package that arrives with warnings.
 *
 * The teacher's import screen (src/ui/server-teacher.js) validates the ZIP in
 * the browser and then opens the review screen for the package. A package may
 * be acceptable and still carry warnings — an ignored macOS sidecar file, a
 * hidden file, an unexpected entry — and the review screen names them in one
 * line at the top.
 *
 * That line is drawn by the shared `messages` helper. It used to be declared
 * inside `renderImport`, so the review screen called an identifier that was not
 * in its scope and the whole screen failed with `ReferenceError: messages is
 * not defined`; a package with warnings therefore could not be reviewed at all
 * in Production. This test drives the real import screen up to the review
 * screen and asserts the warnings line renders, so the scope of that helper can
 * never silently break the review again.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
const { CM } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const { findAll, settle } = shim;

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'core', 'paged-list.js'));
// The review card typesets a question's formulas through the bundled renderer.
require(path.join(root, 'src', 'core', 'math.js'));
require(path.join(root, 'src', 'ui', 'auth-screen.js'));
require(path.join(root, 'src', 'ui', 'cmq-review-card.js'));
require(path.join(root, 'src', 'ui', 'server.js'));
require(path.join(root, 'src', 'ui', 'server-teacher.js'));

/**
 * The import screen reads the picked file through `D.readFileBuffer`, which
 * uses the browser's FileReader; the shim has no file system, so the test
 * supplies one that hands back the bytes the fixture already holds.
 */
class FakeFileReader {
  readAsArrayBuffer(file) {
    this.result = file.bytes;
    setTimeout(() => {
      if (this.onload) this.onload();
    }, 0);
  }
}
globalThis.FileReader = FakeFileReader;

function manifest() {
  return {
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 1, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: 1
  };
}

function question() {
  return {
    id: 'q-001',
    number: '1',
    type: 'single_choice',
    text: 'حاصل ۲ + ۲ چند است؟',
    options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }],
    answer: { value: 'b', provenance: 'explicit' },
    score: 1,
    difficulty: 'easy',
    subject: 'ریاضی',
    confidence: { overall: 0.9, text: 0.9, options: 0.9, answer: 0.9, score: 0.9 }
  };
}

/**
 * One valid package that is accepted with warnings: the ignored macOS sidecar
 * file and the hidden `.DS_Store` are exactly the two warnings the validator
 * reports for it.
 */
function packageWithWarnings() {
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest())),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: [question()] })),
    entry('__MACOSX/._manifest.json', 'sidecar'),
    entry('.DS_Store', 'x')
  ]);
}

function pagedEnvelope(items, requestPath) {
  const query = new URL('http://test' + requestPath).searchParams;
  return {
    items: items,
    total: items.length,
    page: Number(query.get('page') || 1),
    pageSize: Number(query.get('pageSize') || 25),
    totalPages: 1
  };
}

/** Renders the teacher's import screen against a fake API client. */
async function renderImportScreen() {
  const client = {
    get: async (requestPath) => {
      const pathOnly = String(requestPath).split('?')[0];
      if (pathOnly === '/workspaces/ws-1/classes') {
        return pagedEnvelope([{ id: 'cl-1', name: 'ششم ب', grade: 'ششم' }], requestPath);
      }
      throw new Error('unexpected request: ' + requestPath);
    },
    post: async (requestPath) => {
      if (requestPath === '/workspaces/ws-1/cmq-reviews') {
        // The server's own review session, with no approval recorded yet.
        return { review: { id: 'rev-1', approvals: [] } };
      }
      throw new Error('unexpected POST ' + requestPath);
    },
    patch: async (requestPath) => {
      throw new Error('unexpected PATCH ' + requestPath);
    },
    del: async (requestPath) => {
      throw new Error('unexpected DELETE ' + requestPath);
    }
  };
  const app = shim.renderHost();
  CM.serverCtx = {
    state: {
      view: 'import',
      client: client,
      workspaceId: 'ws-1',
      workspace: { name: 'فضای آزمایشی', role: 'teacher' },
      session: { user: { name: 'معلم' }, profile: { grade: 'ششم' } }
    },
    app: () => app,
    setView(node, children) {
      node.children = [];
      node._text = '';
      const append = (child) => {
        if (child == null || child === false) return;
        if (Array.isArray(child)) child.forEach(append);
        else if (child && child.tagName) node.appendChild(child);
      };
      append(children);
    },
    errorBox: (message) => CM.dom.h('div', { class: 'error-box', text: message }),
    infoBox: (message) => CM.dom.h('div', { class: 'info-box', text: message }),
    pageHead: (title, subtitle, actions) => CM.dom.pageHead(title, subtitle, actions),
    renderTeacher: () => {},
    logout: () => {}
  };
  await CM.serverTeacher.render('import');
  return app;
}

const textOf = (node) => String((node && node.textContent) || '');

/**
 * Polls the fake screen until `predicate` holds, so the async import can finish.
 * A failed import is reported by the screen's own error box, so that message is
 * the failure — not a bare timeout.
 */
async function waitFor(predicate, label, screen) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = predicate();
    if (value) return value;
    const errors = findAll(screen, (node) => node.classList.contains('error-box')).map(textOf);
    if (errors.length) assert.fail('the import screen reported: ' + errors.join(' / '));
    await settle();
  }
  assert.fail('timed out waiting for ' + label);
}

test('a package with warnings opens the review screen and names them', async () => {
  const app = await renderImportScreen();
  const input = findAll(app, (node) => node.tagName === 'INPUT' && node.attributes.type === 'file')[0];
  assert.ok(input, 'the import screen offers its package file input');

  input.files = [{ name: 'riazi-sheshom.cmq.zip', bytes: packageWithWarnings() }];
  input.dispatch('change');

  const screen = await waitFor(
    () => (textOf(app).includes('بازبینی بستهٔ CMQ Xdars') ? app : null),
    'the review screen to render',
    app
  );

  // The failure this test guards against surfaced as an error box on the import
  // screen instead of the review screen.
  const errors = findAll(app, (node) => node.classList.contains('error-box')).map(textOf);
  assert.deepEqual(errors, [], 'no error box is shown for a package that was accepted');

  const text = textOf(screen);
  assert.ok(!text.includes('messages is not defined'), 'the review screen names the package warnings, not a scope error');
  assert.match(text, /هشدار بسته/, 'the review screen has its package-warning line');
  assert.ok(text.includes('فایل‌های جانبی macOS نادیده گرفته شد.'), 'the first package warning is named');
  assert.ok(text.includes('فایل پنهان «.DS_Store» نادیده گرفته شد.'), 'the second package warning is named');

  const cards = findAll(screen, (node) => node.classList.contains('cmq-q'));
  assert.equal(cards.length, 1, 'the accepted question is offered for review');
});
