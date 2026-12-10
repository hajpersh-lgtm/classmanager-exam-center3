'use strict';
/*
 * Shared exam bank («بانک آزمون همکاران») — browser side.
 *
 * The server owns publication, ownership and copying; these tests cover what
 * the browser is responsible for: the filters it sends, the publication form
 * rules, the designer label (never private data), the page wiring, and the
 * card layout staying readable on phones and desktops.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const B = () => CM.sharedExams;

test('bank filters build a clean query string', () => {
  assert.equal(B().buildQuery({}), '');
  assert.equal(B().buildQuery({ q: '   ', grade: '' }), '', 'empty filters are never sent');
  const query = B().buildQuery({ q: 'کسر ها', grade: 'ششم', difficulty: 'دشوار', page: 2, pageSize: 12, workspaceId: 'ws-1' });
  assert.match(query, /^\?/);
  assert.match(query, /q=%DA%A9%D8%B3%D8%B1%20%D9%87%D8%A7/, 'the search text is encoded');
  assert.match(query, /grade=/);
  assert.match(query, /page=2/);
  assert.match(query, /workspaceId=ws-1/);
  assert.equal(query.includes('subject='), false, 'a cleared select is dropped');
});

test('the publication form mirrors the server rules', () => {
  assert.deepEqual(B().validatePublishDraft({ title: 'آزمون', subject: 'ریاضی', difficulty: 'متوسط' }), []);
  assert.match(B().validatePublishDraft({ title: '', subject: 'ریاضی' })[0], /عنوان/);
  assert.match(B().validatePublishDraft({ title: 'آزمون', subject: ' ' })[0], /درس/);
  assert.match(B().validatePublishDraft({ title: 'آزمون', subject: 'ریاضی', difficulty: 'خیلی سخت' })[0], /دشواری/);
  assert.equal(B().validatePublishDraft({ title: 'آزمون', subject: 'ریاضی', description: 'x'.repeat(4001) }).length, 1);
});

test('the designer label shows the name and nothing else', () => {
  assert.equal(B().designerName({ designer: { name: 'سارا کریمی' } }), 'سارا کریمی');
  assert.equal(B().designerName({}), 'معلم همکار');
  // A wider object never leaks a private field into the label.
  const leaky = { designer: { name: 'رضا احمدی', phone: '09120000000', nationalCode: '0012345678', email: 'a@b.c' } };
  const label = B().designerName(leaky);
  assert.equal(label, 'رضا احمدی');
  for (const secret of ['0912', '0012345678', '@']) assert.equal(label.includes(secret), false);
});

test('the academic chips and the type/status labels are the expected Persian wording', () => {
  const chips = B().metaChips({ grade: 'ششم', field: 'ریاضی و فیزیک', subject: 'ریاضی', chapter: 'کسر', topic: 'جمع' });
  assert.deepEqual(chips, ['پایه ششم', 'ریاضی و فیزیک', 'ریاضی', 'کسر', 'جمع']);
  assert.deepEqual(B().metaChips({}), []);
  assert.equal(B().typeLabel('practice'), 'تمرینی');
  assert.equal(B().typeLabel('graded'), 'نمره‌دار');
  assert.equal(B().statusLabel('withdrawn'), 'لغو انتشار');
  assert.equal(B().statusTone('withdrawn'), 'orange');
});

test('the page is registered in the teacher shell and loads before it', () => {
  const html = read('index.html');
  const core = html.indexOf('src/core/shared-exams.js');
  const ui = html.indexOf('src/ui/shared-exam-bank.js');
  const shell = html.indexOf('src/ui/server-teacher.js');
  assert.ok(core > 0 && ui > 0, 'both files are loaded');
  assert.ok(core < ui, 'the helpers load before the view');
  assert.ok(ui < shell, 'the view loads before the shell that renders it');

  const teacher = read('src/ui/server-teacher.js');
  assert.match(teacher, /\['exam-bank', 'بانک آزمون همکاران'/);
  assert.match(teacher, /view === 'exam-bank'\) return CM\.sharedExamBank\.render/);
  assert.match(teacher, /CM\.sharedExamBank\.openPublish\(row/);
});

test('the page-head publish button opens the form instead of the exam list', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  const button = ui.split('\n').find((line) => line.includes("D.button('انتشار آزمون من'"));
  assert.ok(button, 'the page-head button exists');
  assert.equal(button.includes("renderTeacher('exams')"), false, 'it must not navigate to the exam list');
  assert.match(button, /openPublishPicker\(/);
  // The picker reads this workspace's exams and hands the chosen one to the form.
  assert.match(ui, /client\(\)\.get\(wsPath\('\/exams'\)\)/);
  assert.match(ui, /openPublish\(row, onDone\)/);
});

test('the bank page talks only to the bank endpoints', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  assert.match(ui, /client\(\)\.get\(\s*'\/shared-exams'/);
  assert.match(ui, /wsPath\('\/shared-exams'\)/);
  assert.match(ui, /'\/shared-exams\/' \+ row\.id \+ '\/import'/);
  assert.match(ui, /'\/shared-exams\/' \+ row\.id \+ '\/withdraw'/);
  assert.match(ui, /client\(\)\.del\('\/shared-exams\/' \+ row\.id\)/);
  // The preview is read from the server; the browser never builds a copy itself.
  assert.equal(ui.includes('/questions/from-shared'), false);
  assert.equal(ui.includes('localStorage'), false);
});

test('the bank page keeps the Persian, RTL-first wording and no private fields', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  for (const label of ['بانک آزمون همکاران', 'انتشار در بانک', 'دریافت آزمون', 'پیش‌نمایش', 'طراح:', 'لغو انتشار']) {
    assert.ok(ui.includes(label), `missing label: ${label}`);
  }
  for (const secret of ['nationalCode', 'phone', 'email']) {
    assert.equal(ui.includes(secret), false, `the page must never read ${secret}`);
  }
});

test('the card grid stays one column on phones and flexible on desktop', () => {
  const css = read('src/styles/app.css');
  const grid = css.match(/\.exam-bank-grid \{[^}]*\}/);
  assert.ok(grid, '.exam-bank-grid rule exists');
  assert.match(grid[0], /repeat\(auto-fill, minmax\(270px, 1fr\)\)/);
  const mobile = css.match(/@media \(max-width: 640px\) \{[\s\S]*?\.exam-bank-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.ok(mobile, 'the phone breakpoint stacks the cards');
  const filters = css.match(/\.bank-filter-grid \{[^}]*\}/);
  assert.ok(filters, '.bank-filter-grid rule exists');
  assert.match(filters[0], /auto-fit, minmax\(150px, 1fr\)/);
});
