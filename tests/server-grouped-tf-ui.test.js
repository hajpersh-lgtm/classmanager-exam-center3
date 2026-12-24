'use strict';
/*
 * Server mode: a grouped true/false question on the two screens that read it.
 *
 * The offline screens already have their own tests; this file drives the
 * server-mode modules against a fake API client, because those are the screens a
 * teacher and a student actually see when the app runs on the backend:
 *
 *  - the student's released result sheet (src/ui/server.js), which must name
 *    every statement with the answer given, the verdict and the mark it earned;
 *  - the teacher's «نتایج و تصحیح» report (src/ui/server-teacher.js), which must
 *    carry one row per statement with its own participation and accuracy.
 *
 * Both are rendered from the server's own payload shape, so what must not appear
 * is as important as what must: the student's sheet shows the answer key only
 * when the released payload carries one (`releaseAnswers`), and the teacher's
 * report carries a rate, never a key.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
// The harness loads the core modules the server-mode screens call into
// (teacher defaults, schema, util); the shim installed the DOM globals first.
const { CM } = require('./support/harness');
const { findAll } = shim;
const U = CM.util;

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'core', 'paged-list.js'));
require(path.join(root, 'src', 'ui', 'auth-screen.js'));
require(path.join(root, 'src', 'ui', 'server.js'));
require(path.join(root, 'src', 'ui', 'server-teacher.js'));

const STATEMENT_TEXTS = [
  'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.',
  'یخ سنگین‌تر از آب است.',
  'زمین به دور خورشید می‌گردد.'
];
const QUESTION_TEXT = 'درستی یا نادرستی هر گزاره را مشخص کنید.';

function studentSession() {
  return {
    kind: 'student',
    student: { id: 'st-1', fullName: 'مریم کریمی' },
    enrollments: [{ workspaceId: 'ws-1', workspaceName: 'کلاس علوم', status: 'active' }],
    csrfToken: 'csrf-test'
  };
}

/**
 * The released result of one grouped answer, exactly as the API shapes it: the
 * first statement right, the second wrong, the third left blank. `extra` adds
 * the fields the exam's release settings decide (the answer key, the note).
 */
function releasedResult(extra) {
  const statements = [
    { id: 's-1', text: STATEMENT_TEXTS[0], points: 0.5, answer: true, isCorrect: true, earned: 0.5 },
    { id: 's-2', text: STATEMENT_TEXTS[1], points: 0.5, answer: true, isCorrect: false, earned: 0 },
    { id: 's-3', text: STATEMENT_TEXTS[2], points: 0.5, answer: null, isCorrect: false, earned: 0 }
  ];
  return {
    released: true,
    result: {
      attemptId: 'att-1',
      examTitle: 'آزمون علوم',
      score: 0.5,
      total: 1.5,
      percentage: 33.3,
      answers: [
        Object.assign(
          {
            questionId: 'q-1',
            text: QUESTION_TEXT,
            type: 'tf',
            points: 1.5,
            answer: { statements: { 's-1': true, 's-2': true } },
            answerText: STATEMENT_TEXTS[0] + ' ← درست؛ ' + STATEMENT_TEXTS[1] + ' ← درست؛ ' + STATEMENT_TEXTS[2] + ' ← —',
            earned: 0.5,
            autoEarned: 0.5,
            isCorrect: false,
            requiresManual: false,
            teacherScore: null,
            statements: statements,
            feedback: ''
          },
          extra || {}
        )
      ]
    }
  };
}

