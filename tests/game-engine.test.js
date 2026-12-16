'use strict';
/*
 * Educational game engine: validation, snapshot immutability, server-side
 * grading for every game type, and assignment analytics.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

const G = CM.gameEngine;

function mcqGame(overrides) {
  return Object.assign({
    type: 'mcq',
    title: 'چالش جمع',
    grade: 'ششم',
    subject: 'ریاضی',
    settings: { timeLimitSeconds: 0, maxAttempts: 1, allowReplay: false, showScore: true },
    content: {
      stages: [
        { prompt: '۲ + ۲ چند است؟', options: ['۳', '۴', '۵'], correctIndex: 1, points: 2 },
        { prompt: '۵ × ۲ چند است؟', options: ['۷', '۱۰'], correctIndex: 1, points: 1 }
      ]
    }
  }, overrides || {});
}

test('the registry exposes the five required game types', () => {
  assert.deepEqual(G.GAME_TYPE_ORDER, ['mcq', 'truefalse', 'matching', 'word', 'timed']);
  G.GAME_TYPE_ORDER.forEach((id) => {
    assert.ok(G.typeInfo(id), id + ' must be registered');
    assert.ok(G.typeLabel(id).length > 0);
  });
});

test('valid games of every type normalize into canonical content', () => {
  const cases = [
    mcqGame(),
    mcqGame({ type: 'timed', settings: { timeLimitSeconds: 120 } }),
    {
      type: 'truefalse',
      title: 'درست یا نادرست',
      content: { stages: [{ prompt: 'زمین گرد است.', correct: true, points: 1 }] }
    },
    {
      type: 'matching',
      title: 'تطبیق پایتخت‌ها',
      content: { stages: [{ prompt: 'پایتخت‌ها را وصل کنید', points: 4, pairs: [{ left: 'ایران', right: 'تهران' }, { left: 'فرانسه', right: 'پاریس' }] }] }
    },
    {
      type: 'word',
      title: 'واژه‌یابی',
      content: { stages: [{ prompt: 'پایتخت ایران', answer: 'تهران', accepted: ['تهرون'], points: 1 }] }
    }
  ];
  cases.forEach((input) => {
    const result = G.validateGame(input);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.game.content.stages.length, 1 + (input.content.stages.length - 1));
    result.game.content.stages.forEach((stage) => {
      assert.ok(stage.id, 'every stage gets an id');
      assert.ok(Number(stage.points) >= 0);
    });
  });
});

test('invalid definitions are rejected with readable messages', () => {
  const bad = [
    G.validateGame({ type: 'mcq', title: '', content: { stages: [] } }),
    G.validateGame(mcqGame({ content: { stages: [{ prompt: '', options: ['a', 'b'], correctIndex: 0 }] } })),
    G.validateGame(mcqGame({ content: { stages: [{ prompt: 'x', options: ['a'], correctIndex: 0 }] } })),
    G.validateGame(mcqGame({ content: { stages: [{ prompt: 'x', options: ['a', 'b'], correctIndex: 5 }] } })),
    G.validateGame({ type: 'matching', title: 'x', content: { stages: [{ pairs: [{ left: 'a', right: 'b' }] }] } }),
    G.validateGame({ type: 'word', title: 'x', content: { stages: [{ prompt: 'clue', answer: '' }] } }),
    G.validateGame({ type: 'nope', title: 'x', content: { stages: [] } })
  ];
  bad.forEach((result) => {
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every((message) => typeof message === 'string' && message.length > 0));
  });
});

test('multiple choice and timed stages are graded on the server', () => {
  const result = G.validateGame(mcqGame());
  const snapshot = G.buildSnapshot(Object.assign({ id: 'g1', version: 3 }, result.game));
  const graded = G.gradeAttempt(snapshot, { stg_1: 1, stg_2: 0 });
  assert.equal(graded.score, 2);
  assert.equal(graded.maxScore, 3);
  assert.equal(graded.correctCount, 1);
  assert.equal(graded.incorrectCount, 1);
  assert.equal(graded.unansweredCount, 0);
  assert.equal(graded.stages[0].correct, true);
  assert.equal(graded.stages[1].correct, false);
});

test('true/false stages grade only an exact boolean', () => {
  const built = G.validateGame({
    type: 'truefalse',
    title: 't',
    content: { stages: [{ prompt: 'a', correct: false, points: 1 }, { prompt: 'b', correct: true, points: 1 }] }
  });
  const snapshot = G.buildSnapshot(built.game);
  const graded = G.gradeAttempt(snapshot, { stg_1: false, stg_2: 'true' });
  assert.equal(graded.score, 1);
  assert.equal(graded.stages[0].correct, true);
  assert.equal(graded.stages[1].correct, false);
});

function matchingSnapshot(points) {
  const built = G.validateGame({
    type: 'matching',
    title: 'm',
    content: {
      stages: [{
        points: points == null ? 3 : points,
        pairs: [
          { left: 'الف', right: '۱' },
          { left: 'ب', right: '۲' },
          { left: 'ج', right: '۳' }
        ]
      }]
    }
  });
  return G.buildSnapshot(built.game);
}

function answersByPair(snapshot) {
  const out = {};
  snapshot.stages[0].pairs.forEach((pair) => { out[pair.id] = pair.rightId; });
  return out;
}

test('matching stages give partial credit per correct pair', () => {
  const snapshot = matchingSnapshot();
  const pairs = snapshot.stages[0].pairs;
  const answers = answersByPair(snapshot);
  answers[pairs[1].id] = pairs[0].rightId; // one wrong pairing
  const graded = G.gradeAttempt(snapshot, { stg_1: answers });
  assert.equal(graded.stages[0].correctPairs, 2);
  assert.equal(graded.stages[0].totalPairs, 3);
  assert.equal(graded.stages[0].earned, 2);
  assert.equal(graded.stages[0].correct, false);
});

test('the matching right column has its own opaque id, not the pair id', () => {
  const snapshot = matchingSnapshot();
  const pairs = snapshot.stages[0].pairs;
  const rightIds = pairs.map((pair) => pair.rightId);
  rightIds.forEach((rightId, index) => {
    assert.equal(typeof rightId, 'string');
    assert.ok(rightId.length > 0, 'every pair carries a rightId');
    assert.notEqual(rightId, pairs[index].id);
    assert.equal(rightId.indexOf(pairs[index].id), -1, 'a rightId is not derived from the pair id');
  });
  assert.equal(new Set(rightIds).size, rightIds.length, 'rightIds are unique');

  // A rebuilt snapshot keeps the ids it already carries.
  const rebuilt = G.buildSnapshot({ content: { stages: snapshot.stages } });
  assert.deepEqual(rebuilt.stages[0].pairs.map((pair) => pair.rightId), rightIds);
  assert.deepEqual(
    rebuilt.stages[0].rightOrder.slice().sort(),
    rightIds.slice().sort(),
    'the right column order is built from rightIds'
  );
});

test('an answer that echoes pair ids is not an answer and earns nothing', () => {
  const snapshot = matchingSnapshot();
  const stage = snapshot.stages[0];
  const echo = {};
  stage.pairs.forEach((pair) => { echo[pair.id] = pair.id; });

  assert.equal(G.gradeAttempt(snapshot, { stg_1: echo }).score, 0, 'echoing pair ids scores nothing');
  assert.throws(() => G.sanitizeAnswer(stage, { p1: 'p1' }), /معتبر نیست/);

  // The student payload links no left item to the right item that completes it.
  const view = G.toStudentSnapshot(snapshot);
  const studentStage = view.stages[0];
  assert.deepEqual(studentStage.lefts.map((row) => row.id), stage.pairs.map((pair) => pair.id));
  assert.deepEqual(studentStage.rights.map((row) => row.id).slice().sort(), stage.pairs.map((pair) => pair.rightId).slice().sort());
  studentStage.lefts.forEach((left) => assert.deepEqual(Object.keys(left).sort(), ['id', 'text']));
  studentStage.rights.forEach((right) => assert.deepEqual(Object.keys(right).sort(), ['id', 'text']));
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes('rightId'), false);
  const leftOnly = JSON.stringify(studentStage.lefts);
  stage.pairs.forEach((pair) => {
    assert.equal(leftOnly.includes(pair.rightId), false, 'no left item carries its right-column id');
  });
});

test('submitting the snapshot right ids earns full and proportional credit', () => {
  const snapshot = matchingSnapshot();
  const pairs = snapshot.stages[0].pairs;
  const answers = answersByPair(snapshot);
  assert.deepEqual(G.sanitizeAnswer(snapshot.stages[0], answers), answers);

  const full = G.gradeAttempt(snapshot, { stg_1: answers });
  assert.equal(full.score, 3);
  assert.equal(full.stages[0].correct, true);
  assert.equal(full.stages[0].correctPairs, 3);

  const partial = Object.assign({}, answers);
  delete partial[pairs[2].id]; // two of three pairs answered, both right
  const graded = G.gradeAttempt(snapshot, { stg_1: partial });
  assert.equal(graded.stages[0].correctPairs, 2);
  assert.equal(graded.score, 2, 'partial credit stays proportional to the answered pairs');
});

test('legacy matching snapshots keep grading their stored pair-id answers', () => {
  const legacy = {
    gameId: 'g-legacy',
    title: 'legacy',
    type: 'matching',
    totalPoints: 4,
    stages: [{
      id: 'stg_1',
      kind: 'matching',
      prompt: 'legacy',
      points: 4,
      pairs: [
        { id: 'p1', left: 'a', right: '1' },
        { id: 'p2', left: 'b', right: '2' }
      ],
      rightOrder: ['p2', 'p1']
    }]
  };
  // A snapshot stored before rightId existed: pair ids are the answer values.
  assert.equal(G.gradeAttempt(legacy, { stg_1: { p1: 'p1', p2: 'p2' } }).score, 4);
  const stored = { stg_1: { p1: 'p1', p2: 'p1' } };
  assert.equal(G.gradeAttempt(legacy, stored).score, 2);
  assert.deepEqual(G.sanitizeAnswer(legacy.stages[0], { p1: 'p1', p2: 'p2' }), { p1: 'p1', p2: 'p2' });
  const view = G.toStudentSnapshot(legacy);
  assert.deepEqual(view.stages[0].rights.map((row) => row.id), ['p2', 'p1']);
});

function snapshotOf(stage) {
  return G.buildSnapshot({ content: { stages: [stage] } }).stages[0];
}

test('a stored matching rightId that echoes a pair id is replaced, never trusted', () => {
  const stage = snapshotOf({
    id: 'stg_1',
    kind: 'matching',
    points: 3,
    pairs: [
      { id: 'p1', rightId: 'p1', left: 'a', right: '1' }, // echoes its own pair id
      { id: 'p2', rightId: 'p3', left: 'b', right: '2' }, // echoes a later pair id
      { id: 'p3', rightId: 'r_kept_1', left: 'c', right: '3' } // valid, must survive
    ]
  });
  const pairIds = stage.pairs.map((pair) => pair.id);
  const rightIds = stage.pairs.map((pair) => pair.rightId);
  assert.deepEqual(pairIds, ['p1', 'p2', 'p3']);
  assert.equal(new Set(rightIds).size, rightIds.length, 'rightIds stay unique');
  rightIds.forEach((rightId) => {
    assert.ok(rightId, 'every pair keeps a right-column id');
    pairIds.forEach((pairId) => assert.notEqual(rightId, pairId, 'no rightId echoes a pair id'));
  });
  assert.notEqual(stage.pairs[0].rightId, 'p1');
  assert.notEqual(stage.pairs[1].rightId, 'p3');
  assert.equal(stage.pairs[2].rightId, 'r_kept_1', 'a valid stored id is preserved');

  const answers = {};
  stage.pairs.forEach((pair) => { answers[pair.id] = pair.rightId; });
  assert.equal(G.gradeAttempt({ stages: [stage] }, { stg_1: answers }).score, 3);
  assert.throws(() => G.sanitizeAnswer(stage, { p1: 'p1' }), /معتبر نیست/);

  const lefts = JSON.stringify(G.toStudentSnapshot({ stages: [stage] }).stages[0].lefts);
  stage.pairs.forEach((pair) => {
    assert.equal(lefts.includes(pair.rightId), false, 'no left item carries a right-column id');
  });
});

test('duplicate matching right ids are made unique', () => {
  const stage = snapshotOf({
    id: 'stg_1',
    kind: 'matching',
    points: 2,
    pairs: [
      { id: 'p1', rightId: 'r_dup', left: 'a', right: '1' },
      { id: 'p2', rightId: 'r_dup', left: 'b', right: '2' }
    ]
  });
  const rightIds = stage.pairs.map((pair) => pair.rightId);
  assert.equal(rightIds[0], 'r_dup', 'the first valid id is kept');
  assert.notEqual(rightIds[1], 'r_dup', 'the duplicate is replaced');
  assert.equal(new Set(rightIds).size, 2);
  assert.deepEqual(stage.rightOrder.slice().sort(), rightIds.slice().sort());
  assert.equal(new Set(stage.rightOrder).size, 2, 'the right column lists each item once');

  const answers = {};
  stage.pairs.forEach((pair) => { answers[pair.id] = pair.rightId; });
  assert.equal(G.gradeAttempt({ stages: [stage] }, { stg_1: answers }).score, 2);
  const wrong = { p1: rightIds[1], p2: rightIds[0] };
  assert.equal(G.gradeAttempt({ stages: [stage] }, { stg_1: wrong }).score, 0, 'a swapped pairing earns nothing');
});

test('duplicate matching pair ids are made unique', () => {
  const stage = snapshotOf({
    id: 'stg_1',
    kind: 'matching',
    points: 2,
    pairs: [
      { id: 'p1', left: 'a', right: '1' },
      { id: 'p1', left: 'b', right: '2' }
    ]
  });
  const pairIds = stage.pairs.map((pair) => pair.id);
  assert.equal(pairIds[0], 'p1', 'the first id is kept');
  assert.notEqual(pairIds[1], 'p1', 'the duplicate is replaced');
  assert.equal(new Set(pairIds).size, 2);
  const rightIds = stage.pairs.map((pair) => pair.rightId);
  rightIds.forEach((rightId) => {
    assert.equal(pairIds.includes(rightId), false, 'a rightId never echoes a pair id');
  });
  assert.equal(G.sanitizeAnswer(stage, { [pairIds[0]]: rightIds[0] })[pairIds[0]], rightIds[0]);
});

test('a half-migrated matching stage never exposes its pair-id answer', () => {
  // Corrupt stored data: one pair has a right-column id, the other does not.
  const stage = {
    id: 'stg_1',
    kind: 'matching',
    points: 2,
    rightOrder: ['r_a', 'p2'],
    pairs: [
      { id: 'p1', rightId: 'r_a', left: 'a', right: '1' },
      { id: 'p2', left: 'b', right: '2' }
    ]
  };
  const view = G.toStudentSnapshot({ stages: [stage] });
  assert.deepEqual(view.stages[0].rights.map((row) => row.id), ['r_a'], 'a pair-id fallback is not offered');
  assert.deepEqual(view.stages[0].lefts.map((row) => row.id), ['p1', 'p2'], 'left items keep their pair id');
});

test('word stages normalize Persian text before comparing', () => {
  const built = G.validateGame({
    type: 'word',
    title: 'w',
    content: { stages: [{ prompt: 'پایتخت', answer: 'تهران', accepted: ['تهرون'], points: 1 }, { prompt: 'عدد', answer: '۱۲', points: 1 }] }
  });
  const snapshot = G.buildSnapshot(built.game);
  assert.equal(G.gradeAttempt(snapshot, { stg_1: ' تهران. ' }).score, 1, 'spacing, ZWNJ and punctuation are ignored');
  assert.equal(G.gradeAttempt(snapshot, { stg_1: 'تهرون' }).score, 1, 'an accepted answer counts');
  assert.equal(G.gradeAttempt(snapshot, { stg_2: '12' }).score, 1, 'Persian and Latin digits are equivalent');
  assert.equal(G.gradeAttempt(snapshot, { stg_1: 'شیراز' }).score, 0);
});

test('a published snapshot is immutable and never leaks the answer key', () => {
  const source = mcqGame();
  const built = G.validateGame(source);
  const snapshot = G.buildSnapshot(Object.assign({ id: 'g1', version: 2 }, built.game));

  // Editing the source game afterwards must not touch the frozen snapshot.
  source.content.stages[0].options[1] = '۹';
  source.title = 'تغییر یافته';
  assert.equal(snapshot.stages[0].options[1], '۴');
  assert.equal(snapshot.title, 'چالش جمع');

  const studentView = G.toStudentSnapshot(snapshot);
  const serialized = JSON.stringify(studentView);
  assert.equal(serialized.includes('correctIndex'), false);
  assert.equal(serialized.includes('accepted'), false);
  studentView.stages.forEach((stage) => {
    assert.equal(stage.correct, undefined);
    assert.equal(stage.answer, undefined);
    assert.equal(stage.correctIndex, undefined);
  });
});

test('matching student view offers the right column in a non-answer order', () => {
  const built = G.validateGame({
    type: 'matching',
    title: 'm',
    content: {
      stages: [{
        pairs: [
          { left: 'a', right: '1' },
          { left: 'b', right: '2' },
          { left: 'c', right: '3' }
        ]
      }]
    }
  });
  const snapshot = G.buildSnapshot(built.game);
  const view = G.toStudentSnapshot(snapshot);
  assert.equal(view.stages[0].rights.length, 3);
  assert.notDeepEqual(view.stages[0].rights.map((row) => row.id), ['p1', 'p2', 'p3']);
  assert.equal(view.stages[0].pairs, undefined);
});

test('answer sanitization rejects malformed submissions', () => {
  const built = G.validateGame(mcqGame());
  const snapshot = G.buildSnapshot(built.game);
  assert.equal(G.sanitizeAnswer(snapshot.stages[0], 1), 1);
  assert.equal(G.sanitizeAnswer(snapshot.stages[0], ''), null);
  assert.throws(() => G.sanitizeAnswer(snapshot.stages[0], 9), /معتبر نیست/);
  assert.throws(() => G.sanitizeAnswer(snapshot.stages[0], 'one'), /معتبر نیست/);
});

test('assignment analytics use only the supplied finalized attempts', () => {
  const summary = G.summarizeAssignment({
    rosterIds: ['s1', 's2', 's3', 's4'],
    stages: [{ id: 'stg_1', points: 2 }, { id: 'stg_2', points: 2 }],
    attempts: [
      { studentId: 's1', attemptNumber: 1, status: 'submitted', score: 2, maxScore: 4, durationSeconds: 60, stages: [{ stageId: 'stg_1', answered: true, correct: true }, { stageId: 'stg_2', answered: false, correct: false }] },
      { studentId: 's2', attemptNumber: 1, status: 'submitted', score: 4, maxScore: 4, durationSeconds: 90, stages: [{ stageId: 'stg_1', answered: true, correct: true }, { stageId: 'stg_2', answered: true, correct: true }] },
      { studentId: 's3', attemptNumber: 1, status: 'in_progress', score: null, maxScore: null, stages: [] }
    ]
  });
  assert.equal(summary.assigned, 4);
  assert.equal(summary.started, 2, 'an in-progress attempt is not a finished one');
  assert.equal(summary.completed, 2);
  assert.equal(summary.notParticipated, 2);
  assert.equal(summary.participationRate, 50);
  assert.equal(summary.completionRate, 50);
  assert.equal(summary.averageScore, 3);
  assert.equal(summary.highestScore, 4);
  assert.equal(summary.lowestScore, 2);
  assert.equal(summary.averageDurationSeconds, 75);
  const first = summary.stagePerformance.find((row) => row.stageId === 'stg_1');
  assert.equal(first.correct, 2);
  assert.equal(first.rate, 100);
});
