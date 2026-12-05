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