/** Signs a student in against a fake API and opens the released result sheet. */
async function openStudentResult(result) {
  const app = globalThis.document.getElementById('app');
  app.textContent = '';
  // A sheet left open by the previous test is not part of this one's state.
  globalThis.document.body.children.length = 0;
  // The student panel re-renders inside the `.page` node it just drew, so the
  // fake host needs the one lookup server.js performs on it.
  app.querySelector = (selector) => {
    const name = String(selector).replace(/^\./, '');
    return findAll(app, (node) => node.classList.contains(name))[0] || null;
  };
  const client = {
    on() {},
    setCsrf() {},
    health: async () => true,
    get: async (requestPath) => {
      const pathOnly = String(requestPath).split('?')[0];
      if (pathOnly === '/auth/me') return studentSession();
      if (pathOnly === '/student/titles') return null;
      if (pathOnly === '/student/assignments') {
        return [
          {
            workspaceId: 'ws-1',
            examTitle: 'آزمون علوم',
            duration: 30,
            dueAt: null,
            attemptId: 'att-1',
            attemptStatus: 'graded',
            released: true,
            canStart: false,
            canResume: false,
            closed: true
          }
        ];
      }
      if (pathOnly === '/student/attempts/att-1/result') return result;
      throw new Error('unexpected request: ' + requestPath);
    },
    post: async (requestPath) => {
      throw new Error('unexpected POST ' + requestPath);
    }
  };
  CM.api = { createClient: () => client };
  await CM.server.start({});

  const buttons = findAll(app, (node) => node.tagName === 'BUTTON' && node.textContent.trim() === 'نتیجه');
  assert.equal(buttons.length, 1, 'the released attempt offers its result button');
  buttons[0].click();
  await shim.settle();
  await shim.settle();

  const overlays = findAll(globalThis.document.body, (node) => node.classList.contains('modal-overlay'));
  assert.equal(overlays.length, 1, 'the result sheet opened');
  return overlays[0];
}

function textOf(node) {
  return String((node && node.textContent) || '');
}

// ------------------------------------------------- student result (server mode)

test('the released result names every statement with its answer, verdict and mark', async () => {
  const modal = await openStudentResult(releasedResult());

  const rows = findAll(modal, (node) => node.classList.contains('result-statement'));
  assert.equal(rows.length, 3, 'one row per statement');
  const texts = rows.map(textOf);
  STATEMENT_TEXTS.forEach((statement, index) => {
    assert.ok(texts[index].includes(statement), 'row ' + (index + 1) + ' names its own statement');
  });

  assert.match(texts[0], /پاسخ شما: درست/, 'the first statement was answered true');
  assert.match(texts[0], /وضعیت: درست/, 'and it was right');
  assert.match(texts[0], /نمره: ۰٫۵ از ۰٫۵/);

  assert.match(texts[1], /پاسخ شما: درست/, 'the second statement was answered true');
  assert.match(texts[1], /وضعیت: نادرست/, 'and it was wrong');
  assert.match(texts[1], /نمره: ۰ از ۰٫۵/);

  assert.match(texts[2], /پاسخ شما: بدون پاسخ/, 'the third statement was left blank');
  assert.match(texts[2], /وضعیت: بدون داوری/, 'a blank statement has no verdict to report');
  assert.match(texts[2], /نمره: ۰ از ۰٫۵/);
});

test('the released result shows no answer key when the payload carries none', async () => {
  const modal = await openStudentResult(releasedResult());
  assert.equal(textOf(modal).includes('پاسخ صحیح'), false, 'releaseAnswers=false leaks no key');
});

test('the released result still shows the key when the exam releases it', async () => {
  const modal = await openStudentResult(
    releasedResult({
      correctAnswer:
        STATEMENT_TEXTS[0] + ' ← درست؛ ' + STATEMENT_TEXTS[1] + ' ← نادرست؛ ' + STATEMENT_TEXTS[2] + ' ← درست'
    })
  );
  assert.match(textOf(modal), /پاسخ صحیح: آب در فشار معمولی/, 'a released key is shown');
});

// ------------------------------------------------ teacher report (server mode)

function pagedEnvelope(items, requestPath) {
  const query = new URL('http://test' + requestPath).searchParams;
  return {
    items: items,
    total: items.length,
    page: Number(query.get('page') || 1),
    pageSize: Number(query.get('pageSize') || 25),
    totalPages: 1
  };
}

