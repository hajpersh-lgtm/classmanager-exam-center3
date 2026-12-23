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
const { byClass, buttons, findAll } = require('./support/content-admin-shim');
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

test('review card — nothing on it comes from a document, a page or an extraction score', () => {
  const card = renderCard(
    completeDraft({
      scoreState: 'pdf',
      confidence: { overall: 0.42, text: 0.9, options: 0.8, answer: 0.7, score: 0.95, image: 0.3 },
      sourceFile: 'physics-final.pdf',
      page: 4,
      content: {
        verdict: 'rejected',
        reasons: [{ code: 'CONTENT_SOURCE_MISMATCH', message: 'این متن در سند پیدا نشد.' }],
        evidence: { documentId: 'doc-1', fileHash: 'a'.repeat(64), sourcePages: 4 }
      }
    })
  );
  const text = card.textContent;
  // «تطبیق» alone is the matching question type's own wording («جفت‌های تطبیق»);
  // what must never appear is a document, its page, its text or a verdict.
  ['PDF', 'pdf', 'اطمینان', 'سند', 'تطبیق با سند', 'منبع'].forEach((word) => {
    assert.equal(text.indexOf(word), -1, 'the card never shows «' + word + '»');
  });
  assert.equal(byClass(card, 'cmq-confidence').length, 0, 'no extraction-confidence block is rendered');
});

test('review card — a score the package stated is editable and named as the package’s', () => {
  const card = renderCard(completeDraft({ scoreState: 'pdf', points: 2 }));
  const points = findAll(card, (node) => node.tagName === 'INPUT' && String(node.value) === '2')[0];
  assert.ok(points, 'the marks field is rendered with the package value');
  assert.ok(!points.disabled, 'the teacher may change a score the package stated');
  assert.ok(card.textContent.indexOf('بارم اعلام‌شده در بسته') >= 0, 'the hint names the package, not a PDF');
});

test('review card — a rewritten key gets its own confirmation action, apart from approval', () => {
  const calls = [];
  const edited = completeDraft({ provenance: 'teacher_confirmed', edited: true, answerConfirmed: false });
  const card = renderCard(edited, {
    autoGradeOnly: true,
    answerConfirmed: false,
    onApprove: (value) => calls.push(['approve', value]),
    onConfirmAnswer: () => calls.push(['confirm'])
  });
  const confirm = buttons(card).find((button) => button.textContent.indexOf('تأیید درستی پاسخ') >= 0);
  assert.ok(confirm, 'the automatic mode offers an explicit answer confirmation');
  confirm.click();
  assert.deepEqual(calls, [['confirm']], 'confirming the key is not approving the question');
  assert.ok(
    card.textContent.indexOf('تأیید محتوای سؤال، درستی پاسخ را تأیید نمی‌کند') >= 0,
    'the card says the two decisions are different'
  );

  // Outside the automatic mode a rewritten key needs no separate confirmation,
  // and once it is confirmed the card says so instead of offering the action.
  const manual = renderCard(edited, { autoGradeOnly: false });
  assert.equal(
    buttons(manual).some((button) => button.textContent.indexOf('تأیید درستی پاسخ') >= 0),
    false,
    'the ordinary mode has no answer-confirmation step'
  );
  const done = renderCard(
    Object.assign({}, edited, { answerConfirmed: true }),
    { autoGradeOnly: true, answerConfirmed: true }
  );
  assert.equal(
    buttons(done).some((button) => button.textContent.indexOf('تأیید درستی پاسخ') >= 0),
    false,
    'a confirmed key is not offered for confirmation again'
  );
  assert.ok(done.textContent.indexOf('پاسخ تأییدشده') >= 0, 'the confirmed key is shown as confirmed');
});

test('review card — correcting only the question text never claims the answer key was rewritten', () => {
  const calls = [];
  const draft = completeDraft();
  const card = renderCard(draft, { onSave: (patch) => calls.push(patch) });
  const textArea = findAll(card, (node) => node.tagName === 'TEXTAREA')[0];
  assert.ok(textArea, 'the text field is rendered');
  textArea.value = draft.text + ' (ویرایش متن)';
  const save = buttons(card).find((button) => button.textContent.indexOf('ذخیره و بستن') >= 0);
  assert.ok(save, 'the card offers a save button');
  save.click();
  assert.equal(calls.length, 1, 'the save is reported once');
  const patch = calls[0];
  assert.equal(patch.text, draft.text + ' (ویرایش متن)', 'the corrected text travels');
  // An answer field in the patch is what marks the key as teacher-rewritten, so
  // a save that touched only the wording must not carry one.
  ['correct', 'correctIndexes', 'statements', 'pairs', 'numericAnswer', 'tolerance', 'acceptedAnswers', 'caseSensitive'].forEach((key) => {
    assert.equal(Object.prototype.hasOwnProperty.call(patch, key), false, 'the untouched answer field «' + key + '» is not sent');
  });
});

test('review card — a changed answer key still travels in the patch', () => {
  const calls = [];
  const draft = completeDraft();
  const card = renderCard(draft, { onSave: (patch) => calls.push(patch) });
  const answer = findAll(card, (node) => node.tagName === 'SELECT' && String(node.value) === '0')[0];
  assert.ok(answer, 'the answer control is rendered with the draft value');
  answer.value = '1';
  const save = buttons(card).find((button) => button.textContent.indexOf('ذخیره و بستن') >= 0);
  save.click();
  assert.equal(calls.length, 1, 'the save is reported once');
  assert.equal(calls[0].correct, 1, 'the changed key travels in the patch');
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

test('review card — an unsaved edit is shown on the card itself', () => {
  const draft = completeDraft();
  const clean = renderCard(draft);
  assert.equal(
    findAll(clean, (node) => node.textContent === 'ذخیره‌نشده').length,
    0,
    'a saved card carries no unsaved badge'
  );
  const unsaved = renderCard(draft, { unsaved: true });
  assert.equal(
    findAll(unsaved, (node) => node.textContent === 'ذخیره‌نشده').length,
    1,
    'an unsaved card says so'
  );
  assert.equal(
    findAll(unsaved, (node) => node.textContent === 'تأییدشده').length,
    0,
    'an unsaved draft is never shown as approved'
  );
});
