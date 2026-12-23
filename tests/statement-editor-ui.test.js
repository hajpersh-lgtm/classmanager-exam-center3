'use strict';
/*
 * The grouped true/false editor, driven through the real question-bank form.
 *
 * This is a UI test, not a service test: it renders CM.teacherQuestionBank.openForm
 * (the modal a teacher actually uses), creates a grouped question with three
 * statements, saves it, reopens the saved question, edits one statement's text,
 * another one's answer and a third one's mark, saves again and reopens once more.
 * Every value is typed into the rendered controls and every edit is dispatched as
 * the real DOM event, so the round-trip pins the whole path — the form's own
 * validation, the payload it posts, and what the form shows when it reads the
 * question back.
 *
 * It also pins the exam-builder side: the builder opens the same editor with the
 * exam's own mark (alignToPoints), and the published snapshot keeps the statement
 * ids while re-spreading their marks over that mark.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The DOM shim first: it installs document/Node and loads util, jalali, schema
// and the DOM helpers. The harness then loads the rest of the core modules.
const shim = require('./support/content-admin-shim');
const { CM, setup } = require('./support/harness');
require(path.join(__dirname, '..', 'src', 'ui', 'taxonomy-fields.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'statement-editor.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'teacher-question-bank.js'));

const { findAll, settle } = shim;
const S = CM.schema;
const bank = CM.teacherQuestionBank;

/** A stand-in for the server: it stores the payload the form posted. */
function serverStub() {
  const rows = [];
  let counter = 0;
  return {
    rows: rows,
    get: async (requestPath) => {
      if (requestPath === '/taxonomy') return CM.taxonomy.catalog();
      const id = String(requestPath).split('/').pop();
      return rows.find((row) => row.id === id) || null;
    },
    post: async (requestPath, body) => {
      if (/\/questions$/.test(requestPath)) {
        counter += 1;
        const row = Object.assign({}, body, { id: 'srv-q-' + counter, publishStatus: 'draft', status: 'active' });
        rows.push(row);
        return row;
      }
      if (/\/publish$/.test(requestPath) || /\/unpublish$/.test(requestPath)) {
        const id = String(requestPath).split('/')[2];
        const row = rows.find((entry) => entry.id === id);
        if (row) row.publishStatus = /unpublish$/.test(requestPath) ? 'draft' : 'published';
        return row || { ok: true };
      }
      return { ok: true };
    },
    patch: async (requestPath, body) => {
      const id = String(requestPath).split('/').pop();
      const row = rows.find((entry) => entry.id === id);
      assert.ok(row, 'the patched question exists: ' + requestPath);
      Object.assign(row, body, { id: id });
      return row;
    }
  };
}

function mount(server) {
  setup();
  CM.serverCtx = { state: { client: server, workspaceId: 'ws-1' } };
}

function panel() {
  const overlays = findAll(document.body, (node) => node.classList.contains('modal-overlay'));
  assert.ok(overlays.length, 'a modal is open');
  return overlays[overlays.length - 1].children[0];
}

const buttonByText = (node, text) =>
  findAll(node, (child) => child.tagName === 'BUTTON' && child.textContent.indexOf(text) >= 0)[0];

const byAria = (node, label) =>
  findAll(node, (child) => child.getAttribute && child.getAttribute('aria-label') === label)[0];

function editor() {
  const found = findAll(panel(), (node) => node.classList.contains('statement-editor'));
  assert.ok(found.length, 'the statement editor is rendered');
  return found[found.length - 1];
}

function statementRows() {
  return findAll(editor(), (node) => node.classList.contains('statement-row'));
}

/** The three controls of one statement row, as the teacher sees them. */
function rowControls(row) {
  const inputs = findAll(row, (node) => node.tagName === 'INPUT');
  return {
    text: inputs.find((node) => node.getAttribute('type') !== 'number'),
    mark: inputs.find((node) => node.getAttribute('type') === 'number'),
    answer: findAll(row, (node) => node.tagName === 'SELECT')[0]
  };
}

function type(node, value) {
  node.value = value;
  node.dispatch('input');
}

function choose(node, value) {
  node.value = value;
  node.dispatch('change');
}

/** Picks grade and subject the way the form's own selects do. */
function classify(grade, subject) {
  const host = findAll(panel(), (node) => node.classList.contains('taxonomy-fields'))[0];
  const gradeSelect = byAria(host, 'پایه تحصیلی');
  choose(gradeSelect, grade);
  const subjectSelect = byAria(host, 'درس');
  choose(subjectSelect, subject);
}

async function save() {
  const button = buttonByText(panel(), 'ذخیره');
  assert.ok(button, 'the save button is in the modal');
  button.click();
  await settle();
  await settle();
}