/** The report payload the API returns for one grouped question answered once. */
function examReport() {
  return {
    examId: 'ex-1',
    attempts: 1,
    graded: 1,
    pendingManual: 0,
    average: 0.5,
    maxScore: 1.5,
    mostMissed: [],
    mostCorrect: [],
    questions: [
      {
        questionId: 'q-1',
        text: QUESTION_TEXT,
        type: 'tf',
        points: 1.5,
        answered: 1,
        earnedTotal: 0.5,
        accuracy: 0,
        statements: [
          { id: 's-1', text: STATEMENT_TEXTS[0], points: 0.5, answered: 1, correct: 1, accuracy: 100, earnedTotal: 0.5 },
          { id: 's-2', text: STATEMENT_TEXTS[1], points: 0.5, answered: 1, correct: 0, accuracy: 0, earnedTotal: 0 },
          { id: 's-3', text: STATEMENT_TEXTS[2], points: 0.5, answered: 0, correct: 0, accuracy: null, earnedTotal: 0 }
        ]
      }
    ]
  };
}

/** Renders the teacher's report view against a fake API client. */
async function renderGradingReport(report) {
  const exams = [{ id: 'ex-1', title: 'آزمون علوم', status: 'published', grade: 'ششم', attemptCount: 1 }];
  const sheets = [
    {
      attemptId: 'att-1',
      studentName: 'مریم کریمی',
      studentCode: '۱۲۳۴۵۶۷۸۹۰',
      gradingStatus: 'graded',
      score: 0.5,
      total: 1.5,
      released: true,
      submittedAt: '2026-01-01T00:00:00.000Z'
    }
  ];
  const client = {
    get: async (requestPath) => {
      const pathOnly = String(requestPath).split('?')[0];
      if (pathOnly === '/workspaces/ws-1/exams') return pagedEnvelope(exams, requestPath);
      if (pathOnly === '/exams/ex-1/submissions') return pagedEnvelope(sheets, requestPath);
      if (pathOnly === '/exams/ex-1/report') return report;
      throw new Error('unexpected request: ' + requestPath);
    },
    post: async (requestPath) => {
      throw new Error('unexpected POST ' + requestPath);
    },
    patch: async (requestPath) => {
      throw new Error('unexpected PATCH ' + requestPath);
    },
    del: async (requestPath) => {
      throw new Error('unexpected DELETE ' + requestPath);
    }
  };
  const app = shim.renderHost();
  CM.serverCtx = {
    state: {
      view: 'grading',
      client: client,
      workspaceId: 'ws-1',
      workspace: { name: 'فضای آزمایشی', role: 'teacher' },
      session: { user: { name: 'معلم' }, profile: { grade: 'ششم' } }
    },
    app: () => app,
    setView(node, children) {
      node.children = [];
      node._text = '';
      const append = (child) => {
        if (child == null || child === false) return;
        if (Array.isArray(child)) child.forEach(append);
        else if (child && child.tagName) node.appendChild(child);
      };
      append(children);
    },
    errorBox: (message) => CM.dom.h('div', { class: 'error-box', text: message }),
    pageHead: (title, subtitle, actions) => CM.dom.pageHead(title, subtitle, actions),
    renderTeacher: () => {},
    logout: () => {}
  };
  await CM.serverTeacher.render('grading');
  return app;
}

test('the teacher report carries one row per statement with its own rate and mark', async () => {
  const app = await renderGradingReport(examReport());
  const text = textOf(app);

  assert.match(text, /گزاره‌های پرسش‌های چندعبارتی/, 'the report has a statement section');
  assert.ok(text.includes(QUESTION_TEXT), 'each statement row names the question it belongs to');
  STATEMENT_TEXTS.forEach((statement, index) => {
    assert.ok(
      text.includes(U.faNum(index + 1) + '. ' + statement),
      'statement ' + (index + 1) + ' is listed with its own number'
    );
  });

  assert.match(text, /۱۰۰٪ دقت/, 'the statement the class got right reads 100%');
  assert.match(text, /۰٪ دقت/, 'the statement the class got wrong reads 0%');
  assert.match(text, /بدون پاسخ/, 'a statement nobody answered has no rate, not 0%');
  assert.match(text, /۰٫۵ از ۰٫۵/, 'the statement mark is shown against its own mark');
  assert.match(text, /۰ از ۰٫۵/, 'a statement nobody earned shows a zero against its mark');
  assert.equal(text.includes('پاسخ صحیح'), false, 'the report carries the answer rate, never the answer key');
});
