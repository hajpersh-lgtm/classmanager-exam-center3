"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_test_1 = __importDefault(require("node:test"));
const strict_1 = __importDefault(require("node:assert/strict"));
const helpers_1 = require("./helpers");
/**
 * Integration suite against a real PostgreSQL database (DATABASE_URL_TEST).
 * Nothing here is mocked: every request goes through the HTTP API and the
 * assertions read what the database actually stored.
 */
(0, node_test_1.default)('ClassManager Exam Center API — integration', async (t) => {
    await (0, helpers_1.prepareDatabase)();
    const ctx = await (0, helpers_1.startApp)();
    t.after(async () => {
        await ctx.app.close();
    });
    const state = {};
    await t.test('teacher registration creates a workspace and a session', async () => {
        const res = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/register', {
            name: 'Teacher One',
            email: (0, helpers_1.uniqueEmail)('owner'),
            password: 'Secret12345',
            workspaceName: 'Workspace One'
        });
        strict_1.default.equal(res.status, 201);
        strict_1.default.ok(res.body.accessToken);
        strict_1.default.ok(res.body.refreshToken);
        strict_1.default.ok(res.body.workspace.id);
        state.teacher = res.body;
        state.workspaceId = res.body.workspace.id;
        state.slug = res.body.workspace.slug;
    });
    await t.test('login failures are generic and never enumerate accounts', async () => {
        const res = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/login', { email: state.teacher.user.email, password: 'wrong-password' });
        strict_1.default.equal(res.status, 401);
        strict_1.default.match(res.body.error.message, /نادرست/);
        const unknown = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/login', { email: 'nobody@example.com', password: 'whatever' });
        strict_1.default.equal(unknown.status, 401);
        strict_1.default.equal(unknown.body.error.message, res.body.error.message);
    });
    await t.test('refresh tokens rotate and a reused token revokes the family', async () => {
        const login = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/login', { email: state.teacher.user.email, password: 'Secret12345' });
        strict_1.default.equal(login.status, 201);
        const rotated = await (0, helpers_1.api)(ctx, 'POST', '/auth/refresh', { refreshToken: login.body.refreshToken });
        strict_1.default.equal(rotated.status, 201);
        strict_1.default.notEqual(rotated.body.refreshToken, login.body.refreshToken);
        const reused = await (0, helpers_1.api)(ctx, 'POST', '/auth/refresh', { refreshToken: login.body.refreshToken });
        strict_1.default.equal(reused.status, 401);
        const afterFamilyKill = await (0, helpers_1.api)(ctx, 'POST', '/auth/refresh', { refreshToken: rotated.body.refreshToken });
        strict_1.default.equal(afterFamilyKill.status, 401, 'reuse detection must revoke the whole family');
    });
    await t.test('logout revokes the access token', async () => {
        const login = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/login', { email: state.teacher.user.email, password: 'Secret12345' });
        const me = await (0, helpers_1.api)(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
        strict_1.default.equal(me.status, 200);
        await (0, helpers_1.api)(ctx, 'POST', '/auth/logout', {}, login.body.accessToken);
        const after = await (0, helpers_1.api)(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
        strict_1.default.equal(after.status, 401);
    });
    await t.test('login attempts are rate limited', async () => {
        const email = (0, helpers_1.uniqueEmail)('bruteforce');
        let limited = false;
        for (let i = 0; i < 12; i += 1) {
            const res = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/login', { email, password: 'bad-password' });
            if (res.status === 429) {
                limited = true;
                break;
            }
        }
        strict_1.default.equal(limited, true);
    });
    await t.test('workspace, class and student creation', async () => {
        const cls = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/classes`, { name: 'Class A' }, state.teacher.accessToken);
        strict_1.default.equal(cls.status, 201);
        state.classA = cls.body;
        const clsB = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/classes`, { name: 'Class B' }, state.teacher.accessToken);
        state.classB = clsB.body;
        const student = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/students`, { fullName: 'Student One', classId: cls.body.id }, state.teacher.accessToken);
        strict_1.default.equal(student.status, 201);
        strict_1.default.ok(student.body.pin, 'a teacher-issued PIN is returned once');
        state.student = student.body;
        const studentB = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/students`, { fullName: 'Student Two', classId: clsB.body.id }, state.teacher.accessToken);
        state.studentB = studentB.body;
        const dupCode = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/students`, { fullName: 'Duplicate', code: student.body.code }, state.teacher.accessToken);
        strict_1.default.equal(dupCode.status, 409, 'student codes are unique inside the workspace');
    });
    await t.test('student login verifies the workspace, code and PIN', async () => {
        const bad = await (0, helpers_1.api)(ctx, 'POST', '/auth/student/login', { workspace: state.slug, code: state.student.code, pin: '000000' });
        strict_1.default.equal(bad.status, 401);
        const ok = await (0, helpers_1.api)(ctx, 'POST', '/auth/student/login', { workspace: state.slug, code: state.student.code, pin: state.student.pin });
        strict_1.default.equal(ok.status, 201);
        strict_1.default.ok(ok.body.student.id);
        state.studentToken = ok.body.accessToken;
        const me = await (0, helpers_1.api)(ctx, 'GET', '/auth/me', undefined, state.studentToken);
        strict_1.default.equal(me.status, 200);
        strict_1.default.equal(me.body.kind, 'student');
    });
    await t.test('teacher accounts cannot be created without a strong password', async () => {
        const res = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/register', {
            name: 'Weak',
            email: (0, helpers_1.uniqueEmail)('weak'),
            password: 'short',
            workspaceName: 'Weak WS'
        });
        strict_1.default.equal(res.status, 400);
    });
    await t.test('cross-workspace access is refused even with valid ids', async () => {
        const other = await (0, helpers_1.api)(ctx, 'POST', '/auth/teacher/register', {
            name: 'Teacher Two',
            email: (0, helpers_1.uniqueEmail)('other'),
            password: 'Secret12345',
            workspaceName: 'Workspace Two'
        });
        state.other = other.body;
        const peek = await (0, helpers_1.api)(ctx, 'GET', `/workspaces/${state.workspaceId}/classes`, undefined, other.body.accessToken);
        strict_1.default.equal(peek.status, 403);
        const peekStudents = await (0, helpers_1.api)(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, other.body.accessToken);
        strict_1.default.equal(peekStudents.status, 403);
        const own = await (0, helpers_1.api)(ctx, 'GET', '/workspaces', undefined, other.body.accessToken);
        strict_1.default.equal(own.body.length, 1);
        strict_1.default.notEqual(own.body[0].id, state.workspaceId);
    });
    await t.test('question bank and exam publishing build an immutable snapshot', async () => {
        const mcq = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
            type: 'mcq',
            text: '2 + 2 = ?',
            options: ['3', '4'],
            correct: 1,
            points: 2,
            explanation: 'basic arithmetic'
        }, state.teacher.accessToken);
        strict_1.default.equal(mcq.status, 201);
        state.question = mcq.body;
        const invalid = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, { type: 'mcq', text: 'bad', options: ['a'], correct: 0 }, state.teacher.accessToken);
        strict_1.default.equal(invalid.status, 422);
        const exam = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
            title: 'Snapshot Exam',
            durationMinutes: 30,
            questions: [{ questionId: mcq.body.id, points: 2 }]
        }, state.teacher.accessToken);
        strict_1.default.equal(exam.status, 201);
        state.exam = exam.body;
        const published = await (0, helpers_1.api)(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
        strict_1.default.equal(published.status, 201);
        strict_1.default.equal(published.body.status, 'published');
        const assign = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
            examId: exam.body.id,
            classId: state.classA.id
        }, state.teacher.accessToken);
        strict_1.default.equal(assign.status, 201);
        state.assignment = assign.body;
    });
    await t.test('student snapshot never contains answer keys or explanations', async () => {
        const list = await (0, helpers_1.api)(ctx, 'GET', '/student/assignments', undefined, state.studentToken);
        strict_1.default.equal(list.status, 200);
        strict_1.default.equal(list.body.length, 1);
        const start = await (0, helpers_1.api)(ctx, 'POST', `/student/assignments/${state.assignment.id}/start`, {}, state.studentToken);
        strict_1.default.equal(start.status, 201);
        state.attempt = start.body.attempt;
        const raw = JSON.stringify(state.attempt);
        for (const secret of ['correct', 'correctIndexes', 'acceptedAnswers', 'numericAnswer', 'explanation', 'tolerance']) {
            strict_1.default.equal(raw.includes(`"${secret}"`), false, `student payload leaked ${secret}`);
        }
        strict_1.default.equal(state.attempt.exam.questions[0].text, '2 + 2 = ?');
    });
    await t.test('resume returns the same server-side attempt', async () => {
        const resumed = await (0, helpers_1.api)(ctx, 'POST', `/student/assignments/${state.assignment.id}/start`, {}, state.studentToken);
        strict_1.default.equal(resumed.status, 201);
        strict_1.default.equal(resumed.body.resumed, true);
        strict_1.default.equal(resumed.body.attempt.id, state.attempt.id);
        const again = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${state.attempt.id}`, undefined, state.studentToken);
        strict_1.default.equal(again.body.id, state.attempt.id);
        strict_1.default.ok(again.body.remainingSeconds > 0 && again.body.remainingSeconds <= 30 * 60);
    });
    await t.test('a student cannot read or answer another student’s attempt', async () => {
        const otherLogin = await (0, helpers_1.api)(ctx, 'POST', '/auth/student/login', { workspace: state.slug, code: state.studentB.code, pin: state.studentB.pin });
        state.studentBToken = otherLogin.body.accessToken;
        const read = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${state.attempt.id}`, undefined, state.studentBToken);
        strict_1.default.equal(read.status, 403);
        const write = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/${state.question.id}`, { answer: 1 }, state.studentBToken);
        strict_1.default.equal(write.status, 403);
    });
    await t.test('assignments for another class are not visible and cannot be started', async () => {
        const list = await (0, helpers_1.api)(ctx, 'GET', '/student/assignments', undefined, state.studentBToken);
        strict_1.default.equal(list.body.length, 0);
        const start = await (0, helpers_1.api)(ctx, 'POST', `/student/assignments/${state.assignment.id}/start`, {}, state.studentBToken);
        strict_1.default.equal(start.status, 403);
    });
    await t.test('answers are validated against the question snapshot', async () => {
        const bad = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/${state.question.id}`, { answer: 99 }, state.studentToken);
        strict_1.default.equal(bad.status, 422);
        const good = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/${state.question.id}`, { answer: 1 }, state.studentToken);
        strict_1.default.equal(good.status, 200);
        const unknownQuestion = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/00000000-0000-0000-0000-000000000000`, { answer: 1 }, state.studentToken);
        strict_1.default.equal(unknownQuestion.status, 422);
    });
    await t.test('submission is server-graded and idempotent', async () => {
        const submitted = await (0, helpers_1.api)(ctx, 'POST', `/student/attempts/${state.attempt.id}/submit`, { score: 999 }, state.studentToken);
        strict_1.default.equal(submitted.status, 201);
        strict_1.default.equal(submitted.body.status, 'graded');
        const duplicate = await (0, helpers_1.api)(ctx, 'POST', `/student/attempts/${state.attempt.id}/submit`, {}, state.studentToken);
        strict_1.default.equal(duplicate.body.duplicate, true);
        const record = await ctx.dataSource.query('SELECT total, max_score, status FROM grading_records WHERE attempt_id = $1', [state.attempt.id]);
        strict_1.default.equal(Number(record[0].total), 2, 'client-supplied score is ignored');
        strict_1.default.equal(Number(record[0].max_score), 2);
    });
    await t.test('results stay hidden until a teacher releases them', async () => {
        const before = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
        strict_1.default.equal(before.body.released, false);
        strict_1.default.equal(before.body.score, undefined);
        const subs = await (0, helpers_1.api)(ctx, 'GET', `/exams/${state.exam.id}/submissions`, undefined, state.teacher.accessToken);
        strict_1.default.equal(subs.status, 200);
        strict_1.default.equal(subs.body[0].score, 2);
        const finalize = await (0, helpers_1.api)(ctx, 'POST', `/submissions/${state.attempt.id}/finalize`, {}, state.teacher.accessToken);
        strict_1.default.equal(finalize.status, 201);
        const release = await (0, helpers_1.api)(ctx, 'POST', `/submissions/${state.attempt.id}/release`, {}, state.teacher.accessToken);
        strict_1.default.equal(release.body.released, true);
        const after = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
        strict_1.default.equal(after.body.released, true);
        strict_1.default.equal(after.body.result.score, 2);
        strict_1.default.equal(after.body.result.answers[0].correctAnswer, '4');
    });
    await t.test('a teacher from another workspace cannot grade or release', async () => {
        const subs = await (0, helpers_1.api)(ctx, 'GET', `/exams/${state.exam.id}/submissions`, undefined, state.other.accessToken);
        strict_1.default.equal(subs.status, 403);
        const release = await (0, helpers_1.api)(ctx, 'POST', `/submissions/${state.attempt.id}/release`, {}, state.other.accessToken);
        strict_1.default.equal(release.status, 403);
    });
    await t.test('all eight question types validate and grade server-side', async () => {
        const make = async (body) => (await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, body, state.teacher.accessToken)).body;
        const questions = [
            await make({ type: 'mcq', text: 'mcq', options: ['a', 'b'], correct: 1, points: 1 }),
            await make({ type: 'multi', text: 'multi', options: ['a', 'b', 'c'], correctIndexes: [0, 2], points: 2 }),
            await make({ type: 'tf', text: 'tf', correct: true, points: 1 }),
            await make({ type: 'essay', text: 'essay', points: 4 }),
            await make({ type: 'fill', text: 'fill', acceptedAnswers: ['تهران'], points: 1 }),
            await make({ type: 'matching', text: 'matching', points: 2, pairs: [{ left: 'A', right: '1' }, { left: 'B', right: '2' }] }),
            await make({ type: 'numeric', text: 'numeric', numericAnswer: 10, tolerance: 0.5, points: 1 }),
            await make({ type: 'short', text: 'short', acceptedAnswers: ['پایتخت'], points: 1 })
        ];
        const points = [1, 2, 1, 4, 1, 2, 1, 1];
        const exam = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
            title: 'All Types',
            durationMinutes: 60,
            questions: questions.map((q, index) => ({ questionId: q.id, points: points[index] }))
        }, state.teacher.accessToken);
        await (0, helpers_1.api)(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
        const assignment = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
            examId: exam.body.id,
            classId: state.classA.id
        }, state.teacher.accessToken);
        const start = await (0, helpers_1.api)(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, state.studentToken);
        strict_1.default.equal(start.status, 201, JSON.stringify(start.body));
        const attemptId = start.body.attempt.id;
        const snapshotQuestions = start.body.attempt.exam.questions;
        const matchingQuestion = snapshotQuestions.find((q) => q.type === 'matching');
        const pairId = matchingQuestion.pairs[0].id;
        const answers = {
            mcq: 1,
            multi: [2, 0],
            tf: true,
            essay: 'متن تشریحی',
            fill: 'تهران',
            matching: { [pairId]: pairId },
            numeric: '10.4',
            short: 'پایتخت'
        };
        for (const question of snapshotQuestions) {
            const res = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${question.id}`, { answer: answers[question.type] }, state.studentToken);
            strict_1.default.equal(res.status, 200, `${question.type} rejected: ${JSON.stringify(res.body)}`);
        }
        const invalidCases = [
            ['multi', 'not-an-array'],
            ['tf', 'true'],
            ['matching', { bogus: 'x' }],
            ['numeric', 'abc'],
            ['essay', { not: 'text' }],
            ['short', 12]
        ];
        for (const [type, value] of invalidCases) {
            const question = snapshotQuestions.find((q) => q.type === type);
            const res = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${question.id}`, { answer: value }, state.studentToken);
            strict_1.default.equal(res.status, 422, `${type} should reject ${JSON.stringify(value)}`);
        }
        const submit = await (0, helpers_1.api)(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, state.studentToken);
        strict_1.default.equal(submit.body.status, 'pending_manual', 'essay keeps the submission pending');
        const submission = await (0, helpers_1.api)(ctx, 'GET', `/submissions/${attemptId}`, undefined, state.teacher.accessToken);
        strict_1.default.equal(submission.status, 200);
        const essayIndex = submission.body.questions.findIndex((q) => q.type === 'essay');
        strict_1.default.ok(essayIndex >= 0);
        const outOfRange = await (0, helpers_1.api)(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores: { [essayIndex]: 99 } }, state.teacher.accessToken);
        strict_1.default.equal(outOfRange.status, 422);
        const prematureFinalize = await (0, helpers_1.api)(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, state.teacher.accessToken);
        strict_1.default.equal(prematureFinalize.status, 409);
        const graded = await (0, helpers_1.api)(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores: { [essayIndex]: 3 }, feedback: 'خوب' }, state.teacher.accessToken);
        strict_1.default.equal(graded.status, 200);
        strict_1.default.equal(graded.body.gradingStatus, 'graded');
        const finalized = await (0, helpers_1.api)(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, state.teacher.accessToken);
        strict_1.default.equal(finalized.body.gradingStatus, 'finalized');
        strict_1.default.ok(finalized.body.score <= finalized.body.total);
        state.allTypes = { examId: exam.body.id, attemptId };
    });
    await t.test('server timing: expiry is authoritative and late entry is rejected', async () => {
        const exam = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
            title: 'Timing Exam',
            durationMinutes: 5,
            questions: [{ questionId: state.question.id, points: 2 }]
        }, state.teacher.accessToken);
        await (0, helpers_1.api)(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
        const late = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
            examId: exam.body.id,
            classId: state.classA.id,
            dueAt: new Date(Date.now() - 60_000).toISOString()
        }, state.teacher.accessToken);
        const lateStart = await (0, helpers_1.api)(ctx, 'POST', `/student/assignments/${late.body.id}/start`, {}, state.studentToken);
        strict_1.default.equal(lateStart.status, 409);
        strict_1.default.equal(lateStart.body.error.code, 'EXPIRED');
        const open = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
            examId: exam.body.id,
            classId: state.classA.id,
            dueAt: new Date(Date.now() + 10 * 60_000).toISOString()
        }, state.teacher.accessToken);
        const started = await (0, helpers_1.api)(ctx, 'POST', `/student/assignments/${open.body.id}/start`, {}, state.studentToken);
        strict_1.default.equal(started.status, 201);
        const attemptId = started.body.attempt.id;
        // Admission deadline passes while the attempt runs: resume must still work.
        await ctx.dataSource.query('UPDATE exam_assignments SET due_at = now() - interval \'1 minute\' WHERE id = $1', [open.body.id]);
        const resume = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, state.studentToken);
        strict_1.default.equal(resume.status, 200);
        strict_1.default.equal(resume.body.status, 'in_progress');
        // The browser clock cannot extend the authoritative deadline.
        await ctx.dataSource.query('UPDATE exam_attempts SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [attemptId]);
        const expiredSubmit = await (0, helpers_1.api)(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, state.studentToken);
        strict_1.default.equal(expiredSubmit.body.expired, true, JSON.stringify(expiredSubmit.body));
        const afterExpiry = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, state.studentToken);
        strict_1.default.equal(afterExpiry.body.status, 'expired');
        const lateAnswer = await (0, helpers_1.api)(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${state.question.id}`, { answer: 1 }, state.studentToken);
        strict_1.default.equal(lateAnswer.status, 409);
    });
    await t.test('historical snapshots survive edits to the question bank', async () => {
        const before = await (0, helpers_1.api)(ctx, 'GET', `/student/attempts/${state.attempt.id}`, undefined, state.studentToken);
        await (0, helpers_1.api)(ctx, 'PATCH', `/questions/${state.question.id}`, { text: 'EDITED AFTER PUBLISH' }, state.teacher.accessToken);
        const after = await (0, helpers_1.api)(ctx, 'GET', `/submissions/${state.attempt.id}`, undefined, state.teacher.accessToken);
        strict_1.default.equal(after.body.questions[0].text, '2 + 2 = ?');
        strict_1.default.notEqual(after.body.questions[0].text, 'EDITED AFTER PUBLISH');
    });
    await t.test('workspace export and import are validated and idempotent', async () => {
        const exported = await (0, helpers_1.api)(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
        strict_1.default.equal(exported.status, 200);
        strict_1.default.equal(exported.body.format, 'cmec-server-backup');
        strict_1.default.ok(exported.body.students.length >= 2);
        strict_1.default.equal(JSON.stringify(exported.body).includes('password_hash'), false);
        strict_1.default.equal(JSON.stringify(exported.body).includes('pin_hash'), false);
        const unconfirmed = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body }, state.teacher.accessToken);
        strict_1.default.equal(unconfirmed.status, 422);
        const first = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body, confirm: true }, state.teacher.accessToken);
        strict_1.default.equal(first.status, 201);
        const second = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body, confirm: true }, state.teacher.accessToken);
        strict_1.default.equal(second.status, 201);
        const students = await ctx.dataSource.query('SELECT count(*)::int AS n FROM students WHERE workspace_id = $1', [state.workspaceId]);
        strict_1.default.equal(students[0].n, 2, 'importing twice must not duplicate students');
        const invalid = await (0, helpers_1.api)(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: { format: 'nope' }, confirm: true }, state.teacher.accessToken);
        strict_1.default.equal(invalid.status, 422);
    });
    await t.test('audit log records sensitive operations', async () => {
        const audit = await (0, helpers_1.api)(ctx, 'GET', `/workspaces/${state.workspaceId}/audit`, undefined, state.teacher.accessToken);
        strict_1.default.equal(audit.status, 200);
        const actions = audit.body.map((row) => row.action);
        strict_1.default.ok(actions.includes('exam.published'));
        strict_1.default.ok(actions.includes('result.released'));
        strict_1.default.ok(actions.includes('auth.student.login'));
    });
    await t.test('health endpoint reports the database connection', async () => {
        const health = await (0, helpers_1.api)(ctx, 'GET', '/health/db');
        strict_1.default.equal(health.body.status, 'ok');
        strict_1.default.equal(health.body.database, 'connected');
    });
});
