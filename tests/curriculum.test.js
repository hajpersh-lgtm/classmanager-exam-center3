'use strict';
/*
 * Official curriculum taxonomy: branches, fields and the per-field subject
 * lists of پایه دهم تا دوازدهم, the official subjects of the other grades, and
 * the shared classification keys used by the bank filters.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

const T = CM.taxonomy;

test('curriculum — every branch and its official fields are present', () => {
  const catalog = T.catalog();
  const branches = catalog.branches.map((row) => row.name);
  assert.deepEqual(branches, ['نظری', 'فنی و حرفه‌ای', 'کاردانش']);

  const fieldsOf = (branch) => catalog.fields.filter((row) => row.branch === branch).map((row) => row.name);
  const theoretical = fieldsOf('نظری');
  ['ریاضی و فیزیک', 'علوم تجربی', 'علوم انسانی', 'علوم و معارف اسلامی'].forEach((name) => {
    assert.ok(theoretical.includes(name), 'missing نظری field: ' + name);
  });
  const technical = fieldsOf('فنی و حرفه‌ای');
  ['الکتروتکنیک', 'شبکه و نرم‌افزار رایانه', 'حسابداری', 'گرافیک', 'صنایع غذایی'].forEach((name) => {
    assert.ok(technical.includes(name), 'missing فنی و حرفه‌ای field: ' + name);
  });
  const kardanesh = fieldsOf('کاردانش');
  assert.ok(kardanesh.length >= 100, 'the کاردانش field list is covered');
  ['برق ساختمان', 'طراحی و توسعه صفحات وب', 'عکاسی'].forEach((name) => {
    assert.ok(kardanesh.includes(name), 'missing کاردانش field: ' + name);
  });
});

test('curriculum — field subjects reference real grades, fields and subjects', () => {
  const catalog = T.catalog();
  const grades = new Set(catalog.grades.map((row) => row.name));
  const subjects = new Set(catalog.subjects.map((row) => row.name));
  const fields = new Set(catalog.fields.map((row) => row.name));
  assert.ok(catalog.fieldSubjects.length > 0);
  catalog.fieldSubjects.forEach((row) => {
    assert.ok(fields.has(row.field), 'unknown field: ' + row.field);
    assert.ok(grades.has(row.grade), 'unknown grade: ' + row.grade);
    assert.ok(subjects.has(row.subject), 'unknown subject: ' + row.subject);
    assert.ok(T.SECONDARY_GRADES.includes(row.grade), 'fields only exist in دوره دوم متوسطه');
  });
});

test('curriculum — دهم تا دوازدهم need a field before the subject list', () => {
  assert.deepEqual(T.branchesForGrade('نهم'), [], 'پایه نهم has no شاخه');
  assert.deepEqual(T.branchesForGrade(''), []);
  const branches = T.branchesForGrade('دهم');
  assert.ok(branches.includes('نظری'));

  const fields = T.fieldsForGrade('دهم', 'نظری');
  assert.ok(fields.includes('علوم تجربی'));
  assert.equal(fields.includes('الکتروتکنیک'), false, 'a فنی field is not offered under نظری');

  const physics = T.subjectsForField('دهم', 'ریاضی و فیزیک');
  assert.ok(physics.includes('فیزیک'));
  assert.equal(physics.includes('زیست‌شناسی'), false, 'another field’s subject never appears');

  const biology = T.subjectsForField('دهم', 'علوم تجربی');
  assert.ok(biology.includes('زیست‌شناسی'));

  const technical = T.subjectsForField('دوازدهم', 'الکتروتکنیک');
  assert.ok(technical.includes('کارآموزی – الکتروتکنیک'));
  assert.ok(technical.includes('سلامت و بهداشت'), 'the common subjects stay available');
});

test('curriculum — the official subjects of the other grades are covered', () => {
  const seventh = T.subjectsForGrade('هفتم');
  ['قرآن', 'پیام‌های آسمان', 'فرهنگ و هنر', 'کار و فناوری', 'تربیت بدنی', 'علوم تجربی'].forEach((name) => {
    assert.ok(seventh.includes(name), 'missing پایه هفتم subject: ' + name);
  });
  const first = T.subjectsForGrade('اول');
  assert.ok(first.includes('هدیه‌های آسمان'));
  assert.ok(first.includes('تربیت بدنی'));
  const ninth = T.subjectsForGrade('نهم');
  assert.ok(ninth.includes('کار و فناوری'), 'کار و فناوری is visible for پایه نهم');
});

test('curriculum — فارسی sections are selectable topics', () => {
  const topics = T.topicsFor('فارسی');
  assert.ok(topics.includes('ستایش'));
  assert.ok(topics.includes('نیایش'));
  assert.ok(T.topicsFor('کار و فناوری').length > 0);
});

test('curriculum — classification carries the branch and field keys', () => {
  const keys = T.classification({
    grade: 'دهم',
    branch: 'نظری',
    field: 'ریاضی و فیزیک',
    subject: 'فیزیک',
    chapter: '۳',
    topic: 'حرکت'
  });
  assert.equal(keys.gradeKey, 'دهم');
  assert.equal(keys.branchKey, 'نظری');
  assert.equal(keys.fieldKey, 'ریاضی و فیزیک');
  assert.equal(keys.subjectKey, 'فیزیک');
  assert.equal(keys.chapterKey, '3', 'a numeric chapter is normalized like any other value');
});

test('curriculum — a field name shared by two branches stays two distinct fields', () => {
  const catalog = T.catalog();
  const branchesOf = (name) => catalog.fields.filter((row) => row.name === name).map((row) => row.branch);
  ['طراحی و دوخت', 'معماری داخلی', 'نقاشی'].forEach((name) => {
    const branches = branchesOf(name);
    assert.equal(branches.length, 2, name + ' is offered by both شاخه‌ها');
    assert.notEqual(branches[0], branches[1], name + ' must not be collapsed into one branch');
  });
  // The same name resolves to its own شاخه and is never dropped from either list.
  assert.ok(T.fieldsForGrade('دهم', 'فنی و حرفه‌ای').includes('طراحی و دوخت'));
  assert.ok(T.fieldsForGrade('دهم', 'کاردانش').includes('طراحی و دوخت'));
  assert.equal(T.branchOfField('طراحی و دوخت', catalog, 'فنی و حرفه‌ای'), 'فنی و حرفه‌ای');
  assert.equal(T.branchOfField('طراحی و دوخت', catalog, 'کاردانش'), 'کاردانش');
});

test('curriculum — a question keeps its field and numeric chapter in the bank', () => {
  setup();
  const saved = CM.Service.saveQuestion({
    text: 'سرعت متوسط را حساب کنید.',
    type: 'short',
    grade: 'دهم',
    branch: 'نظری',
    field: 'ریاضی و فیزیک',
    subject: 'فیزیک',
    chapter: '۳',
    topic: 'حرکت',
    acceptedAnswers: ['۵']
  });
  assert.equal(saved.grade, 'دهم');
  assert.equal(saved.branch, 'نظری');
  assert.equal(saved.field, 'ریاضی و فیزیک');
  assert.equal(saved.chapter, '۳');
  assert.equal(CM.Service.listQuestions({ field: 'ریاضی و فیزیک' }).length, 1);
  assert.equal(CM.Service.listQuestions({ field: 'علوم تجربی' }).length, 0);
  assert.equal(CM.Service.listQuestions({ branch: 'نظری', grade: 'دهم', subject: 'فیزیک' }).length, 1);
});
