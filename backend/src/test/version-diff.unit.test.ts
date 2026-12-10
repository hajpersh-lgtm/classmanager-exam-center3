import test from 'node:test';
import assert from 'node:assert/strict';
import { diffVersions } from '../modules/shared-exams/version-diff';

/**
 * The version comparison is pure, so its rules are proven without a database:
 * content is compared, not version numbers, and every kind of change a teacher
 * cares about is reported.
 */
function question(id: string, text: string, points = 2, correct = 1) {
  return { id, order: 0, type: 'mcq', text, points, options: ['۳', '۴', '۵'], correct };
}

function snapshot(title: string, questions: any[], duration = 20) {
  return { title, description: 'توضیح', type: 'graded', durationMinutes: duration, totalScore: 0, questions };
}

test('two identical snapshots report no change', () => {
  const content = { snapshot: snapshot('آزمون', [question('q1', 'یک')]), meta: { title: 'آزمون', subject: 'ریاضی' } };
  const diff = diffVersions(content, content);
  assert.equal(diff.changed, false);
  assert.deepEqual(diff.counts, { added: 0, removed: 0, modified: 0, reordered: 0, meta: 0 });
});

test('an added and a removed question are told apart from an edited one', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو')]), meta: {} };
  const after = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q3', 'سه')]), meta: {} };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.added, 1);
  assert.equal(diff.counts.removed, 1);
  assert.equal(diff.counts.modified, 0, 'a replaced question is not an edited one');
  assert.equal(diff.questions.added[0].id, 'q3');
  assert.equal(diff.questions.removed[0].id, 'q2');
});

test('question text, options, points and the answer key are compared by content', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'متن قبلی', 2, 1)]), meta: {} };
  const after = {
    snapshot: snapshot('آزمون', [Object.assign(question('q1', 'متن جدید', 4, 2), { options: ['۳', '۴', '۶'] })]),
    meta: {}
  };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.modified, 1);
  const fields = diff.questions.modified[0].changes.map((change) => change.field);
  assert.deepEqual(fields.sort(), ['correct', 'options', 'points', 'text'].sort());
  const points = diff.questions.modified[0].changes.find((change) => change.field === 'points');
  assert.deepEqual({ from: points.from, to: points.to }, { from: 2, to: 4 });
  const key = diff.questions.modified[0].changes.find((change) => change.field === 'correct');
  assert.equal(key.from, '۴', 'the old correct option text is reported, not an index');
  assert.equal(key.to, '۶');
});

test('a changed order is reported without calling the questions edited', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو')]), meta: {} };
  const after = { snapshot: snapshot('آزمون', [question('q2', 'دو'), question('q1', 'یک')]), meta: {} };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.modified, 0);
  assert.equal(diff.counts.reordered, 2);
  const moved = diff.questions.reordered.find((row) => row.id === 'q1');
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: 0, to: 1 });
});

test('inserting a question at the start does not report the later questions as reordered', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو'), question('q3', 'سه')]), meta: {} };
  const after = {
    snapshot: snapshot('آزمون', [question('q0', 'صفر'), question('q1', 'یک'), question('q2', 'دو'), question('q3', 'سه')]),
    meta: {}
  };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.added, 1);
  assert.equal(diff.counts.reordered, 0, 'a positional shift is not a reordering');
  assert.deepEqual(diff.questions.reordered, []);
});

test('inserting a question in the middle does not report the later questions as reordered', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو'), question('q3', 'سه')]), meta: {} };
  const after = {
    snapshot: snapshot('آزمون', [question('q1', 'یک'), question('qX', 'تازه'), question('q2', 'دو'), question('q3', 'سه')]),
    meta: {}
  };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.added, 1);
  assert.equal(diff.counts.removed, 0);
  assert.equal(diff.counts.reordered, 0);
});

test('removing a question in the middle does not report the later questions as reordered', () => {
  const before = {
    snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو'), question('q3', 'سه'), question('q4', 'چهار')]),
    meta: {}
  };
  const after = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q3', 'سه'), question('q4', 'چهار')]), meta: {} };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.removed, 1);
  assert.equal(diff.questions.removed[0].id, 'q2');
  assert.equal(diff.counts.reordered, 0, 'the survivors kept their order');
});

test('a real swap next to an insertion reports only the questions that moved', () => {
  const before = {
    snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو'), question('q3', 'سه'), question('q4', 'چهار')]),
    meta: {}
  };
  const after = {
    snapshot: snapshot('آزمون', [
      question('q0', 'صفر'),
      question('q2', 'دو'),
      question('q1', 'یک'),
      question('q3', 'سه'),
      question('q4', 'چهار')
    ]),
    meta: {}
  };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.added, 1);
  assert.equal(diff.counts.reordered, 2);
  assert.deepEqual(diff.questions.reordered.map((row) => row.id).sort(), ['q1', 'q2']);
  const q1 = diff.questions.reordered.find((row) => row.id === 'q1');
  assert.deepEqual({ from: q1.from, to: q1.to }, { from: 0, to: 2 }, 'the reported positions are the real ones');
});

test('a rotation of every question is still reported as a reordering', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو'), question('q3', 'سه')]), meta: {} };
  const after = { snapshot: snapshot('آزمون', [question('q2', 'دو'), question('q3', 'سه'), question('q1', 'یک')]), meta: {} };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.added, 0);
  assert.equal(diff.counts.removed, 0);
  assert.equal(diff.counts.reordered, 3);
});

test('a moved and edited question is reported both as reordered and as modified', () => {
  const before = { snapshot: snapshot('آزمون', [question('q1', 'یک'), question('q2', 'دو')]), meta: {} };
  const after = { snapshot: snapshot('آزمون', [question('q2', 'دو'), question('q1', 'یک ویرایش‌شده')]), meta: {} };
  const diff = diffVersions(before, after);
  assert.equal(diff.counts.modified, 1);
  assert.equal(diff.counts.reordered, 2);
  assert.equal(diff.questions.modified[0].id, 'q1');
});

test('title, duration and bank metadata changes are reported as metadata', () => {
  const before = { snapshot: snapshot('آزمون اول', [question('q1', 'یک')], 20), meta: { title: 'آزمون اول', difficulty: 'آسان' } };
  const after = { snapshot: snapshot('آزمون دوم', [question('q1', 'یک')], 35), meta: { title: 'آزمون دوم', difficulty: 'دشوار' } };
  const diff = diffVersions(before, after);
  const fields = diff.meta.map((change) => change.field);
  assert.ok(fields.includes('title'));
  assert.ok(fields.includes('durationMinutes'));
  assert.ok(fields.includes('difficulty'));
  const duration = diff.meta.find((change) => change.field === 'durationMinutes');
  assert.deepEqual({ from: duration.from, to: duration.to }, { from: 20, to: 35 });
  // A field reported twice (snapshot and bank metadata) is reported once.
  assert.equal(fields.filter((field) => field === 'title').length, 1);
});

test('a long question text is shortened instead of dumping the whole snapshot', () => {
  const long = 'ا'.repeat(500);
  const before = { snapshot: snapshot('آزمون', []), meta: {} };
  const after = { snapshot: snapshot('آزمون', [question('q1', long)]), meta: {} };
  const diff = diffVersions(before, after);
  assert.equal(diff.questions.added[0].text.length <= 160, true);
});
