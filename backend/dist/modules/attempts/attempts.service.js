"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AttemptsService = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const entities_1 = require("../../database/entities");
const errors_1 = require("../../common/errors");
const engine_1 = require("../../shared/engine");
const audit_service_1 = require("../audit/audit.service");
const access_service_1 = require("../workspaces/access.service");
const snapshot_1 = require("../exams/snapshot");
const U = engine_1.shared.util;
let AttemptsService = class AttemptsService {
    dataSource;
    audit;
    access;
    attempts;
    answers;
    assignments;
    exams;
    students;
    classes;
    grading;
    results;
    constructor(dataSource, audit, access, attempts, answers, assignments, exams, students, classes, grading, results) {
        this.dataSource = dataSource;
        this.audit = audit;
        this.access = access;
        this.attempts = attempts;
        this.answers = answers;
        this.assignments = assignments;
        this.exams = exams;
        this.students = students;
        this.classes = classes;
        this.grading = grading;
        this.results = results;
    }
    // ------------------------------------------------------------- student side
    async listStudentAssignments(studentId) {
        const student = await this.requireStudent(studentId);
        const rows = await this.assignments.find({ where: { workspaceId: student.workspaceId, active: true } });
        const visible = rows.filter((row) => row.studentId === student.id || (row.classId && row.classId === student.classId));
        const now = new Date();
        const out = [];
        for (const row of visible) {
            const exam = await this.exams.findOne({ where: { id: row.examId } });
            if (!exam || exam.status !== 'published')
                continue;
            const attempt = await this.attempts.findOne({ where: { assignmentId: row.id, studentId: student.id } });
            const submission = attempt ? await this.grading.findOne({ where: { attemptId: attempt.id } }) : null;
            out.push({
                assignmentId: row.id,
                examId: exam.id,
                examTitle: exam.title,
                type: exam.type,
                duration: exam.durationMinutes,
                dueAt: row.dueAt,
                closed: !!(row.dueAt && row.dueAt.getTime() <= now.getTime()),
                attemptId: attempt?.id || null,
                attemptStatus: attempt?.status || null,
                expiresAt: attempt?.expiresAt || null,
                gradingStatus: submission?.status || null,
                canStart: !attempt && !(row.dueAt && row.dueAt.getTime() <= now.getTime()),
                canResume: !!attempt && attempt.status === 'in_progress'
            });
        }
        return out;
    }
    async start(studentId, assignmentId) {
        const student = await this.requireStudent(studentId);
        const assignment = await this.assignments.findOne({ where: { id: assignmentId } });
        if (!assignment || assignment.workspaceId !== student.workspaceId || !assignment.active) {
            throw errors_1.errors.notFound('این آزمون برای شما تخصیص نیافته است.');
        }
        const eligible = assignment.studentId === student.id || (assignment.classId && assignment.classId === student.classId);
        if (!eligible)
            throw errors_1.errors.forbidden('این آزمون برای شما تخصیص نیافته است.');
        const exam = await this.exams.findOne({ where: { id: assignment.examId } });
        if (!exam || exam.status !== 'published' || !exam.publishedSnapshot)
            throw errors_1.errors.conflict('آزمون در دسترس نیست.');
        const snapshot = exam.publishedSnapshot;
        const existing = await this.attempts.findOne({ where: { assignmentId, studentId: student.id } });
        if (existing) {
            if (existing.status === 'in_progress') {
                const state = await this.expireIfNeeded(existing);
                if (state.expired)
                    return { expired: true, attemptId: existing.id };
                return { resumed: true, attempt: await this.attemptView(existing) };
            }
            throw errors_1.errors.conflict('شما قبلاً در این آزمون شرکت کرده‌اید.', { attemptId: existing.id, status: existing.status });
        }
        const now = new Date();
        if (assignment.dueAt && now.getTime() >= assignment.dueAt.getTime()) {
            throw errors_1.errors.expired('مهلت شرکت در این آزمون به پایان رسیده است.');
        }
        const durationMs = (Number(exam.durationMinutes) || 0) * 60000;
        const expiresAt = durationMs > 0 ? new Date(now.getTime() + durationMs) : assignment.dueAt || null;
        const attempt = await this.attempts.save({
            workspaceId: student.workspaceId,
            assignmentId,
            examId: exam.id,
            studentId: student.id,
            status: 'in_progress',
            startedAt: now,
            expiresAt,
            lastSeenAt: now,
            submittedAt: null,
            snapshot: snapshot
        });
        await this.audit.record({
            workspaceId: student.workspaceId,
            actorStudentId: student.id,
            action: 'attempt.started',
            entity: 'attempt',
            entityId: attempt.id
        });
        return { resumed: false, attempt: await this.attemptView(attempt) };
    }
    async getAttempt(studentId, attemptId) {
        const student = await this.requireStudent(studentId);
        const attempt = await this.requireOwnedAttempt(studentId, attemptId);
        const state = await this.expireIfNeeded(attempt);
        if (state.expired) {
            return { expired: true, status: 'expired', attemptId: attempt.id, serverNow: new Date().toISOString() };
        }
        return this.attemptView(state.attempt);
    }
    async saveAnswer(studentId, attemptId, questionId, value) {
        await this.requireStudent(studentId);
        const attempt = await this.requireOwnedAttempt(studentId, attemptId);
        if (attempt.status !== 'in_progress')
            throw errors_1.errors.conflict('این آزمون ارسال شده و قابل ویرایش نیست.');
        const state = await this.expireIfNeeded(attempt);
        if (state.expired)
            throw errors_1.errors.expired();
        const snapshot = attempt.snapshot;
        const question = (0, snapshot_1.findSnapshotQuestion)(snapshot, questionId);
        if (!question)
            throw errors_1.errors.validation('سؤال در این آزمون وجود ندارد.');
        const answer = this.validateAnswer(question, value);
        await this.dataSource.transaction(async (tx) => {
            const existing = await tx.findOne(entities_1.ExamAnswer, { where: { attemptId, questionId } });
            if (existing) {
                await tx.update(entities_1.ExamAnswer, { id: existing.id }, { answer: answer, updatedAt: new Date() });
            }
            else {
                await tx.insert(entities_1.ExamAnswer, { attemptId, questionId, answer: answer, flagged: false });
            }
            await tx.update(entities_1.ExamAttempt, { id: attemptId }, { lastSeenAt: new Date(), updatedAt: new Date() });
        });
        return { savedAt: new Date().toISOString(), value: answer };
    }
    async setFlag(studentId, attemptId, questionId, flagged) {
        await this.requireStudent(studentId);
        const attempt = await this.requireOwnedAttempt(studentId, attemptId);
        if (attempt.status !== 'in_progress')
            throw errors_1.errors.conflict('این آزمون ارسال شده است.');
        const state = await this.expireIfNeeded(attempt);
        if (state.expired)
            throw errors_1.errors.expired();
        const snapshot = attempt.snapshot;
        if (!(0, snapshot_1.findSnapshotQuestion)(snapshot, questionId))
            throw errors_1.errors.validation('سؤال در این آزمون وجود ندارد.');
        const existing = await this.answers.findOne({ where: { attemptId, questionId } });
        if (existing)
            await this.answers.update({ id: existing.id }, { flagged, updatedAt: new Date() });
        else
            await this.answers.insert({ attemptId, questionId, answer: null, flagged });
        return { questionId, flagged };
    }
    async submit(studentId, attemptId) {
        await this.requireStudent(studentId);
        const attempt = await this.requireOwnedAttempt(studentId, attemptId);
        if (attempt.status !== 'in_progress') {
            const record = await this.grading.findOne({ where: { attemptId } });
            return { duplicate: true, status: attempt.status, submission: record ? this.teacherSummary(record) : null };
        }
        const state = await this.expireIfNeeded(attempt);
        if (state.expired) {
            const record = await this.grading.findOne({ where: { attemptId } });
            return { expired: true, duplicate: false, status: 'expired', submission: record ? this.teacherSummary(record) : null };
        }
        const graded = await this.gradeAttempt(attempt, { finalize: false });
        return { duplicate: false, expired: false, status: graded.status, submission: this.studentSubmission(graded) };
    }
    async getResult(studentId, attemptId) {
        await this.requireStudent(studentId);
        const attempt = await this.requireOwnedAttempt(studentId, attemptId);
        const released = await this.results.findOne({ where: { attemptId } });
        if (released)
            return { released: true, result: released.payload };
        const record = await this.grading.findOne({ where: { attemptId } });
        const exam = await this.exams.findOne({ where: { id: attempt.examId } });
        const settings = exam?.settings || {};
        const base = {
            released: false,
            status: record?.status || (attempt.status === 'in_progress' ? 'in_progress' : 'submitted'),
            submittedAt: attempt.submittedAt,
            message: 'نتیجه پس از تأیید معلم منتشر می‌شود.'
        };
        if (settings.showScoreBeforeRelease && record) {
            base.score = Number(record.total);
            base.total = Number(record.maxScore);
            base.percentage = Number(record.maxScore) > 0 ? U.roundTo((Number(record.total) / Number(record.maxScore)) * 100, 1) : 0;
        }
        return base;
    }
    // ------------------------------------------------------------- teacher side
    async listSubmissions(userId, examId) {
        const exam = await this.requireExam(userId, examId);
        const attempts = await this.attempts.find({ where: { examId: exam.id }, order: { startedAt: 'DESC' } });
        const out = [];
        for (const attempt of attempts) {
            const student = await this.students.findOne({ where: { id: attempt.studentId } });
            const record = await this.grading.findOne({ where: { attemptId: attempt.id } });
            const released = await this.results.findOne({ where: { attemptId: attempt.id } });
            out.push({
                attemptId: attempt.id,
                studentId: attempt.studentId,
                studentName: student?.fullName || '',
                studentCode: student?.code || '',
                status: attempt.status,
                startedAt: attempt.startedAt,
                submittedAt: attempt.submittedAt,
                expiresAt: attempt.expiresAt,
                gradingStatus: record?.status || null,
                score: record ? Number(record.total) : null,
                total: record ? Number(record.maxScore) : null,
                pendingManual: record?.status === 'pending_manual',
                released: !!released
            });
        }
        return out;
    }
    async getSubmission(userId, attemptId) {
        const attempt = await this.attempts.findOne({ where: { id: attemptId } });
        if (!attempt)
            throw errors_1.errors.notFound('پاسخ‌برگ پیدا نشد.');
        await this.access.requireMember(userId, attempt.workspaceId);
        const record = await this.grading.findOne({ where: { attemptId } });
        const student = await this.students.findOne({ where: { id: attempt.studentId } });
        const exam = await this.exams.findOne({ where: { id: attempt.examId } });
        const released = await this.results.findOne({ where: { attemptId } });
        const snapshot = attempt.snapshot;
        const details = record?.details || {};
        return {
            attemptId: attempt.id,
            examId: attempt.examId,
            examTitle: exam?.title || snapshot.title,
            studentId: attempt.studentId,
            studentName: student?.fullName || '',
            studentCode: student?.code || '',
            status: attempt.status,
            startedAt: attempt.startedAt,
            submittedAt: attempt.submittedAt,
            expiresAt: attempt.expiresAt,
            score: record ? Number(record.total) : null,
            autoScore: record ? Number(record.autoScore) : null,
            manualScore: record ? Number(record.manualScore || 0) : null,
            total: record ? Number(record.maxScore) : snapshot.totalScore,
            gradingStatus: record?.status || null,
            released: !!released,
            releasedAt: released?.releasedAt || null,
            questions: (details.questions || []).map((row) => ({
                ...row,
                correctAnswer: (0, snapshot_1.correctAnswerText)((0, snapshot_1.findSnapshotQuestion)(snapshot, row.questionId))
            }))
        };
    }
    async grade(userId, attemptId, scores, feedback) {
        const attempt = await this.attempts.findOne({ where: { id: attemptId } });
        if (!attempt)
            throw errors_1.errors.notFound('پاسخ‌برگ پیدا نشد.');
        await this.access.requireManager(userId, attempt.workspaceId);
        const record = await this.grading.findOne({ where: { attemptId } });
        if (!record)
            throw errors_1.errors.conflict('این پاسخ‌برگ هنوز تصحیح خودکار نشده است.');
        if (record.status === 'finalized')
            throw errors_1.errors.conflict('این پاسخ‌برگ نهایی شده است.');
        const details = record.details || {};
        const questions = (details.questions || []).map((row) => ({ ...row }));
        const map = scores || {};
        for (const key of Object.keys(map)) {
            const index = Number(key);
            const row = questions[index];
            if (!row)
                throw errors_1.errors.validation('شماره سؤال نامعتبر است.');
            if (!row.requiresManual)
                throw errors_1.errors.validation('این سؤال خودکار تصحیح شده و نمره دستی نمی‌پذیرد.');
            const raw = map[key];
            if (raw === '' || raw === null || raw === undefined) {
                row.teacherScore = null;
                row.earned = 0;
                continue;
            }
            const value = Number(raw);
            if (!Number.isFinite(value))
                throw errors_1.errors.validation('نمره واردشده عددی نیست.');
            if (value < 0 || value > Number(row.points)) {
                throw errors_1.errors.validation(`نمره سؤال باید بین صفر و ${U.faNum(row.points)} باشد.`);
            }
            row.teacherScore = U.roundTo(value, 2);
            row.earned = row.teacherScore;
        }
        if (typeof feedback === 'string') {
            questions.forEach((row) => {
                row.feedback = feedback;
            });
        }
        const pending = questions.filter((row) => row.requiresManual && row.teacherScore == null).length;
        const autoScore = U.roundTo(U.sum(questions.filter((row) => !row.requiresManual), (row) => Number(row.earned) || 0), 2);
        const manualScore = U.roundTo(U.sum(questions.filter((row) => row.requiresManual), (row) => Number(row.teacherScore) || 0), 2);
        const total = Math.min(Number(record.maxScore), U.roundTo(autoScore + manualScore, 2));
        await this.grading.update({ id: record.id }, {
            autoScore: String(autoScore),
            manualScore: String(manualScore),
            total: String(total),
            status: pending > 0 ? 'pending_manual' : 'graded',
            details: { ...details, questions },
            gradedBy: userId,
            updatedAt: new Date()
        });
        await this.audit.record({
            workspaceId: attempt.workspaceId,
            actorUserId: userId,
            action: 'grading.saved',
            entity: 'attempt',
            entityId: attemptId,
            metadata: { pending }
        });
        return this.getSubmission(userId, attemptId);
    }
    async finalize(userId, attemptId) {
        const attempt = await this.attempts.findOne({ where: { id: attemptId } });
        if (!attempt)
            throw errors_1.errors.notFound('پاسخ‌برگ پیدا نشد.');
        await this.access.requireManager(userId, attempt.workspaceId);
        const record = await this.grading.findOne({ where: { attemptId } });
        if (!record)
            throw errors_1.errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
        if (record.status === 'finalized')
            return this.getSubmission(userId, attemptId);
        const details = record.details || {};
        const pending = (details.questions || []).filter((row) => row.requiresManual && row.teacherScore == null);
        if (pending.length)
            throw errors_1.errors.conflict('پیش از نهایی‌سازی، نمره همه سؤال‌های دستی را ثبت کنید.');
        const total = Math.min(Number(record.maxScore), Number(record.total));
        await this.grading.update({ id: record.id }, { status: 'finalized', total: String(U.roundTo(total, 2)), finalizedAt: new Date(), gradedBy: userId, updatedAt: new Date() });
        await this.attempts.update({ id: attemptId }, { status: 'graded', updatedAt: new Date() });
        await this.audit.record({ workspaceId: attempt.workspaceId, actorUserId: userId, action: 'grading.finalized', entity: 'attempt', entityId: attemptId });
        return this.getSubmission(userId, attemptId);
    }
    async release(userId, attemptId) {
        const attempt = await this.attempts.findOne({ where: { id: attemptId } });
        if (!attempt)
            throw errors_1.errors.notFound('پاسخ‌برگ پیدا نشد.');
        await this.access.requireManager(userId, attempt.workspaceId);
        const record = await this.grading.findOne({ where: { attemptId } });
        if (!record)
            throw errors_1.errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
        if (record.status !== 'finalized')
            throw errors_1.errors.conflict('پیش از انتشار نتیجه، پاسخ‌برگ را نهایی کنید.');
        const existing = await this.results.findOne({ where: { attemptId } });
        if (existing)
            return { released: true, result: existing.payload };
        const exam = await this.exams.findOne({ where: { id: attempt.examId } });
        const settings = exam?.settings || {};
        const snapshot = attempt.snapshot;
        const details = record.details || {};
        const questions = (details.questions || []).map((row) => {
            const question = (0, snapshot_1.findSnapshotQuestion)(snapshot, row.questionId);
            const out = {
                questionId: row.questionId,
                text: row.text,
                type: row.type,
                points: Number(row.points),
                answer: row.answer,
                earned: Number(row.earned),
                isCorrect: row.isCorrect,
                requiresManual: !!row.requiresManual,
                teacherScore: row.teacherScore,
                feedback: row.feedback || ''
            };
            if (settings.releaseAnswers !== false)
                out.correctAnswer = (0, snapshot_1.correctAnswerText)(question);
            if (settings.releaseExplanation !== false && question?.explanation)
                out.explanation = question.explanation;
            return out;
        });
        const total = Number(record.maxScore);
        const payload = {
            attemptId,
            examId: attempt.examId,
            examTitle: snapshot.title,
            studentId: attempt.studentId,
            score: Number(record.total),
            total,
            percentage: total > 0 ? U.roundTo((Number(record.total) / total) * 100, 1) : 0,
            releasedAt: new Date().toISOString(),
            answers: questions
        };
        await this.results.insert({
            attemptId,
            workspaceId: attempt.workspaceId,
            examId: attempt.examId,
            studentId: attempt.studentId,
            releasedBy: userId,
            releasedAt: new Date(),
            payload: payload
        });
        await this.audit.record({ workspaceId: attempt.workspaceId, actorUserId: userId, action: 'result.released', entity: 'attempt', entityId: attemptId });
        return { released: true, result: payload };
    }
    async report(userId, examId) {
        const exam = await this.requireExam(userId, examId);
        const rows = await this.listSubmissions(userId, examId);
        const graded = rows.filter((row) => row.score != null);
        const average = graded.length ? U.roundTo(U.sum(graded, (row) => Number(row.score) || 0) / graded.length, 2) : 0;
        return {
            examId: exam.id,
            examTitle: exam.title,
            status: exam.status,
            attempts: rows.length,
            graded: graded.length,
            pendingManual: rows.filter((row) => row.pendingManual).length,
            released: rows.filter((row) => row.released).length,
            average,
            maxScore: exam.publishedSnapshot ? exam.publishedSnapshot.totalScore : 0,
            rows
        };
    }
    // ---------------------------------------------------------------- internals
    async requireStudent(studentId) {
        const student = await this.students.findOne({ where: { id: studentId } });
        if (!student || student.status !== 'active')
            throw errors_1.errors.unauthorized('حساب دانش‌آموز فعال نیست.');
        return student;
    }
    async requireOwnedAttempt(studentId, attemptId) {
        const attempt = await this.attempts.findOne({ where: { id: attemptId } });
        if (!attempt)
            throw errors_1.errors.notFound('آزمون در حال اجرا پیدا نشد.');
        if (attempt.studentId !== studentId)
            throw errors_1.errors.forbidden('این آزمون متعلق به دانش‌آموز دیگری است.');
        return attempt;
    }
    async requireExam(userId, examId) {
        const exam = await this.exams.findOne({ where: { id: examId } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        await this.access.requireMember(userId, exam.workspaceId);
        return exam;
    }
    async attemptView(attempt) {
        const snapshot = attempt.snapshot;
        const answers = await this.answers.find({ where: { attemptId: attempt.id } });
        const now = new Date();
        const remaining = attempt.expiresAt ? Math.max(0, Math.round((attempt.expiresAt.getTime() - now.getTime()) / 1000)) : null;
        return {
            id: attempt.id,
            status: attempt.status,
            startedAt: attempt.startedAt,
            expiresAt: attempt.expiresAt,
            serverNow: now.toISOString(),
            remainingSeconds: remaining,
            exam: (0, snapshot_1.toStudentSnapshot)(snapshot),
            answers: answers.reduce((acc, row) => {
                if (row.answer !== null && row.answer !== undefined)
                    acc[row.questionId] = row.answer;
                return acc;
            }, {}),
            flags: answers.filter((row) => row.flagged).map((row) => row.questionId)
        };
    }
    /** Server-authoritative expiry: never trusts a browser clock. */
    async expireIfNeeded(attempt) {
        if (attempt.status !== 'in_progress')
            return { expired: false, attempt };
        const now = new Date();
        const effective = attempt.lastSeenAt && attempt.lastSeenAt.getTime() > now.getTime() ? attempt.lastSeenAt : now;
        if (attempt.expiresAt && attempt.expiresAt.getTime() <= effective.getTime()) {
            const fresh = await this.attempts.findOne({ where: { id: attempt.id } });
            if (fresh && fresh.status === 'in_progress') {
                await this.gradeAttempt(fresh, { finalize: false, expired: true });
            }
            return { expired: true, attempt: fresh || attempt };
        }
        await this.attempts.update({ id: attempt.id }, { lastSeenAt: now });
        return { expired: false, attempt };
    }
    async gradeAttempt(attempt, options) {
        const snapshot = attempt.snapshot;
        const answers = await this.answers.find({ where: { attemptId: attempt.id } });
        const byQuestion = new Map(answers.map((row) => [row.questionId, row.answer]));
        const questions = (snapshot.questions || []).map((question, index) => {
            const raw = byQuestion.get(question.id);
            const result = engine_1.shared.grading.gradeAnswer(question, raw, snapshot.gradingSettings);
            return {
                questionId: question.id,
                text: question.text,
                type: question.type,
                points: U.roundTo(Number(question.points) || 0, 2),
                answer: raw === undefined || raw === null ? '' : raw,
                isCorrect: result.isCorrect,
                earned: U.roundTo(result.earned, 2),
                teacherScore: null,
                feedback: '',
                requiresManual: result.requiresManual,
                order: index
            };
        });
        const autoScore = U.roundTo(U.sum(questions.filter((q) => !q.requiresManual), (q) => Number(q.earned) || 0), 2);
        const total = Math.min(Number(snapshot.totalScore) || 0, autoScore);
        const pending = questions.filter((q) => q.requiresManual).length;
        const status = pending > 0 ? 'pending_manual' : 'graded';
        const now = new Date();
        await this.dataSource.transaction(async (tx) => {
            const existing = await tx.findOne(entities_1.GradingRecord, { where: { attemptId: attempt.id } });
            const values = {
                autoScore: String(autoScore),
                manualScore: '0',
                total: String(U.roundTo(total, 2)),
                maxScore: String(U.roundTo(Number(snapshot.totalScore) || 0, 2)),
                status,
                details: { questions, snapshotPublishedAt: snapshot.publishedAt },
                updatedAt: now
            };
            if (existing)
                await tx.update(entities_1.GradingRecord, { id: existing.id }, values);
            else
                await tx.insert(entities_1.GradingRecord, { attemptId: attempt.id, workspaceId: attempt.workspaceId, ...values });
            await tx.update(entities_1.ExamAttempt, { id: attempt.id }, {
                status: options.expired ? 'expired' : 'submitted',
                submittedAt: attempt.submittedAt || now,
                lastSeenAt: now,
                updatedAt: now
            });
        });
        return this.grading.findOneOrFail({ where: { attemptId: attempt.id } });
    }
    validateAnswer(question, value) {
        const type = question.type;
        if (type === 'mcq') {
            const index = Number(value);
            if (!Number.isInteger(index) || index < 0 || index >= (question.options || []).length) {
                throw errors_1.errors.validation('گزینه انتخاب‌شده معتبر نیست.');
            }
            return index;
        }
        if (type === 'multi') {
            if (!Array.isArray(value))
                throw errors_1.errors.validation('پاسخ چندگزینه‌ای باید فهرست گزینه‌ها باشد.');
            const set = Array.from(new Set(value.map((item) => Number(item))));
            if (set.some((index) => !Number.isInteger(index) || index < 0 || index >= (question.options || []).length)) {
                throw errors_1.errors.validation('یکی از گزینه‌های انتخاب‌شده معتبر نیست.');
            }
            return set.sort((a, b) => a - b);
        }
        if (type === 'tf') {
            if (typeof value !== 'boolean')
                throw errors_1.errors.validation('پاسخ درست/نادرست باید بولی باشد.');
            return value;
        }
        if (type === 'matching') {
            if (!value || typeof value !== 'object' || Array.isArray(value))
                throw errors_1.errors.validation('پاسخ تطبیق معتبر نیست.');
            const pairIds = new Set((question.pairs || []).map((pair) => pair.id));
            const out = {};
            for (const [key, target] of Object.entries(value)) {
                if (!pairIds.has(key) || typeof target !== 'string' || !pairIds.has(target)) {
                    throw errors_1.errors.validation('یکی از جفت‌های تطبیق معتبر نیست.');
                }
                out[key] = target;
            }
            return out;
        }
        if (type === 'numeric') {
            const parsed = engine_1.shared.grading.parseNumericAnswer(value);
            if (parsed == null)
                throw errors_1.errors.validation('پاسخ عددی معتبر نیست.');
            return String(value).slice(0, 60);
        }
        if (type === 'essay') {
            if (typeof value !== 'string')
                throw errors_1.errors.validation('پاسخ تشریحی باید متن باشد.');
            if (value.length > 20000)
                throw errors_1.errors.validation('متن پاسخ بیش از حد طولانی است.');
            return value;
        }
        if (type === 'fill' || type === 'short') {
            if (typeof value !== 'string')
                throw errors_1.errors.validation('پاسخ باید متن باشد.');
            if (value.length > 2000)
                throw errors_1.errors.validation('متن پاسخ بیش از حد طولانی است.');
            return value;
        }
        throw errors_1.errors.validation('نوع سؤال پشتیبانی نمی‌شود.');
    }
    teacherSummary(record) {
        return {
            attemptId: record.attemptId,
            status: record.status,
            score: Number(record.total),
            total: Number(record.maxScore)
        };
    }
    studentSubmission(record) {
        const details = record.details || {};
        return {
            attemptId: record.attemptId,
            status: record.status,
            pendingManual: (details.questions || []).filter((row) => row.requiresManual).length,
            message: record.status === 'pending_manual'
                ? 'پاسخ‌های شما ثبت شد. سؤال‌های تشریحی پس از تصحیح معلم نمره می‌گیرند.'
                : 'پاسخ‌های شما ثبت شد. نتیجه پس از انتشار معلم نمایش داده می‌شود.'
        };
    }
};
exports.AttemptsService = AttemptsService;
exports.AttemptsService = AttemptsService = __decorate([
    (0, common_1.Injectable)(),
    __param(3, (0, typeorm_1.InjectRepository)(entities_1.ExamAttempt)),
    __param(4, (0, typeorm_1.InjectRepository)(entities_1.ExamAnswer)),
    __param(5, (0, typeorm_1.InjectRepository)(entities_1.ExamAssignment)),
    __param(6, (0, typeorm_1.InjectRepository)(entities_1.Exam)),
    __param(7, (0, typeorm_1.InjectRepository)(entities_1.Student)),
    __param(8, (0, typeorm_1.InjectRepository)(entities_1.ClassRoom)),
    __param(9, (0, typeorm_1.InjectRepository)(entities_1.GradingRecord)),
    __param(10, (0, typeorm_1.InjectRepository)(entities_1.PublishedResult)),
    __metadata("design:paramtypes", [typeorm_2.DataSource,
        audit_service_1.AuditService,
        access_service_1.WorkspaceAccess,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository])
], AttemptsService);
