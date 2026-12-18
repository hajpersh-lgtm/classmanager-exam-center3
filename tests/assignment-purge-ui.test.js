'use strict';
/*
 * The teacher's permanent-deletion confirmation (client side).
 *
 * The dialog is the only gate before a destructive request, so these tests
 * drive it the way a teacher does — click "انصراف" or click the destructive
 * button — and assert what the request layer sees: nothing on cancel, exactly
 * one call on confirm (even on a double click), and a dialog that stays open
 * with its buttons usable when the request fails.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'ui', 'assignment-purge.js'));

const P = shim.CM.assignmentPurge;
const CONFIRM_LABEL = 'بله، حذف دائمی آزمون و نتایج';
const CANCEL_LABEL = 'انصراف';

function overlays() {
  return shim.findAll(globalThis.document.body, (node) => node.classList.contains('modal-overlay'));
}

function currentOverlay() {
  const list = overlays();
  return list[list.length - 1];
}

function buttonByText(node, text) {
  return shim
    .findAll(node, (child) => child.tagName === 'BUTTON')
    .find((child) => child.textContent.trim() === text);
}

function toastText() {
  return shim
    .findAll(globalThis.document.body, (node) => node.classList.contains('toast-host'))
    .map((node) => node.textContent)
    .join('\n');
}

test('the warning names what is deleted, what survives and that it is irreversible', async () => {
  const promise = P.confirm({ subtitle: 'آزمون نمونه — کلاس ششم', purge: async () => ({ ok: true }) });
  const overlay = currentOverlay();
  const text = overlay.textContent;

  assert.match(text, /هشدار: حذف دائمی آزمون/);
  assert.match(text, /پاسخ‌های ثبت‌شده، برگه‌های آزمون، نمرات، نتایج و سوابق شرکت دانش‌آموزان/);
  assert.match(text, /این عملیات قابل بازگشت نیست/);
  assert.match(text, /نسخه اصلی آزمون و سؤال‌های موجود در بانک سؤال/);
  assert.match(text, /تخصیص‌های همین آزمون به کلاس‌های دیگر حذف نخواهند شد/);
  assert.match(text, /آیا از حذف دائمی این آزمون و تمام نتایج آن اطمینان دارید؟/);
  assert.match(text, /آزمون نمونه — کلاس ششم/, 'the dialog names the assignment it will delete');
  assert.ok(buttonByText(overlay, CANCEL_LABEL), 'a cancel button exists');
  const confirm = buttonByText(overlay, CONFIRM_LABEL);
  assert.ok(confirm, 'the destructive button exists');
  assert.match(confirm.className, /btn-danger/, 'the destructive button is styled as dangerous');

  // Cancel: the dialog closes and the request layer is never called.
  buttonByText(overlay, CANCEL_LABEL).click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, false);
});

test('cancelling sends no request at all', async () => {
  let calls = 0;
  const promise = P.confirm({ purge: async () => { calls += 1; return { ok: true }; } });
  buttonByText(currentOverlay(), CANCEL_LABEL).click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, false);
  assert.equal(calls, 0, 'cancel must not reach the API');
});

test('confirming sends exactly one request and reports the success message', async () => {
  const calls = [];
  const promise = P.confirm({ purge: async () => { calls.push('purge'); return { ok: true, deleted: true }; } });
  const overlay = currentOverlay();
  const confirm = buttonByText(overlay, CONFIRM_LABEL);
  confirm.click();
  // A second click while the request is in flight must not send a second delete.
  confirm.click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, true);
  assert.equal(calls.length, 1, 'a double click still sends one request');
  assert.match(toastText(), /آزمون و تمام نتایج مرتبط با آن با موفقیت حذف شدند/);
});

// ---------------------------------------------------------------------------
// The assignments table offers «حذف دائمی» only when the server says so
// explicitly (`row.canPurge === true`). false, null and undefined hide it.
// ---------------------------------------------------------------------------

require(path.join(root, 'src', 'core', 'paged-list.js'));
require(path.join(root, 'src', 'ui', 'server-teacher.js'));

function listEnvelope(items, requestPath) {
  const query = new URL('http://test' + requestPath).searchParams;
  const page = Number(query.get('page') || 1);
  const pageSize = Number(query.get('pageSize') || 25);
  return { items, total: items.length, page, pageSize, totalPages: 1 };
}

async function renderAssignmentsTable(rows, options = {}) {
  const CM = shim.CM;
  const lists = {
    '/workspaces/ws-1/exams': [],
    '/workspaces/ws-1/classes': [],
    '/workspaces/ws-1/students': [],
    '/workspaces/ws-1/assignments': rows
  };
  const client = {
    get: async (requestPath) => {
      const pathOnly = String(requestPath).split('?')[0];
      if (!Object.prototype.hasOwnProperty.call(lists, pathOnly)) {
        throw new Error('unexpected request: ' + requestPath);
      }
      return listEnvelope(lists[pathOnly], requestPath);
    },
    del: async (requestPath) => {
      if (options.del) return options.del(requestPath);
      throw new Error('unexpected delete: ' + requestPath);
    }
  };
  const app = shim.renderHost();
  CM.serverCtx = {
    state: {
      view: 'assignments',
      client,
      workspaceId: 'ws-1',
      workspace: { name: 'فضای آزمایشی', role: 'teacher' },
      session: { user: { name: 'معلم' } }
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
    pageHead: (title, subtitle, actions) => CM.dom.pageHead(title, subtitle, actions),
    renderTeacher: () => {},
    logout: () => {}
  };
  await CM.serverTeacher.render('assignments');
  return app;
}

function assignmentRow(overrides) {
  return Object.assign(
    {
      id: 'a1',
      examTitle: 'آزمون نمونه',
      className: 'کلاس ششم',
      studentName: '',
      dueAt: null,
      attemptCount: 0,
      active: true
    },
    overrides
  );
}

function purgeButtons(node) {
  return shim
    .findAll(node, (child) => child.tagName === 'BUTTON')
    .filter((child) => child.textContent.includes('حذف دائمی'));
}

async function waitUntil(predicate, tries = 40) {
  for (let index = 0; index < tries; index += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

test('the permanent-delete button is hidden for canPurge false, null and undefined', async () => {
  for (const canPurge of [false, null, undefined]) {
    const app = await renderAssignmentsTable([assignmentRow({ id: 'row-' + String(canPurge), canPurge })]);
    assert.equal(purgeButtons(app).length, 0, `canPurge=${String(canPurge)} must not offer permanent deletion`);
  }
});

test('the permanent-delete button is offered only when canPurge is explicitly true', async () => {
  const app = await renderAssignmentsTable([assignmentRow({ id: 'row-true', canPurge: true })]);
  const buttons = purgeButtons(app);
  assert.equal(buttons.length, 1, 'canPurge=true offers the action');
  assert.match(buttons[0].className, /btn-danger/);
});

test('a successful purge refreshes the list and its counter', async () => {
  const rows = [assignmentRow({ id: 'a-purge', canPurge: true, examTitle: 'آزمون قابل حذف یکتا' })];
  const deletes = [];
  const app = await renderAssignmentsTable(rows, {
    del: async (requestPath) => {
      deletes.push(requestPath);
      rows.splice(0, rows.length);
      return { ok: true, deleted: true };
    }
  });
  assert.match(app.textContent, /آزمون قابل حذف یکتا/);
  assert.match(app.textContent, /۱ تخصیص/);
  purgeButtons(app)[0].click();
  const overlay = currentOverlay();
  assert.ok(overlay, 'the confirmation opens');
  buttonByText(overlay, CONFIRM_LABEL).click();
  const refreshed = await waitUntil(
    () => !app.textContent.includes('آزمون قابل حذف یکتا') && /۰ تخصیص/.test(app.textContent)
  );
  assert.equal(refreshed, true, 'the list and its counter refresh after a successful purge');
  assert.deepEqual(deletes, ['/assignments/a-purge/permanent']);
  assert.match(toastText(), /آزمون و تمام نتایج مرتبط با آن با موفقیت حذف شدند/);
});

test('a failed purge keeps the row and reports the server error', async () => {
  const rows = [assignmentRow({ id: 'a-fail', canPurge: true, examTitle: 'آزمون ناموفق یکتا' })];
  const failure = 'خطای سرور آزمایشی یکتا';
  const app = await renderAssignmentsTable(rows, {
    del: async () => {
      throw new Error(failure);
    }
  });
  purgeButtons(app)[0].click();
  const overlay = currentOverlay();
  buttonByText(overlay, CONFIRM_LABEL).click();
  const reported = await waitUntil(() => toastText().includes(failure));
  assert.equal(reported, true, 'the server error is reported to the teacher');
  assert.match(app.textContent, /آزمون ناموفق یکتا/, 'the row stays because nothing was deleted');
  assert.ok(overlay.parentNode, 'the dialog stays open after the failure');
  buttonByText(overlay, CANCEL_LABEL).click();
});

test('a failed request keeps the dialog open and usable for a retry', async () => {
  let attempts = 0;
  const failure = 'حذف آزمایشی ناموفق بود یکتا';
  const promise = P.confirm({
    purge: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error(failure);
      return { ok: true };
    }
  });
  const overlay = currentOverlay();
  const confirm = buttonByText(overlay, CONFIRM_LABEL);
  confirm.click();
  await shim.settle();
  await shim.settle();

  assert.equal(confirm.disabled, false, 'the destructive button is usable again after a failure');
  assert.ok(overlay.parentNode, 'the dialog stays open so the teacher can retry or cancel');
  assert.match(toastText(), new RegExp(failure), 'the failure is reported to the teacher');

  confirm.click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, true);
  assert.equal(attempts, 2, 'the retry is a real second attempt');
});
