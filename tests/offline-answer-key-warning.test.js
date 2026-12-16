'use strict';
/*
 * Offline answer-key limits — the warning shown before an offline attempt.
 *
 * The standalone build freezes the attempt snapshot, including the answer key
 * of every graded question, into localStorage, where browser DevTools can read
 * it. Grading therefore cannot be made secure offline, so the student is told
 * before an attempt starts and can cancel. These tests pin that the warning is
 * shown before CM.Service.startAttempt is called, that declining starts
 * nothing, and that the wording names the graded types instead of only
 * matching items.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { CM, setup, makeScenario } = require('./support/harness');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
CM.views = {};
CM.uiState = {};
require(path.join(root, 'src', 'ui', 'student.js'));

function byText(nodes, text) {
  return nodes.find((node) => node.textContent.trim() === text) || null;
}

/** Renders the offline student portal with startAttempt spied on. */
function openPortal() {
  setup();
  const scenario = makeScenario();
  CM.auth.setStudent(scenario.student.id);
  const attempts = [];
  const navigated = [];
  const original = CM.Service.startAttempt;
  CM.Service.startAttempt = function (assignmentId, studentId) {
    attempts.push({ assignmentId, studentId });
    return original.call(this, assignmentId, studentId);
  };
  CM.shell = { render() {}, navigate(target) { navigated.push(target); } };
  globalThis.document.body.textContent = '';
  const host = shim.renderHost();
  CM.views.student.renderPortal(host);
  return {
    scenario,
    attempts,
    navigated,
    host,
    restore() { CM.Service.startAttempt = original; }
  };
}

function dialogFooterButtons() {
  const foot = shim.byClass(globalThis.document.body, 'modal-foot')[0];
  return foot ? shim.buttons(foot) : [];
}

test('the offline warning is confirmed before an attempt starts', async (t) => {
  const opened = openPortal();
  t.after(opened.restore);

  const startButton = byText(shim.buttons(opened.host), 'شروع آزمون');
  assert.ok(startButton, 'the portal offers a start button');
  startButton.click();
  await shim.settle();

  assert.equal(opened.attempts.length, 0, 'nothing starts while the warning is open');
  const message = shim.byClass(globalThis.document.body, 'modal-message')[0];
  assert.ok(message, 'the warning dialog is shown');
  assert.equal(message.textContent, CM.views.student.offlineExamWarning);

  const [, confirm] = dialogFooterButtons();
  assert.ok(confirm, 'the dialog offers a confirm button');
  confirm.click();
  await shim.settle();

  assert.equal(opened.attempts.length, 1, 'accepting starts the attempt');
  assert.equal(opened.attempts[0].assignmentId, opened.scenario.assignment.id);
  assert.match(String(opened.navigated[0] || ''), /^student\/run\//);
});

test('declining the warning does not start an attempt', async (t) => {
  const opened = openPortal();
  t.after(opened.restore);

  byText(shim.buttons(opened.host), 'شروع آزمون').click();
  await shim.settle();
  const [cancel] = dialogFooterButtons();
  assert.ok(cancel, 'the dialog offers a cancel button');
  cancel.click();
  await shim.settle();

  assert.equal(opened.attempts.length, 0, 'a declined start never reaches the service');
  assert.equal(opened.navigated.length, 0, 'the runner is not opened');
});

test('the warning names every graded type and never claims offline grading is secure', () => {
  const warning = CM.views.student.offlineExamWarning;
  assert.equal(typeof warning, 'string');
  assert.match(warning, /چندگزینه/);
  assert.match(warning, /درست\/نادرست/);
  assert.match(warning, /تطبیق/);
  assert.match(warning, /پاسخ کوتاه/);
  assert.match(warning, /DevTools|توسعه‌دهنده/);
  assert.equal(/فقط[^.؛]{0,30}تطبیق/.test(warning), false, 'matching is not singled out');
  assert.doesNotMatch(warning, /(امن|ایمن) است/, 'offline grading is never described as secure');
  assert.equal(typeof CM.views.student.confirmOfflineExamWarning, 'function');
});