// ------------------------------------------------------------ create and save
test('a three-statement question is built in the bank form, saved and read back', async () => {
  const server = serverStub();
  mount(server);

  await bank.openForm(null, () => {});
  await settle();

  // The teacher writes the instruction line and picks the classification.
  const text = findAll(panel(), (node) => node.tagName === 'TEXTAREA')[0];
  type(text, 'درستی یا نادرستی هر گزاره را مشخص کنید.');
  classify('هشتم', 'علوم تجربی');

  // Switching the type to درست/نادرست renders the statement editor; a plain
  // true/false question starts as one claim and is turned into a grouped one.
  const typeSelect = findAll(panel(), (node) => node.tagName === 'SELECT')[0];
  choose(typeSelect, 'tf');
  assert.equal(statementRows().length, 0, 'a new true/false question starts as one claim');
  buttonByText(editor(), 'ساخت سؤال چندعبارتی').click();
  assert.equal(statementRows().length, S.STATEMENT_LIMITS.min, 'the rule’s minimum number of statements is created');

  // The question's own mark is 2; the statements are re-spread over it.
  const points = findAll(panel(), (node) => node.tagName === 'INPUT')
    .find((node) => node.getAttribute('type') === 'number' && node.getAttribute('max') === '100');
  type(points, '2');
  points.dispatch('change');
  const spread = statementRows().map((row) => rowControls(row).mark.value);
  assert.equal(spread.reduce((sum, value) => sum + Number(value), 0), 2, 'the statements add up to the question mark');

  // Each statement gets its text, its own answer and its own mark.
  const wanted = [
    { text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', answer: 'true', mark: '0.5' },
    { text: 'یخ سنگین‌تر از آب است.', answer: 'false', mark: '1' },
    { text: 'زمین به دور خورشید می‌گردد.', answer: 'true', mark: '0.5' }
  ];
  statementRows().forEach((row, index) => {
    const controls = rowControls(row);
    assert.equal(controls.text.disabled, false, 'a statement’s text is editable');
    assert.equal(controls.mark.disabled, false, 'a statement’s mark is editable');
    assert.equal(controls.answer.disabled, false, 'a statement’s answer is editable');
    type(controls.text, wanted[index].text);
    choose(controls.answer, wanted[index].answer);
    type(controls.mark, wanted[index].mark);
  });

  await save();
  const refusals = findAll(panel(), (node) => node.classList.contains('notice-error')).map((node) => node.textContent);
  assert.equal(server.rows.length, 1, 'the form posted the question: ' + refusals.join(' | '));

  const saved = server.rows[0];
  assert.equal(saved.type, 'tf');
  assert.equal(saved.text, 'درستی یا نادرستی هر گزاره را مشخص کنید.');
  assert.equal(saved.grade, 'هشتم');
  assert.equal(saved.subject, 'علوم تجربی');
  assert.equal(saved.points, 2);
  assert.equal(saved.statements.length, 3);
  assert.deepEqual(saved.statements.map((row) => row.text), wanted.map((row) => row.text));
  assert.deepEqual(saved.statements.map((row) => row.correct), [true, false, true]);
  assert.deepEqual(saved.statements.map((row) => row.points), [0.5, 1, 0.5]);
  saved.statements.forEach((row) => assert.ok(row.id, 'every statement is saved with its own id'));
  assert.equal(new Set(saved.statements.map((row) => row.id)).size, 3, 'the ids are distinct');

  // ------------------------------------------------------------- reopen
  const ids = saved.statements.map((row) => row.id);
  await bank.openForm(saved, () => {});
  await settle();

  const reopened = statementRows();
  assert.equal(reopened.length, 3, 'the saved question opens with its three statements');
  reopened.forEach((row, index) => {
    const controls = rowControls(row);
    assert.equal(controls.text.value, wanted[index].text, 'statement text ' + (index + 1));
    assert.equal(controls.answer.value, wanted[index].answer, 'statement answer ' + (index + 1));
    assert.equal(Number(controls.mark.value), Number(wanted[index].mark), 'statement mark ' + (index + 1));
  });

  // -------------------------------------------------------------- edit
  // One statement's text, one statement's answer, two statements' marks.
  const editing = statementRows().map(rowControls);
  type(editing[0].text, 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.');
  choose(editing[2].answer, 'false');
  type(editing[1].mark, '0.75');
  type(editing[2].mark, '0.75');
  await save();
  assert.equal(server.rows.length, 1, 'the edit updated the same question instead of creating another one');

  const updated = server.rows[0];
  assert.deepEqual(updated.statements.map((row) => row.id), ids, 'no statement was renamed by the edit');
  assert.deepEqual(updated.statements.map((row) => row.text), [
    'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.',
    'یخ سنگین‌تر از آب است.',
    'زمین به دور خورشید می‌گردد.'
  ]);
  assert.deepEqual(updated.statements.map((row) => row.correct), [true, false, false]);
  assert.deepEqual(updated.statements.map((row) => row.points), [0.5, 0.75, 0.75]);
  // The statements that were not edited kept exactly what they had.
  assert.equal(updated.statements[0].correct, true);
  assert.equal(updated.statements[0].points, 0.5);
  assert.equal(updated.statements[1].text, 'یخ سنگین‌تر از آب است.');
  assert.equal(updated.points, 2);

  // ------------------------------------------------------ reopen the edit
  await bank.openForm(updated, () => {});
  await settle();
  const final = statementRows().map(rowControls);
  assert.equal(final.length, 3);
  assert.equal(final[0].text.value, 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.');
  assert.equal(final[1].text.value, 'یخ سنگین‌تر از آب است.');
  assert.equal(final[2].answer.value, 'false');
  assert.deepEqual(final.map((row) => Number(row.mark.value)), [0.5, 0.75, 0.75]);
  assert.equal(final.map((row) => Number(row.mark.value)).reduce((sum, value) => sum + value, 0), 2);
});

test('a statement list the rule refuses is stopped by the form before it is posted', async () => {
  const server = serverStub();
  mount(server);

  await bank.openForm(null, () => {});
  await settle();
  const text = findAll(panel(), (node) => node.tagName === 'TEXTAREA')[0];
  type(text, 'درستی یا نادرستی هر گزاره را مشخص کنید.');
  classify('هشتم', 'علوم تجربی');
  choose(findAll(panel(), (node) => node.tagName === 'SELECT')[0], 'tf');
  buttonByText(editor(), 'ساخت سؤال چندعبارتی').click();

  const rows = statementRows();
  type(rowControls(rows[0]).text, 'گزارهٔ یک.');
  choose(rowControls(rows[0]).answer, 'true');
  type(rowControls(rows[1]).text, 'گزارهٔ دو.');
  choose(rowControls(rows[1]).answer, 'false');
  // The third statement is left without a text: the shared rule refuses it.
  await save();
  assert.equal(server.rows.length, 0, 'an incomplete statement list never reaches the server');
  const notices = findAll(panel(), (node) => node.classList.contains('notice-error')).map((node) => node.textContent);
  assert.ok(notices.some((message) => /متن داشته باشد/.test(message)), JSON.stringify(notices));
});

// ------------------------------------------------------------- exam builder
test('the exam builder opens the same editor and re-spreads the marks over the exam mark', () => {
  // Exactly the call teacher-exams.js makes for a grouped question it took from
  // the bank: the exam states its own mark, so the statements are spread over it
  // the moment the editor opens.
  const stored = [
    { id: 'stmt-a', text: 'الف', correct: true, points: 0.5 },
    { id: 'stmt-b', text: 'ب', correct: false, points: 1 },
    { id: 'stmt-c', text: 'ج', correct: true, points: 0.5 }
  ];
  const editorInstance = CM.statementEditor.create({ statements: stored, points: 4, alignToPoints: true });
  const values = editorInstance.values();
  assert.deepEqual(values.map((row) => row.id), ['stmt-a', 'stmt-b', 'stmt-c'], 'the ids survive the exam’s own mark');
  assert.equal(values.reduce((sum, row) => sum + row.points, 0), 4, 'the statements add up to the exam mark');
  assert.deepEqual(values.map((row) => row.points), [1, 2, 1], 'the teacher’s proportion survives');

  // The published snapshot keeps the same statements under the same ids.
  const question = {
    id: 'bank-1',
    type: 'tf',
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    points: 2,
    grade: 'هشتم',
    subject: 'علوم',
    statements: stored
  };
  const snapshot = S.snapshotFromBankQuestion(question, 4);
  assert.deepEqual(snapshot.statements.map((row) => row.id), ['stmt-a', 'stmt-b', 'stmt-c']);
  assert.equal(snapshot.points, 4);
  assert.equal(snapshot.statements.reduce((sum, row) => sum + row.points, 0), 4);

  // A fully correct answer earns the exam’s mark, statement by statement.
  const answers = { statements: {} };
  snapshot.statements.forEach((row) => {
    answers.statements[row.id] = row.correct;
  });
  const graded = CM.grading.gradeAnswer(snapshot, answers, {});
  assert.equal(graded.earned, 4);
  assert.equal(graded.isCorrect, true);
  assert.deepEqual(graded.statements.map((row) => row.id), ['stmt-a', 'stmt-b', 'stmt-c']);
});
