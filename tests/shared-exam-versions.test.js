'use strict';
/*
 * Exam versioning and approved replacement — browser side.
 *
 * The server owns versions, notices and copying; these tests cover what the
 * browser is responsible for: the Persian wording of versions and decisions,
 * how a comparison is rendered, the notice sentence a teacher reads, the page
 * wiring (which endpoints, which actions), and the responsive RTL layout.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const B = () => CM.sharedExams;

test('a version number is labelled in Persian digits', () => {
  assert.equal(B().versionLabel(1), 'نسخه ۱');
  assert.equal(B().versionLabel(2), 'نسخه ۲');
  assert.equal(B().versionLabel('3'), 'نسخه ۳');
  assert.equal(B().versionLabel(0), 'نسخه ۱', 'a version is never below one');
});

test('a notice carries the exam, the designer and both version numbers', () => {
  const notice = B().updateNotice({ examTitle: 'آزمون ریاضی', designerName: 'سارا کریمی', fromVersion: 1, toVersion: 2 });
  assert.match(notice, /آزمون ریاضی/);
  assert.match(notice, /سارا کریمی/);
  assert.match(notice, /نسخه ۲/);
  assert.match(notice, /نسخه فعلی شما: ۱/);
  // A missing designer never becomes an empty gap in the sentence.
  assert.match(B().updateNotice({ examTitle: 'آزمون' }), /معلم همکار/);
});

test('the decision of a notice has its own Persian wording and tone', () => {
  assert.equal(B().updateStatusLabel('pending'), 'در انتظار بررسی');
  assert.equal(B().updateStatusLabel('accepted'), 'پذیرفته‌شده');
  assert.equal(B().updateStatusLabel('declined'), 'رد شده');
  assert.equal(B().updateStatusTone('accepted'), 'green');
  assert.equal(B().updateStatusTone('pending'), 'orange');
});

test('every compared field has a Persian label', () => {
  const fields = ['title', 'durationMinutes', 'totalScore', 'text', 'options', 'correct', 'points', 'explanation'];
  fields.forEach((field) => {
    const label = B().diffFieldLabel(field);
    assert.notEqual(label, field, `${field} needs a Persian label`);
    assert.equal(/[A-Za-z]/.test(label), false, `${field} label must be Persian`);
  });
  assert.equal(B().diffFieldLabel('title'), 'عنوان آزمون');
  assert.equal(B().diffFieldLabel('correct'), 'پاسخ صحیح');
});

test('a comparison value is read, never dumped as raw JSON', () => {
  assert.equal(B().diffValueText(null), '—');
  assert.equal(B().diffValueText(''), '—');
  assert.equal(B().diffValueText([]), '—');
  assert.equal(B().diffValueText(['۳', '۴']), '۳ / ۴');
  assert.equal(B().diffValueText(true), 'درست');
  assert.equal(B().diffValueText(false), 'نادرست');
  assert.equal(B().diffValueText(4), '۴');
  assert.equal(B().diffValueText('آزمون'), 'آزمون');
});

test('the comparison summary counts each kind of change', () => {
  const summary = B().diffSummary({ counts: { added: 2, removed: 1, modified: 3, reordered: 1, meta: 2 } });
  assert.match(summary, /۲ سؤال افزوده/);
  assert.match(summary, /۱ سؤال حذف‌شده/);
  assert.match(summary, /۳ سؤال تغییر‌یافته/);
  assert.match(summary, /۱ سؤال جابه‌جا‌شده/);
  assert.match(summary, /۲ مورد در مشخصات آزمون/);
  assert.equal(B().diffSummary({ counts: { added: 0, removed: 0, modified: 0, reordered: 0, meta: 0 } }), 'تفاوتی در محتوای دو نسخه پیدا نشد.');
  assert.match(B().diffSummary({}), /تفاوتی/);
});

test('the page is wired to the versioning endpoints only', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  assert.match(ui, /'\/shared-exams' \+ bank\(\)\.buildQuery/);
  assert.match(ui, /client\(\)\.get\('\/shared-exams\/' \+ row\.id \+ '\/versions'\)/);
  assert.match(ui, /'\/shared-exams\/' \+ sharedExamId \+ '\/versions\/' \+ version/);
  assert.match(ui, /\/versions\/compare\?from=/);
  assert.match(ui, /wsPath\('\/shared-updates'\)/);
  assert.match(ui, /wsPath\('\/shared-updates\/' \+ row\.id\)/);
  assert.match(ui, /wsPath\('\/shared-updates\/' \+ row\.id \+ '\/accept'\)/);
  assert.match(ui, /wsPath\('\/shared-updates\/' \+ row\.id \+ '\/decline'\)/);
  // The browser never builds a copy, a version or a decision by itself.
  assert.equal(ui.includes('localStorage'), false);
  assert.equal(ui.includes('/questions/from-shared'), false);
});

test('the four decisions a teacher can take are present in Persian', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  for (const label of ['مشاهده نسخه جدید', 'مقایسه نسخه‌ها', 'پذیرش نسخه جدید', 'فعلاً نمی‌پذیرم', 'به‌روزرسانی‌ها', 'تاریخچه نسخه‌ها', 'انتشار نسخه جدید']) {
    assert.ok(ui.includes(label), `missing label: ${label}`);
  }
  // Accepting never assigns or publishes: it navigates to the exams list where
  // the new draft waits for the teacher's own workflow.
  const accept = ui.slice(ui.indexOf('async function acceptUpdate'), ui.indexOf('async function declineUpdate'));
  assert.match(accept, /shared-updates\/' \+ row\.id \+ '\/accept'/);
  assert.match(accept, /renderTeacher\('exams'\)/);
  assert.equal(accept.includes('/assignments'), false, 'accepting must never assign students');
  assert.equal(accept.includes('/publish'), false, 'accepting must never publish the new copy');
});

test('the version history shows date, reach and acceptance', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  for (const label of ['تاریخ انتشار', 'دریافت‌کنندگان', 'پذیرفته', 'در انتظار', 'منتشرشده']) {
    assert.ok(ui.includes(label), `missing history column: ${label}`);
  }
});

test('the notice page has loading, empty and error states', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  assert.match(ui, /در حال بارگذاری به‌روزرسانی‌ها…/);
  assert.match(ui, /به‌روزرسانی جدیدی در انتظار بررسی نیست/);
  const loadUpdates = ui.slice(ui.indexOf('async function loadUpdates'), ui.indexOf('async function show('));
  assert.match(loadUpdates, /ctx\(\)\.errorBox\(error\.message\)/);
});

test('the comparison is marked with added, removed, modified and reordered styles', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  assert.match(ui, /is-' \+ kind/);
  for (const kind of ['added', 'removed', 'modified', 'reordered']) {
    assert.ok(ui.includes(kind + ':'), `missing change kind: ${kind}`);
  }
  const css = read('src/styles/app.css');
  assert.match(css, /\.diff-row\.is-added \{[^}]*var\(--green-soft\)/);
  assert.match(css, /\.diff-row\.is-removed \{[^}]*var\(--red-soft\)/);
  assert.match(css, /\.diff-row\.is-modified \{[^}]*var\(--orange-soft\)/);
});

test('the update list stays one column on phones and wraps on desktop', () => {
  const css = read('src/styles/app.css');
  const list = css.match(/\.update-list \{[^}]*\}/);
  assert.ok(list, '.update-list rule exists');
  assert.match(list[0], /repeat\(auto-fill, minmax\(300px, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.update-list \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});

test('the page never reads a private field', () => {
  const ui = read('src/ui/shared-exam-bank.js');
  for (const secret of ['nationalCode', 'phone', 'email', 'designerUserId', 'workspaceId =']) {
    assert.equal(ui.includes(secret), false, `the page must never read ${secret}`);
  }
});
