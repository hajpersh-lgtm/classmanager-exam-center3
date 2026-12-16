import test from 'node:test';
import assert from 'node:assert/strict';
import { shared } from '../shared/engine';

const G = shared.gameEngine;

/**
 * The API grades with the browser's engine — the same file is loaded here.
 * These tests pin the server-side scoring contract without a database.
 */
test('the server loads the shared educational game engine', () => {
  assert.ok(G, 'game engine must be available to the API');
  assert.deepEqual(G.GAME_TYPE_ORDER, ['mcq', 'truefalse', 'matching', 'word', 'timed']);
});

test('server grading ignores any client-supplied score', () => {
  const built = G.validateGame({
    type: 'mcq',
    title: 'آزمون',
    content: {
      stages: [
        { prompt: 'یک', options: ['a', 'b'], correctIndex: 1, points: 2 },
        { prompt: 'دو', options: ['a', 'b'], correctIndex: 0, points: 2 }
      ]
    }
  });
  assert.equal(built.ok, true);
  const snapshot = G.buildSnapshot(built.game);
  const graded = G.gradeAttempt(snapshot, { stg_1: 0, stg_2: 0, score: 100, correct: true } as any);
  assert.equal(graded.score, 2, 'only the answers decide the score');
  assert.equal(graded.maxScore, 4);
});

test('server grading accepts a matching right-column id, never a pair-id echo', () => {
  const built = G.validateGame({
    type: 'matching',
    title: 'تطبیق',
    content: {
      stages: [{
        points: 2,
        pairs: [
          { left: 'a', right: '1' },
          { left: 'b', right: '2' }
        ]
      }]
    }
  });
  assert.equal(built.ok, true);
  const snapshot = G.buildSnapshot(built.game);
  const stage = snapshot.stages[0];
  const rightIds: string[] = stage.pairs.map((pair: any) => pair.rightId);
  rightIds.forEach((rightId, index) => assert.notEqual(rightId, stage.pairs[index].id));

  assert.equal(G.gradeAttempt(snapshot, { stg_1: { p1: 'p1', p2: 'p2' } } as any).score, 0);
  assert.throws(() => G.sanitizeAnswer(stage, { p1: 'p1' }));
  assert.equal(G.gradeAttempt(snapshot, { stg_1: { p1: rightIds[0], p2: rightIds[1] } } as any).score, 2);
});

test('server snapshots replace an echoed or duplicated matching right id', () => {
  const snapshot = G.buildSnapshot({
    content: {
      stages: [
        {
          id: 'stg_1',
          kind: 'matching',
          points: 3,
          pairs: [
            { id: 'p1', rightId: 'p2', left: 'a', right: '1' }, // echoes another pair id
            { id: 'p2', rightId: 'p2', left: 'b', right: '2' }, // echoes its own pair id
            { id: 'p3', rightId: 'r_kept_1', left: 'c', right: '3' }
          ]
        },
        {
          id: 'stg_2',
          kind: 'matching',
          points: 2,
          pairs: [
            { id: 'p1', rightId: 'r_dup', left: 'a', right: '1' },
            { id: 'p2', rightId: 'r_dup', left: 'b', right: '2' }
          ]
        }
      ]
    }
  });
  const first = snapshot.stages[0];
  const pairIds = first.pairs.map((pair: any) => pair.id);
  const rightIds = first.pairs.map((pair: any) => pair.rightId);
  assert.deepEqual(pairIds, ['p1', 'p2', 'p3']);
  assert.equal(new Set(rightIds).size, rightIds.length);
  rightIds.forEach((rightId: string) => {
    assert.ok(rightId);
    pairIds.forEach((pairId: string) => assert.notEqual(rightId, pairId, 'no rightId echoes a pair id'));
  });
  assert.equal(first.pairs[2].rightId, 'r_kept_1', 'a valid stored id is preserved');
  assert.throws(() => G.sanitizeAnswer(first, { p1: 'p1' }));

  const secondRightIds = snapshot.stages[1].pairs.map((pair: any) => pair.rightId);
  assert.equal(secondRightIds[0], 'r_dup');
  assert.notEqual(secondRightIds[1], 'r_dup');
  assert.equal(new Set(secondRightIds).size, 2);
});

test('server analytics summarise persisted attempts only', () => {
  const summary = G.summarizeAssignment({
    rosterIds: ['a', 'b'],
    attempts: [
      { studentId: 'a', attemptNumber: 1, status: 'submitted', score: 3, maxScore: 4, stages: [] }
    ]
  });
  assert.equal(summary.assigned, 2);
  assert.equal(summary.started, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.averageScore, 3);
});
