'use strict';
/*
 * The CMQ review card has to render on every host — the teacher panel and the
 * standalone review screen — so its editor builds its warnings with the field
 * list instead of injecting them into an element that already exists.
 *
 * These tests pin that render: a complete question opens with no warning, an
 * incomplete one opens with the completeness warning as the first field, an
 * unsupported type says why it can not be approved, and opening the card never
 * approves anything by itself.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { byClass, buttons } = require('./support/content-admin-shim');
const { CM } = require('./support/harness');

const root = path.join(__dirname, '..');
require(path.join(root, 'src/core/math.js'));
require(path.join(root, 'src/ui/cmq-review-card.js'));

const C = CM.cmqReviewCard;

/** A complete single-choice question: every mandatory field is present. */
function completeDraft(overrides) {
  return Object.assign(
    {
      cmqId: 'q-1',
      type: 'mcq',
      text: 'پایتخت ایران کدام شهر است؟',
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل اول',
      topic: 'عدد',
      difficulty: 'آسان',
      options: ['تهران', 'شیراز', 'تبریز'],
      correct: 0,
      points: 1,
      status: 'review',
      provenance: 'explicit',
      content: { verdict: 'review', reasons: [], evidence: null },
      warnings: [],
      extractorWarnings: [],
      formulas: []
    },
    overrides || {}
  );
}

function renderCard(draft, options) {
  return C.render(Object.assign({ draft: draft, index: 0, total: 1, gradeOptions: [] }, options || {}));
}

const fieldsOf = (card) => byClass(card, 'cmq-fields')[0];
const warnNotices = (card) => byClass(card, 'notice-warn');
const approveButton = (card) => buttons(card).find((button) => button.textContent.indexOf('تأیید') >= 0);

test('review card — a complete question renders with no editor warning', () => {
  const card = renderCard(completeDraft());
  assert.equal(card.tagName, 'ARTICLE');
  const fields = fieldsOf(card);
  assert.ok(fields, 'the editor renders its field list');
  assert.equal(warnNotices(card).length, 0);
  assert.equal(fields.children[0].classList.contains('notice'), false, 'the first field is a field, not a warning');
  const approve = approveButton(card);
  assert.ok(approve, 'the card offers an approve button');
  assert.equal(approve.getAttribute('disabled'), null, 'a complete question can be approved');
});

test('review card — an incomplete question renders the completeness warning first', () => {
  const card = renderCard(completeDraft({ points: null, grade: '' }));
  const fields = fieldsOf(card);
  const first = fields.children[0];
  assert.ok(first, 'the editor still renders');
  assert.equal(first.classList.contains('notice'), true, 'the warning leads the field list');
  assert.equal(first.classList.contains('notice-warn'), true);
  assert.ok(first.textContent.indexOf('قابل تأیید نیست') >= 0, 'the warning says the question can not be approved yet');
  assert.equal(approveButton(card).getAttribute('disabled'), '', 'an incomplete question can not be approved');
});

test('review card — an unsupported type explains itself and stays unapprovable', () => {
  const card = renderCard(completeDraft({ type: 'unsupported', originalType: 'descriptive' }));
  const notices = warnNotices(card).map((notice) => notice.textContent);
  assert.ok(notices.some((text) => text.indexOf('تصحیح خودکار نمی‌شود') >= 0), 'the type warning is rendered');
  assert.equal(approveButton(card).getAttribute('disabled'), '', 'an unsupported type can not be approved');
});

test('review card — rendering never approves or saves anything by itself', () => {
  const calls = [];
  renderCard(completeDraft(), {
    onApprove: (value) => calls.push(['approve', value]),
    onSave: (patch) => calls.push(['save', patch])
  });
  assert.deepEqual(calls, []);
});

test('review card — the missing-fields notice lists exactly what the server requires', () => {
  const draft = completeDraft({ subject: '', chapter: '', topic: '' });
  const notice = C.missingFieldsNotice(draft);
  assert.ok(notice, 'an incomplete draft gets a notice');
  const text = notice.textContent;
  assert.ok(text.indexOf('درس') >= 0, 'the missing subject is named');
  assert.ok(text.indexOf('فصل') >= 0, 'the missing chapter is named');
  assert.equal(C.missingFieldsNotice(completeDraft()), null, 'a complete draft gets no notice');
});
