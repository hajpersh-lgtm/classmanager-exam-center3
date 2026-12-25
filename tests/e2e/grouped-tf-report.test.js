'use strict';
/*
 * End-to-end: the exam report breaks a grouped true/false question down
 * statement by statement, over the real HTTP API of the running stack.
 *
 * A teacher cannot act on a single accuracy number for a question made of
 * several statements: the useful figure is which statement the class got wrong.
 * Proved here against PostgreSQL and the routes the report screen calls:
 *
 *  - the report has one row per statement with its text and mark;
 *  - each statement carries its own participation, correct count and accuracy;
 *  - the question's own earned total is the sum of the statements, so a partly
 *    correct class still shows exactly which statement cost the marks.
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

test('the exam report breaks a grouped true/false question down statement by statement', async () => {
  const context = await H.createContext();
  try {
    const teacher = await H.teacherFixture(context, { email: `${H.unique('report.teacher')}@xdars.test` });
    const tf = await H.createQuestion(teacher, {
      type: 'tf',
      text: 'گزاره‌های زیر را درست یا نادرست مشخص کنید.',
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
      title: H.unique('آزمون گزارش چندعبارتی'),
      questions: [{ questionId: tf.id, points: 20 }]
    });
    context.track('exams', exam.id);
    expect(await H.publishExam(teacher, exam.id), 201, 'publish exam');
    const statements = expect(await teacher.session.get('/questions/' + tf.id), 200, 'read grouped question').statements;
    assert.equal(statements.length, 3, 'the grouped question keeps its three statements');

    const klass = await H.createClass(teacher, H.unique('کلاس گزارش'));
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
    // The second statement is answered wrong; the other two are right.
    const given = {};
    statements.forEach((statement, index) => {
      given[statement.id] = index === 1 ? true : statement.correct;
    });
    expect(
      await signedIn.session.put(`/student/attempts/${started.attempt.id}/answers/${tf.id}`, {
        answer: { statements: given }
      }),
      200,
      'answer grouped question'
    );
    expect(await signedIn.session.post(`/student/attempts/${started.attempt.id}/submit`, {}), 201, 'submit attempt');

    const report = expect(await teacher.session.get(`/exams/${exam.id}/report`), 200, 'exam report');
    const row = report.questions.find((question) => question.questionId === tf.id);
    assert.ok(row, 'the grouped question is in the report');
    assert.equal(row.type, 'tf');
    assert.equal(row.points, 20);
    assert.equal(row.answered, 1, 'the question was answered');
    assert.equal(row.statements.length, 3, 'one report row per statement');
    assert.deepEqual(row.statements.map((statement) => statement.text), statements.map((statement) => statement.text));
    assert.deepEqual(row.statements.map((statement) => statement.points), [8, 6, 6]);
    assert.deepEqual(row.statements.map((statement) => statement.answered), [1, 1, 1]);
    assert.deepEqual(row.statements.map((statement) => statement.correct), [1, 0, 1]);
    assert.deepEqual(row.statements.map((statement) => statement.accuracy), [100, 0, 100]);
    assert.equal(
      row.statements.reduce((sum, statement) => sum + statement.points, 0),
      row.points,
      'the statement marks add up to the question mark'
    );
    assert.equal(row.earnedTotal, 14, 'two of the three statements earned their marks');
    assert.equal(row.accuracy, 0, 'the question as a whole is not fully correct');
    assert.equal(
      row.statements.reduce((sum, statement) => sum + statement.earnedTotal, 0),
      row.earnedTotal,
      'the question total is the sum of its statements'
    );
  } finally {
    await H.cleanup(context);
    await H.closeContext(context);
  }
});

test('a grouped question whose statements can not be spread over the exam mark is refused', async () => {
  const context = await H.createContext();
  try {
    const teacher = await H.teacherFixture(context, { email: `${H.unique('report.teacher')}@xdars.test` });
    const tf = await H.createQuestion(teacher, {
      type: 'tf',
      text: 'شش گزاره با بارم یک‌چهارم.',
      points: 1.5,
      statements: [1, 2, 3, 4, 5, 6].map((n) => ({
        text: 'گزاره شماره ' + n + ' برای آزمون بارم.',
        correct: n % 2 === 1,
        points: 0.25
      }))
    });
    context.track('questions', tf.id);
    // Six statements need at least 1.5 marks. An exam mark of 0.5 can not carry
    // them, and the published snapshot would show statement marks that do not
    // add up to the question, so the attach itself is refused.
    const response = await teacher.session.post(`/workspaces/${teacher.workspaceId}/exams`, {
      title: H.unique('آزمون بارم ناکافی'),
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 30,
      type: 'graded',
      settings: {},
      questions: [{ questionId: tf.id, points: 0.5 }]
    });
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.match(JSON.stringify(response.body), /مجموع بارم گزاره‌ها/, 'the refusal names the statement marks');
  } finally {
    await H.cleanup(context);
    await H.closeContext(context);
  }
});
