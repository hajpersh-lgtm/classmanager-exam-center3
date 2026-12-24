'use strict';
/*
 * End-to-end: what a grouped true/false result releases, and what it keeps back.
 *
 * A grouped question is graded statement by statement, so its released result
 * carries a row per statement with the student's own answer, the verdict and the
 * mark it earned. That is what the student is meant to see after release — and
 * it is exactly where the answer key must not slip out: the statement's own
 * `correct` value, and the question's `correctAnswer`, stay private while the
 * exam's `releaseAnswers` setting is off. The same key must never travel in the
 * attempt the student sits.
 *
 * Proved here against the running API, over the routes the two screens call.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const H = require('./helpers');

function expect(response, status, label) {
  assert.equal(
    response.status,
    status,
    `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body)}`
  );
  return response.body;
}

/** Every key name that appears anywhere in a payload, so a leaked field is named. */
function keyNames(value, found = new Set()) {
  if (Array.isArray(value)) {
    value.forEach((row) => keyNames(row, found));
    return found;
  }
  if (value && typeof value === 'object') {
    Object.keys(value).forEach((key) => {
      found.add(key);
      keyNames(value[key], found);
    });
  }
  return found;
}

test('a grouped result releases the statements but never the answer key', async () => {
  const context = await H.createContext();
  try {
    const teacher = await H.teacherFixture(context, { email: `${H.unique('release.teacher')}@xdars.test` });
    const tf = await H.createQuestion(teacher, {
      type: 'tf',
      text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
      // The question carries the whole 20-point total publishing requires, and
      // its statements share it in whole quarters (8 + 6 + 6).
      points: 20,
      statements: [
        { text: 'آب در فشار معمولی در ۱۰۰ درجه می‌جوشد.', correct: true, points: 8 },
        { text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 6 },
        { text: 'یخ حالت جامد آب است.', correct: true, points: 6 }
      ]
    });
    context.track('questions', tf.id);
    const exam = await H.createExam(teacher, {
      title: H.unique('آزمون کلید محرمانه چندعبارتی'),
      settings: { releaseAnswers: false },
      questions: [{ questionId: tf.id, points: 20 }]
    });
    context.track('exams', exam.id);
    expect(await H.publishExam(teacher, exam.id), 201, 'publish exam');

    const klass = await H.createClass(teacher, H.unique('کلاس انتشار'));
    context.track('classes', klass.id);
    const student = await H.createStudent(context, teacher, { classId: klass.id });
    const assignment = await H.createAssignment(teacher, { examId: exam.id, classId: klass.id });
    context.track('assignments', assignment.id);

    const signedIn = await H.loginStudent(student.nationalCode, student.password);
    expect(signedIn.response, 201, 'student login');
    const started = expect(
      await signedIn.session.post(`/student/assignments/${assignment.id}/start`, {}),
      201,
      'start attempt'
    );
    const attemptId = started.attempt.id;

    // The sheet the student sits carries the statements and their marks, never
    // their answers.
    const asked = started.attempt.exam.questions[0];
    assert.equal(asked.statements.length, 3, 'the attempt delivers every statement');
    for (const statement of asked.statements) {
      assert.deepEqual(
        Object.keys(statement).sort(),
        ['id', 'order', 'points', 'text'],
        'a statement on the attempt carries no answer'
      );
    }
    assert.equal(JSON.stringify(asked).includes('"correct"'), false, 'no key travels with the attempt');

    // One statement right, one wrong, one blank.
    const given = {};
    given[asked.statements[0].id] = true;
    given[asked.statements[1].id] = true;
    expect(
      await signedIn.session.put(`/student/attempts/${attemptId}/answers/${tf.id}`, {
        answer: { statements: given }
      }),
      200,
      'answer grouped question'
    );
    expect(await signedIn.session.post(`/student/attempts/${attemptId}/submit`, {}), 201, 'submit attempt');

    // Before release the student is told nothing about the marks or the key.
    const pending = expect(
      await signedIn.session.get(`/student/attempts/${attemptId}/result`),
      200,
      'result before release'
    );
    assert.equal(pending.released, false, 'an unreleased result stays closed');
    assert.equal(pending.answers, undefined, 'no answer rows before release');
    assert.equal(pending.score, undefined, 'no score before release');

    expect(await teacher.session.post(`/submissions/${attemptId}/finalize`, {}), 201, 'finalize');
    expect(await teacher.session.post(`/submissions/${attemptId}/release`, {}), 201, 'release');

    const released = expect(
      await signedIn.session.get(`/student/attempts/${attemptId}/result`),
      200,
      'result after release'
    );
    assert.equal(released.released, true, 'the result is released');
    const answer = released.result.answers[0];
    assert.equal(answer.correctAnswer, undefined, 'releaseAnswers=false keeps the question key private');
    assert.equal(keyNames(released.result).has('correct'), false, 'no statement key is released either');

    // The statement rows are the readable part of the result: what the student
    // answered, whether it was right, and the mark it earned on its own.
    assert.equal(answer.statements.length, 3, 'one released row per statement');
    assert.deepEqual(answer.statements.map((row) => row.answer), [true, true, null]);
    assert.deepEqual(answer.statements.map((row) => row.isCorrect), [true, false, false]);
    assert.deepEqual(answer.statements.map((row) => row.earned), [8, 0, 0]);
    assert.equal(
      answer.statements.reduce((sum, row) => sum + row.earned, 0),
      answer.earned,
      'the question mark is the sum of its statements'
    );
  } finally {
    await H.cleanup(context);
    await H.closeContext(context);
  }
});
