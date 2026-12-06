'use strict';
/*
 * Question bank (offline parity): points normalization, combinable filters and
 * reusing one bank question across several exams without rewriting snapshots.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

test('question bank — points are kept exactly and the range is validated', () => {
  setup();
  assert.equal(CM.schema.normalizeQuestionDraft({ text: 'x', type: 'essay' }).points, 1);
  assert.equal(CM.schema.normalizeQuestionDraft({ text: 'x', type: 'essay', points: 2.5 }).points, 2.5);
  // A stated score is never rounded or clamped; an out-of-range one is rejected.
  assert.equal(CM.schema.normalizeQuestionDraft({ text: 'x', type: 'essay', points: 1.333 }).points, 1.333);
  const tooHigh = CM.schema.normalizeQuestionDraft({ text: 'x', type: 'essay', points: 500 });
  assert.equal(tooHigh.points, 500);
  assert.ok(CM.schema.validateQuestionDraft(tooHigh).length > 0);
  assert.equal(CM.schema.normalizeQuestionDraft({ text: 'x', type: 'essay', points: -3 }).points, 1);
  assert.equal(CM.schema.normalizeQuestionDraft({ text: 'x', type: 'essay', points: 'abc' }).points, 1);
});

test('question bank — combined filters narrow the personal bank', () => {
  setup();
  const first = CM.Service.saveQuestion({
    text: 'جمع کسرها',
    type: 'short',
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'کسر',
    topic: 'جمع',
    difficulty: 'دشوار',
    tags: ['کسر', 'جمع'],
    acceptedAnswers: ['۵']
  });
  CM.Service.saveQuestion({
    text: 'تفریق کسرها',
    type: 'short',
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'کسر',
    topic: 'تفریق',
    difficulty: 'آسان',
    tags: ['کسر'],
    acceptedAnswers: ['۲']
  });
  CM.Service.saveQuestion({
    text: 'پایتخت ایران',
    type: 'short',
    subject: 'علوم',
    grade: 'ششم',
    chapter: 'جغرافیا',
    difficulty: 'آسان',
    tags: ['شهر'],
    acceptedAnswers: ['تهران']
  });

  assert.equal(CM.Service.listQuestions({ subject: 'ریاضی' }).length, 2);
  const combined = CM.Service.listQuestions({
    subject: 'ریاضی',
    grade: 'ششم',
    difficulty: 'دشوار',
    type: 'short',
    chapter: 'کسر',
    topic: 'جمع',
    tag: 'جمع',
    search: 'کسر'
  });
  assert.equal(combined.length, 1);
  assert.equal(combined[0].id, first.id);
  assert.equal(CM.Service.listQuestions({ tag: 'شهر' }).length, 1);
  assert.equal(CM.Service.listQuestions({ tag: 'ناشناخته' }).length, 0);
});

test('question bank — one question is reused across exams and snapshots stay frozen', () => {
  setup();
  const bank = CM.Service.saveQuestion({
    text: 'متن اصلی سؤال',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۱', '۲', '۳'],
    correct: 1,
    points: 2.5
  });

  const first = CM.Service.saveExam({ title: 'آزمون اول', subject: 'ریاضی', grade: 'ششم', type: 'graded', duration: 10, status: 'draft', questions: [] });
  const second = CM.Service.saveExam({ title: 'آزمون دوم', subject: 'ریاضی', grade: 'ششم', type: 'graded', duration: 10, status: 'draft', questions: [] });

  assert.equal(CM.Service.addQuestionsToExam(first.id, [bank.id]).added, 1);
  assert.equal(CM.Service.addQuestionsToExam(second.id, [bank.id]).added, 1);

  const examOne = CM.Service.getExam(first.id);
  const examTwo = CM.Service.getExam(second.id);
  assert.equal(examOne.questions[0].points, 2.5);
  assert.equal(examTwo.questions[0].points, 2.5);
  assert.equal(examOne.questions[0].sourceQuestionId, bank.id);
  assert.equal(examTwo.questions[0].sourceQuestionId, bank.id);
  assert.notEqual(examOne.questions[0].id, examTwo.questions[0].id);

  CM.Service.setExamStatus(first.id, 'published');
  CM.Service.saveQuestion(Object.assign({}, bank, { text: 'متن ویرایش‌شده' }), bank.id);

  assert.equal(CM.Service.getExam(first.id).questions[0].text, 'متن اصلی سؤال');
  assert.equal(CM.Service.getExam(second.id).questions[0].text, 'متن اصلی سؤال');
  assert.equal(CM.Service.getExam(first.id).questions[0].points, 2.5);
});

test('question bank — the exam preview keeps the question images', () => {
  setup();
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const bank = CM.Service.saveQuestion({
    text: 'شکل زیر چه رنگی است؟',
    type: 'essay',
    subject: 'ریاضی',
    grade: 'ششم',
    mediaUrl: 'https://example.com/diagram.png',
    assets: [{ path: 'assets/red.png', mime: 'image/png', size: 12, dataUrl }]
  });

  const exam = CM.Service.saveExam({ title: 'آزمون تصویری', subject: 'ریاضی', grade: 'ششم', type: 'graded', duration: 10, status: 'draft', questions: [] });
  CM.Service.addQuestionsToExam(exam.id, [bank.id]);

  const preview = CM.Service.previewExam(exam.id);
  assert.equal(preview.questions[0].mediaUrl, 'https://example.com/diagram.png', 'the external image URL reaches the preview');
  assert.equal(preview.questions[0].assets[0].dataUrl, dataUrl, 'the inline bank image reaches the preview');
  assert.equal(preview.questions[0].correct, undefined, 'the preview still hides the answer key');
});
