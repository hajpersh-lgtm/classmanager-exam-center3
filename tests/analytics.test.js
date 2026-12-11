'use strict';
/*
 * Exam analytics — the statistical rules shared by the API and the dashboard.
 *
 * These are the numbers a teacher makes decisions from, so each rule is proven
 * here on its own: the class summary, the distribution bands, the per-question
 * difficulty and discrimination signals, the topic breakdown and the teaching
 * plan, including the cases where the honest answer is "not enough data".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

const A = CM.analytics;

test('analytics — the class summary reports mean, median, extremes and spread', () => {
  const summary = A.describe([10, 20, 30, 40, 100]);
  assert.equal(summary.count, 5);
  assert.equal(summary.mean, 40);
  assert.equal(summary.median, 30);
  assert.equal(summary.min, 10);
  assert.equal(summary.max, 100);
  assert.ok(summary.stdDev > 0);

  const even = A.describe([2, 4]);
  assert.equal(even.median, 3, 'an even count averages the two middle values');

  assert.deepEqual(A.describe([]), { count: 0, mean: null, median: null, min: null, max: null, stdDev: null });
  assert.deepEqual(A.describe([null, 'x', undefined]), { count: 0, mean: null, median: null, min: null, max: null, stdDev: null });
});

test('analytics — percentages never divide by an empty sample', () => {
  assert.equal(A.percent(3, 4), 75);
  assert.equal(A.percent(0, 4), 0);
  assert.equal(A.percent(1, 0), null);
  assert.equal(A.percent(1, null), null);
});

test('analytics — the distribution covers every answer sheet, including 100%', () => {
  const bands = A.distribution([0, 15, 20, 55, 95, 100]);
  assert.equal(bands.length, 5);
  assert.equal(bands.reduce((sum, band) => sum + band.count, 0), 6, 'no answer sheet is dropped between bands');
  assert.equal(bands[0].count, 2, '0 and 15 fall in the first band');
  assert.equal(bands[4].count, 2, '95 and 100 fall in the last band');
  assert.equal(bands[2].label, '۴۰–۶۰');
  assert.equal(bands[0].share, 33.3);
  assert.deepEqual(A.distribution([]).map((band) => band.count), [0, 0, 0, 0, 0]);
});

test('analytics — option frequency counts every choice, including multi-select', () => {
  assert.deepEqual(A.optionFrequency([[0], [2], [0], null], 3), [2, 0, 1]);
  assert.deepEqual(A.optionFrequency([[0, 1], [1]], 3), [1, 2, 0]);
  assert.deepEqual(A.optionFrequency([[9], [-1]], 2), [0, 0], 'out-of-range indexes are ignored');
});

test('analytics — question difficulty needs enough answers before it is named', () => {
  assert.equal(A.difficultyOf(20, 10), 'hard');
  assert.equal(A.difficultyOf(55, 10), 'medium');
  assert.equal(A.difficultyOf(90, 10), 'easy');
  assert.equal(A.difficultyOf(20, 2), 'unknown', 'two answers cannot name a difficulty');
  assert.equal(A.difficultyOf(null, 10), 'unknown');
  assert.equal(A.levelLabel('hard'), 'دشوار');
  assert.equal(A.levelLabel('nonsense'), 'داده کم');
});

test('analytics — discrimination compares the strongest and weakest answer sheets', () => {
  const rows = [
    { percentage: 95, isCorrect: true },
    { percentage: 90, isCorrect: true },
    { percentage: 80, isCorrect: true },
    { percentage: 40, isCorrect: false },
    { percentage: 30, isCorrect: false },
    { percentage: 20, isCorrect: false }
  ];
  assert.equal(A.discrimination(rows), 1, 'a question only the strong answer correctly separates well');

  const chance = rows.map((row) => Object.assign({}, row, { isCorrect: true }));
  assert.equal(A.discrimination(chance), 0);

  assert.equal(A.discrimination(rows.slice(0, 4)), null, 'fewer than six answer sheets cannot be compared');
  assert.equal(
    A.discrimination(rows.map((row) => Object.assign({}, row, { requiresManual: true }))),
    null,
    'manually graded answers are left out'
  );
});

test('analytics — ambiguity is reported only with real evidence', () => {
  const trap = {
    answered: 10,
    accuracy: 50,
    discrimination: 0.5,
    options: [
      { label: '۴', count: 5, isCorrect: true },
      { label: '۵', count: 5, isCorrect: false }
    ]
  };
  const hints = A.ambiguityHints(trap);
  assert.equal(hints.length, 1);
  assert.match(hints[0], /گزینهٔ «۵»/);

  const weakDiscrimination = { answered: 10, accuracy: 55, discrimination: 0.05, options: [] };
  assert.equal(A.ambiguityHints(weakDiscrimination).length, 1);

  const clean = { answered: 10, accuracy: 90, discrimination: 0.8, options: [{ label: '۴', count: 9, isCorrect: true }] };
  assert.deepEqual(A.ambiguityHints(clean), []);

  assert.deepEqual(A.ambiguityHints({ answered: 3, accuracy: 50, discrimination: 0, options: [] }), [], 'small samples are not flagged');
});

test('analytics — topics group by the most specific label and sort weakest first', () => {
  const rows = [
    { taxonomy: { subject: 'ریاضی', chapter: 'کسرها', topic: 'جمع کسرها' }, answered: 4, correct: 1, accuracy: 25 },
    { taxonomy: { subject: 'ریاضی', chapter: 'کسرها', topic: 'جمع کسرها' }, answered: 4, correct: 3, accuracy: 75 },
    { taxonomy: { subject: 'ریاضی', chapter: 'کسرها' }, answered: 2, correct: 2, accuracy: 100 },
    { taxonomy: { subject: 'ریاضی' }, answered: 2, correct: 2, accuracy: 100 }
  ];
  const topics = A.topicAccuracy(rows);
  assert.equal(topics.length, 3);
  assert.equal(topics[0].topic, 'جمع کسرها');
  assert.equal(topics[0].accuracy, 50, 'the two questions in the topic are pooled');
  assert.equal(topics[0].wrong, 4);
  assert.equal(topics[2].accuracy, 100);

  assert.deepEqual(A.topicAccuracy([]), []);
  assert.deepEqual(A.topicAccuracy([{ taxonomy: {}, answered: 1, correct: 1, accuracy: 100 }]), [], 'a question with no topic is not invented into one');
});

test('analytics — the teaching plan refuses to invent advice without data', () => {
  const empty = A.teachingPlan([], { validAttempts: 0, questionCount: 5, missingTaxonomy: 0 });
  assert.deepEqual(empty.suggestions, []);
  assert.equal(empty.confidence, 'بدون داده');
  assert.match(empty.limitations.join(' '), /هیچ پاسخ‌برگ معتبری/);

  const low = A.teachingPlan([], { validAttempts: 2, questionCount: 5, missingTaxonomy: 0 });
  assert.equal(low.confidence, 'نمونهٔ کم');
  assert.match(low.limitations.join(' '), /کمتر از ۵/);

  const noTaxonomy = A.teachingPlan([], { validAttempts: 10, questionCount: 5, missingTaxonomy: 4 });
  assert.match(noTaxonomy.limitations.join(' '), /مبحث یا فصل ثبت نشده/);
});

test('analytics — the teaching plan names the measured weak topics only', () => {
  const plan = A.teachingPlan(
    [
      { topic: 'جمع کسرها', chapter: 'کسرها', subject: 'ریاضی', samples: 6, correct: 1, wrong: 5, accuracy: 16.7 },
      { topic: 'ضرب اعشاری', chapter: 'اعشار', subject: 'ریاضی', samples: 4, correct: 2, wrong: 2, accuracy: 50 },
      { topic: 'محیط', chapter: 'هندسه', subject: 'ریاضی', samples: 5, correct: 5, wrong: 0, accuracy: 100 },
      { topic: 'نمونهٔ کم', chapter: 'x', subject: 'ریاضی', samples: 1, correct: 0, wrong: 1, accuracy: 0 }
    ],
    { validAttempts: 10, questionCount: 4, missingTaxonomy: 0 }
  );
  assert.deepEqual(plan.suggestions.map((row) => row.topic), ['جمع کسرها', 'ضرب اعشاری']);
  assert.match(plan.suggestions[0].reason, /۵ پاسخ نادرست از ۶ پاسخ/);
  assert.match(plan.suggestions[0].action, /بازآموزی/);
  assert.equal(plan.confidence, 'قابل اتکا');
  assert.deepEqual(plan.limitations, [], 'a sound sample with a real weakness carries no limitation');
});

test('analytics — trend reports direction only when two exams exist', () => {
  assert.deepEqual(A.trendOf([{ percentage: 60 }]), { delta: null, direction: 'none' });
  assert.deepEqual(A.trendOf([]), { delta: null, direction: 'none' });

  const up = A.trendOf([{ percentage: 50 }, { percentage: 70 }]);
  assert.equal(up.direction, 'up');
  assert.equal(up.delta, 20);

  assert.equal(A.trendOf([{ percentage: 70 }, { percentage: 40 }]).direction, 'down');
  assert.equal(A.trendOf([{ percentage: 60 }, { percentage: 61 }]).direction, 'flat', 'a one-point move is not a trend');
  assert.equal(A.trendOf([{ percentage: 60 }, { percentage: null }]).direction, 'none', 'ungraded exams are skipped');
});
