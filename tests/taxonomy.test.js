'use strict';
/*
 * Standardized question taxonomy: one catalog for every form, dependent lists,
 * and duplicate-safe topics (spacing, Arabic/Persian letters, digits,
 * diacritics, ZWNJ and punctuation never create a second entry).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

const T = CM.taxonomy;

test('taxonomy — the standard catalog is internally consistent', () => {
  const catalog = T.catalog();
  const grades = new Set(catalog.grades.map((row) => row.name));
  const subjects = new Set(catalog.subjects.map((row) => row.name));
  assert.ok(grades.has('ششم'));
  assert.ok(grades.has('دوازدهم'));
  catalog.gradeSubjects.forEach((link) => {
    assert.ok(grades.has(link.grade), 'unknown grade in a link: ' + link.grade);
    assert.ok(subjects.has(link.subject), 'unknown subject in a link: ' + link.subject);
  });
  catalog.chapters.forEach((row) => {
    assert.ok(subjects.has(row.subject), 'unknown subject on a chapter: ' + row.subject);
    if (row.grade) assert.ok(grades.has(row.grade), 'unknown grade on a chapter: ' + row.grade);
  });
});

test('taxonomy — subjects and chapters depend on the parent choice', () => {
  const sixth = T.subjectsForGrade('ششم');
  assert.ok(sixth.includes('ریاضی'));
  assert.equal(sixth.includes('فیزیک'), false, 'a high-school subject is not offered for grade 6');

  const chapters = T.chaptersFor('ریاضی', 'ششم');
  assert.ok(chapters.includes('کسرها'));
  assert.equal(chapters.includes('مشتق'), false, 'grade 12 chapters never appear for grade 6');
  assert.deepEqual(T.chaptersFor('ریاضی', 'ششم'), chapters, 'the chapter order is stable');

  assert.deepEqual(T.subjectsForGrade(''), []);
  assert.deepEqual(T.chaptersFor('', 'ششم'), []);
});

test('taxonomy — equivalent topics collapse to one key', () => {
  const variants = ['کسرها', ' كسرها ', 'كسرها', 'کسرها.', 'کسرها\u200c', 'کِسرها'];
  const keys = variants.map((value) => T.normalizeTopic(value));
  assert.equal(new Set(keys).size, 1, 'spacing, Arabic letters, ZWNJ, diacritics and punctuation are ignored');
  assert.equal(T.normalizeTopic('کسرها  متعارفی'), T.normalizeTopic('کسرها متعارفی'));
  assert.equal(T.normalizeTopic('۱۲'), T.normalizeTopic('12'), 'Persian digits equal Latin digits');
});

test('taxonomy — genuinely different topics stay different', () => {
  assert.notEqual(T.normalizeTopic('کسرها'), T.normalizeTopic('کسرهای متعارفی'));
  assert.notEqual(T.normalizeTopic('جمع'), T.normalizeTopic('جمع و تفریق'));
  assert.notEqual(T.normalizeTopic('ریاضی'), T.normalizeTopic('ریاضیات'));
});

test('taxonomy — a variant resolves to the existing standard name', () => {
  assert.equal(T.resolveName(['ریاضی', 'علوم'], 'رياضي'), 'ریاضی');
  assert.equal(T.resolveName(['ریاضی'], 'فیزیک'), '');
  assert.equal(T.resolveName(['دشوار'], ' دشوار '), 'دشوار');
});

test('taxonomy — the offline catalog includes workspace and legacy entries', () => {
  const workspace = {
    subjects: [{ name: 'ریاضی' }, { name: 'مهارت زندگی' }],
    settings: { topics: [{ subject: 'ریاضی', name: 'تفریق اعداد مرکب' }] }
  };
  const catalog = T.workspaceCatalog(workspace, [{ subject: 'ریاضی', topic: 'مساحت دایره' }]);
  assert.ok(T.subjectsForGrade('ششم', catalog).includes('مهارت زندگی'), 'a workspace subject stays available');
  assert.ok(T.topicsFor('ریاضی', catalog).includes('تفریق اعداد مرکب'), 'a saved topic is reusable');
  assert.ok(T.topicsFor('ریاضی', catalog).includes('مساحت دایره'), 'a topic already on a question is reusable');
});

test('offline bank — saving canonicalizes the classification and remembers a topic', () => {
  setup();
  const saved = CM.Service.saveQuestion({
    text: 'حاصل ۱/۲ + ۱/۳ چند است؟',
    type: 'essay',
    grade: 'ششم',
    subject: 'رياضي',
    chapter: 'کسرها',
    topic: '  تفريق اعداد مرکب ',
    difficulty: 'دشوار'
  });
  assert.equal(saved.grade, 'ششم');
  assert.equal(saved.subject, 'ریاضی', 'the Arabic spelling is canonicalized to the standard subject');
  assert.equal(saved.topic, 'تفريق اعداد مرکب', 'the teacher’s exact wording is kept as the display name');

  const settings = CM.Service.getWorkspace().settings;
  assert.ok(Array.isArray(settings.topics));
  assert.equal(settings.topics.filter((row) => T.normalizeTopic(row.name) === T.normalizeTopic('تفریق اعداد مرکب')).length, 1);

  // A second question with a spelling variant reuses the same topic.
  CM.Service.saveQuestion({
    text: 'تفریق را انجام دهید.',
    type: 'essay',
    grade: 'ششم',
    subject: 'ریاضی',
    topic: 'تفریق اعداد مرکب'
  });
  const topics = CM.Service.getWorkspace().settings.topics.filter(
    (row) => T.normalizeTopic(row.name) === T.normalizeTopic('تفریق اعداد مرکب')
  );
  assert.equal(topics.length, 1, 'a variant never creates a second topic');

  const found = CM.Service.listQuestions({ subject: 'ریاضی', topic: 'تفریق اعداد مرکب', grade: 'ششم' });
  assert.equal(found.length, 2, 'the filter matches both questions');
});

test('offline bank — Persian-tolerant search covers text, explanation and tags', () => {
  setup();
  CM.Service.saveQuestion({
    text: 'محاسبه‌ی محيط دايره',
    type: 'essay',
    grade: 'ششم',
    subject: 'ریاضی',
    explanation: 'از عدد پی استفاده کنید',
    tags: ['هندسه']
  });
  assert.equal(CM.Service.listQuestions({ search: 'محيط دايره' }).length, 1);
  assert.equal(CM.Service.listQuestions({ search: 'عدد پي' }).length, 1);
  assert.equal(CM.Service.listQuestions({ search: 'هندسه' }).length, 1);
  assert.equal(CM.Service.listQuestions({ search: 'ناموجود' }).length, 0);
});

test('offline bank — a legacy difficulty value is preserved', () => {
  setup();
  const saved = CM.Service.saveQuestion({
    text: 'سؤال با سطح قدیمی',
    type: 'essay',
    difficulty: 'خیلی سخت'
  });
  assert.equal(saved.difficulty, 'خیلی سخت');
  assert.equal(CM.schema.normalizeQuestionDraft({ text: 'x', difficulty: '' }).difficulty, 'آسان');
});
