"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildSnapshot = buildSnapshot;
exports.toStudentSnapshot = toStudentSnapshot;
exports.findSnapshotQuestion = findSnapshotQuestion;
exports.correctAnswerText = correctAnswerText;
const engine_1 = require("../../shared/engine");
/** Builds the immutable published snapshot from the question bank. */
function buildSnapshot(exam, links, bank) {
    const byId = new Map(bank.map((row) => [row.id, row]));
    const questions = links
        .slice()
        .sort((a, b) => a.position - b.position)
        .map((link, index) => {
        const source = byId.get(link.questionId);
        if (!source)
            throw new Error('question missing from bank');
        const points = Number(link.points) || 0;
        const normalized = engine_1.shared.schema.normalizeExamQuestion(Object.assign({}, source.payload, { id: source.id, points, order: index }), index);
        return normalized;
    });
    const settings = exam.settings || {};
    return {
        examId: exam.id,
        title: exam.title,
        description: exam.description || '',
        type: exam.type,
        durationMinutes: Number(exam.durationMinutes) || 0,
        settings,
        gradingSettings: settings.grading || engine_1.shared.schema.defaultGradingSettings(),
        totalScore: engine_1.shared.util.roundTo(engine_1.shared.util.sum(questions, (q) => Number(q.points) || 0), 2),
        publishedAt: new Date().toISOString(),
        questions
    };
}
/**
 * The only projection a student browser ever receives: no correct indexes, no
 * accepted answers, no numeric expectation, no explanation, no grading data.
 */
function toStudentSnapshot(snapshot) {
    return {
        id: snapshot.examId,
        title: snapshot.title,
        description: snapshot.description,
        type: snapshot.type,
        duration: snapshot.durationMinutes,
        totalScore: snapshot.totalScore,
        questions: (snapshot.questions || []).map((q, index) => {
            const out = {
                id: q.id,
                order: index,
                type: q.type,
                text: q.text,
                points: Number(q.points) || 0,
                options: q.type === 'mcq' || q.type === 'multi'
                    ? (q.options || []).slice()
                    : q.type === 'tf'
                        ? ['درست', 'نادرست']
                        : []
            };
            if (q.type === 'matching') {
                const pairs = (q.pairs || []).filter((pair) => pair && pair.id);
                out.pairs = pairs.map((pair) => ({ id: pair.id, left: pair.left }));
                out.rightOptions = pairs
                    .slice()
                    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
                    .map((pair) => ({ id: pair.id, text: pair.right }));
                out.shuffleRight = q.shuffleRight === true;
            }
            if (q.mediaUrl)
                out.mediaUrl = q.mediaUrl;
            return out;
        })
    };
}
function findSnapshotQuestion(snapshot, questionId) {
    return (snapshot.questions || []).find((q) => q.id === questionId) || null;
}
/** Human-readable correct answer, used only in teacher/released payloads. */
function correctAnswerText(question) {
    const U = engine_1.shared.util;
    if (!question)
        return '';
    if (question.type === 'mcq')
        return (question.options || [])[Number(question.correct)] || '—';
    if (question.type === 'multi') {
        return (question.correctIndexes || []).map((index) => (question.options || [])[index]).filter(Boolean).join(' / ') || '—';
    }
    if (question.type === 'matching') {
        return (question.pairs || []).map((pair) => pair.left + ' ← ' + pair.right).join('؛ ') || '—';
    }
    if (question.type === 'tf')
        return question.correct ? 'درست' : 'نادرست';
    if (question.type === 'numeric') {
        const tolerance = Number(question.tolerance) || 0;
        return U.faNum(question.numericAnswer) + (tolerance > 0 ? ' (خطای مجاز: ' + U.faNum(tolerance) + ')' : '');
    }
    if (question.type === 'short' || question.type === 'fill') {
        return (question.acceptedAnswers || []).join(' / ') || question.accepted || '—';
    }
    return '';
}
