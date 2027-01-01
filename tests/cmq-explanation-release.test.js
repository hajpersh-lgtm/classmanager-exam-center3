'use strict';
/*
 * An extractor's own note never reaches the student.
 *
 * The auto-grade prompt asks the model to describe how it converted a question
 * «in explanation», so a package's explanation field can hold review material
 * («پاسخ سؤال ۱۴ به جملهٔ ناقص تبدیل شده و عبارت پاسخ عیناً از متن جدول گرفته
 * شده است») instead of feedback about the subject. That text used to travel into
 * the bank question, into the frozen exam snapshot and finally into the released
 * result the student reads. The draft separates the two once, where the package
 * is read: the note moves to `qcNote` (review only) and `explanationSource` says
 * which one the explanation is. A genuine explanation is still an explanation.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const LEAKED_NOTE = 'پاسخ سؤال ۱۴ به جملهٔ ناقص تبدیل شده و عبارت پاسخ عیناً از متن جدول گرفته شده است.';
const REAL_EXPLANATION = 'نیروی وارد بر جسم برابر است با جرم ضرب در شتاب؛ پس با دو برابر شدن جرم، نیرو هم دو برابر می‌شود.';
const SOURCE_ATTRIBUTION_NOTE = 'پاسخ‌نامهٔ صفحهٔ ۳ می‌گوید هر عدد دو برابر شده و با ۱ جمع می‌شود؛ بنابراین ۳۹ × ۲ + ۱ = ۷۹.';

function manifest() {
  return {
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: 1,
    assetCount: 0,
    questionTypes: ['single_choice'],
    extraction: { provider: 'test-provider', model: 'test-model' }
  };
}

function question(explanation) {
  return {
    id: 'q-001',
    number: '1',
    type: 'single_choice',
    text: 'حاصل ۲+۲ چند است؟',
    options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }, { id: 'c', text: '۵' }],
    answer: { value: 'b', provenance: 'explicit' },
    score: 1,
    subject: 'ریاضی',
    topic: 'جمع',
    difficulty: 'easy',
    page: 2,
    confidence: { overall: 0.95, text: 0.97, options: 0.95, answer: 0.96, score: 0.9 },
    explanation: explanation,
    warnings: []
  };
}

function packageWith(explanation) {
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest())),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: [question(explanation)] }))
  ]);
}

async function draftFrom(explanation) {
  setup();
  const result = await CM.CMQ.validatePackage(packageWith(explanation));
  assert.equal(result.ok, true, 'fixture package must be valid');
  return { result: result, draft: result.questions[0] };
}

test('an extraction note is moved out of the explanation into the review note', async () => {
  const { draft } = await draftFrom(LEAKED_NOTE);
  assert.equal(draft.explanation, '', 'the student-facing explanation is empty');
  assert.equal(draft.qcNote, LEAKED_NOTE, 'the note is kept for the reviewer');
  assert.equal(draft.explanationSource, 'extraction_note', 'the draft says what the note is');
});

test('an answer-key/page attribution is held as an internal note, not released to students', async () => {
  const { draft } = await draftFrom(SOURCE_ATTRIBUTION_NOTE);
  assert.equal(draft.explanation, '');
  assert.equal(draft.qcNote, SOURCE_ATTRIBUTION_NOTE);
  assert.equal(draft.explanationSource, 'extraction_note');
  assert.equal(CM.CMQ.releaseableExplanation({ explanation: SOURCE_ATTRIBUTION_NOTE }), '');
});

test('a genuine explanation stays the question explanation', async () => {
  const { draft } = await draftFrom(REAL_EXPLANATION);
  assert.equal(draft.explanation, REAL_EXPLANATION);
  assert.equal(draft.qcNote, '');
  assert.equal(draft.explanationSource, 'source');
});

test('the payload built for the server carries no review note', async () => {
  const { result, draft } = await draftFrom(LEAKED_NOTE);
  const payload = CM.CMQ.toServerPayload(draft, result);
  assert.equal(payload.explanation, '', 'no note travels as an explanation');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'qcNote'), false, 'the review note is not published');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'explanationSource'), false);
});

test('the release predicate withholds a note and keeps a real explanation', () => {
  const release = CM.CMQ.releaseableExplanation;
  assert.equal(release({ explanation: LEAKED_NOTE }), '', 'a legacy row without the flag is still filtered');
  assert.equal(release({ explanation: LEAKED_NOTE, explanationSource: 'extraction_note' }), '');
  assert.equal(release({ explanation: REAL_EXPLANATION, explanationSource: 'source' }), REAL_EXPLANATION);
  assert.equal(release({ explanation: REAL_EXPLANATION, explanationSource: 'author' }), REAL_EXPLANATION);
  assert.equal(release({}), '');
  assert.equal(release(null), '');
});

test('the note marker is about the question, not about the subject', () => {
  const isNote = CM.CMQ.isInternalExtractionNote;
  assert.equal(isNote(LEAKED_NOTE), true);
  assert.equal(isNote(SOURCE_ATTRIBUTION_NOTE), true);
  assert.equal(isNote('روش تبدیل: پرسش به جملهٔ جای خالی تبدیل شد.'), true);
  assert.equal(isNote('صورت سؤال برای جای خالی بازنویسی شد.'), true);
  // Subject-matter explanations that merely describe a transformation are not
  // extraction notes.
  assert.equal(isNote('انرژی پتانسیل به انرژی جنبشی تبدیل شده است.'), false);
  assert.equal(isNote(REAL_EXPLANATION), false);
  assert.equal(isNote(''), false);
  assert.equal(isNote(null), false);
});

test('an answer sheet that points at the document is not released to the student', () => {
  const release = CM.CMQ.releaseableExplanation;
  const isNote = CM.CMQ.isInternalExtractionNote;
  const sources = [
    'پاسخ‌نامهٔ صفحهٔ ۳ می‌گوید هر عدد دو برابر شده و با ۱ جمع می‌شود؛ بنابراین ۳۹ × ۲ + ۱ = ۷۹.',
    'در فایل PDF آمده است که نیرو برابر جرم ضرب در شتاب است.',
    'طبق سند بارگذاری‌شده، پاسخ ۷۹ است.',
    'در تصویر مشاهده می‌کنیم که دو خط موازی‌اند.'
  ];
  sources.forEach((text) => {
    assert.equal(isNote(text), true, 'a source reference is review material: ' + text);
    assert.equal(release({ explanation: text }), '', 'it never becomes student feedback');
  });
  // A lesson about files or a transformation is subject matter, not a note.
  ['اطلاعات در فایل ذخیره می‌شود و بعد بازیابی می‌گردد.', 'انرژی پتانسیل به انرژی جنبشی تبدیل شده است.'].forEach((text) => {
    assert.equal(isNote(text), false, 'the subject itself is still explained: ' + text);
  });
});

test('a teacher-written explanation is marked as their own', async () => {
  const { draft } = await draftFrom(LEAKED_NOTE);
  const patched = CM.CMQ.applyDraftPatch(draft, { explanation: REAL_EXPLANATION });
  assert.equal(patched.explanation, REAL_EXPLANATION);
  assert.equal(patched.explanationSource, 'author');
  assert.equal(patched.qcNote, LEAKED_NOTE, 'the review note is history and is not lost');

  const cleared = CM.CMQ.applyDraftPatch(patched, { explanation: '' });
  assert.equal(cleared.explanation, '');
  assert.equal(cleared.explanationSource, '');
});
