import { shared } from '../../shared/engine';
import { Exam, ExamQuestion, Question } from '../../database/entities';
import { EffectiveExamSettings, resolveExamSettings, studentSettingsFrom } from './exam-settings';
import { orderByIds } from './attempt-order';

export interface SnapshotQuestion {
  id: string;
  order: number;
  type: string;
  text: string;
  points: number;
  options?: string[];
  /** `rightId` is the right column's own id; the answer stores it, never `id`. */
  pairs?: Array<{ id: string; rightId?: string; left: string; right?: string }>;
  rightOptions?: Array<{ id: string; text: string }>;
  /**
   * A grouped true/false question: each statement carries its own text, its own
   * true/false answer and its own mark (CMQ 3.0). The statement id is stable, so
   * the student's answer map and the grading record refer to the same statement.
   */
  statements?: Array<{ id: string; text: string; correct?: boolean | null; points: number }>;
  correct?: number | boolean | null;
  correctIndexes?: number[];
  numericAnswer?: number | null;
  tolerance?: number;
  acceptedAnswers?: string[];
  accepted?: string;
  explanation?: string;
  caseSensitive?: boolean;
  shuffleRight?: boolean;
  mediaUrl?: string;
  /** LaTeX sources typeset by the bundled offline renderer. */
  formulas?: string[];
  assets?: Array<{ path: string; mime: string; size?: number; dataUrl: string }>;
  subject?: string;
  difficulty?: string;
  tags?: string[];
}

/**
 * What one attempt decided about itself when it started.
 *
 * The published snapshot freezes the exam; this block freezes the attempt: the
 * settings in force at that moment and the question order this student runs in.
 * Both are read from the stored attempt on every later request, so a settings
 * edit — or a re-publish — can never change an exam already under way.
 */
export interface AttemptMeta {
  settings: EffectiveExamSettings;
  questionOrder: string[];
}

export interface ExamSnapshot {
  examId: string;
  title: string;
  description: string;
  type: string;
  durationMinutes: number;
  settings: Record<string, unknown>;
  gradingSettings: Record<string, unknown>;
  totalScore: number;
  publishedAt: string;
  questions: SnapshotQuestion[];
  /** Present on an attempt's own snapshot, absent on a published exam. */
  attempt?: AttemptMeta;
}

/**
 * The settings one attempt runs under.
 *
 * An attempt started by this version carries its own copy. An attempt started
 * before the settings existed has none, and answers with the defaults — the
 * behaviour it actually ran under, never a new one.
 */
export function attemptSettingsOf(snapshot: ExamSnapshot): EffectiveExamSettings {
  if (snapshot && snapshot.attempt && snapshot.attempt.settings) return snapshot.attempt.settings;
  return resolveExamSettings(snapshot ? snapshot.settings : null, snapshot ? snapshot.type : null);
}

/**
 * The attempt's own snapshot: the published content, the effective settings and
 * this student's question order, frozen together.
 *
 * The questions are re-ordered here rather than at read time, so the grading
 * record, the released result and the per-question analytics are all built in
 * the same order the student actually saw. The content of every question is
 * copied untouched: shuffling moves questions, never their options, points,
 * answer key or explanation.
 */
export function withAttemptSettings(
  snapshot: ExamSnapshot,
  settings: EffectiveExamSettings,
  questionOrder: string[]
): ExamSnapshot {
  return {
    ...snapshot,
    settings: { ...(snapshot.settings || {}), ...settings },
    questions: orderByIds(snapshot.questions || [], questionOrder),
    attempt: { settings, questionOrder: questionOrder.slice() }
  };
}

/** Builds the immutable published snapshot from the question bank. */
export function buildSnapshot(
  exam: Exam,
  links: ExamQuestion[],
  bank: Question[],
  workspaceGrading?: Record<string, unknown> | null
): ExamSnapshot {
  const byId = new Map(bank.map((row) => [row.id, row]));
  const questions = links
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((link, index) => {
      const source = byId.get(link.questionId);
      if (!source) throw new Error('question missing from bank');
      const points = Number(link.points) || 0;
      const normalized = shared.schema.normalizeExamQuestion(
        Object.assign({}, source.payload, { id: source.id, points, order: index }),
        index
      );
      // Every matching question is published with an opaque id for each right
      // column item, so the pair id can never double as the answer.
      return shared.schema.ensureMatchingRightIds(normalized) as SnapshotQuestion;
    });

  const settings = exam.settings || {};
  return {
    examId: exam.id,
    title: exam.title,
    description: exam.description || '',
    type: exam.type,
    durationMinutes: Number(exam.durationMinutes) || 0,
    settings,
    gradingSettings: (settings as any).grading || workspaceGrading || shared.schema.defaultGradingSettings(),
    totalScore: shared.util.roundTo(shared.util.sum(questions, (q: any) => Number(q.points) || 0), 2),
    publishedAt: new Date().toISOString(),
    questions
  };
}

/** True when a true/false question is the grouped (statement-by-statement) form. */
function hasStatements(question: SnapshotQuestion | null | undefined): boolean {
  return !!question && Array.isArray(question.statements) && question.statements.some((row) => row && row.id);
}

/** The statement answers a grouped true/false answer carries, keyed by id. */
function statementAnswers(answer: any): Record<string, any> {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return {};
  const nested = (answer as any).statements;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) return nested;
  return answer;
}

/**
 * The only projection a student browser ever receives: no correct indexes, no
 * accepted answers, no numeric expectation, no explanation, no grading data.
 */
export function toStudentSnapshot(snapshot: ExamSnapshot) {
  const effective = attemptSettingsOf(snapshot);
  return {
    id: snapshot.examId,
    title: snapshot.title,
    description: snapshot.description,
    type: effective.examType,
    duration: snapshot.durationMinutes,
    totalScore: snapshot.totalScore,
    // The switches the student's page honours. They are the settings the server
    // will enforce on this attempt, never a fresh read of the exam's row.
    settings: studentSettingsFrom(effective),
    questions: (snapshot.questions || []).map((q, index) => {
      const out: any = {
        id: q.id,
        order: index,
        type: q.type,
        text: q.text,
        points: Number(q.points) || 0,
        options:
          q.type === 'mcq' || q.type === 'multi'
            ? (q.options || []).slice()
            : q.type === 'tf' && !hasStatements(q)
              ? ['درست', 'نادرست']
              : []
      };
      // A grouped true/false question is delivered statement by statement: the
      // student answers each one on its own, so the statement ids and texts
      // travel and the correct answers never do.
      if (q.type === 'tf' && hasStatements(q)) {
        out.statements = (q.statements || [])
          .filter((statement) => statement && statement.id)
          .map((statement, statementIndex) => ({
            id: statement.id,
            order: statementIndex,
            text: statement.text,
            points: Number(statement.points) || 0
          }));
      }
      if (q.type === 'matching') {
        const pairs = (q.pairs || []).filter((pair) => pair && pair.id);
        out.pairs = pairs.map((pair) => ({ id: pair.id, left: pair.left }));
        // The right column is keyed by its own id, unrelated to the pair id and
        // ordered by it, so neither the values nor the order reveals the pairs.
        out.rightOptions = pairs
          .slice()
          .sort((a, b) =>
            String(shared.schema.matchingRightId(a)).localeCompare(String(shared.schema.matchingRightId(b)))
          )
          .map((pair) => ({ id: shared.schema.matchingRightId(pair), text: pair.right }));
        out.shuffleRight = q.shuffleRight === true;
      }
      if (q.mediaUrl) out.mediaUrl = q.mediaUrl;
      // Formulas are part of what the student must read, so they travel in the
      // student projection exactly as the snapshot froze them.
      if (Array.isArray(q.formulas) && q.formulas.length) out.formulas = q.formulas.slice();
      if (Array.isArray(q.assets) && q.assets.length) out.assets = q.assets;
      return out;
    })
  };
}

/**
 * Freezes a right-column id on every matching question of a snapshot. A
 * snapshot published before the split is re-keyed when an attempt starts from
 * it, so the student's payload never carries the pair id as an answer.
 */
export function ensureSnapshotRightIds(snapshot: ExamSnapshot): ExamSnapshot {
  return {
    ...snapshot,
    questions: (snapshot.questions || []).map(
      (question) => shared.schema.ensureMatchingRightIds(question) as SnapshotQuestion
    )
  };
}

export function findSnapshotQuestion(snapshot: ExamSnapshot, questionId: string): SnapshotQuestion | null {
  return (snapshot.questions || []).find((q) => q.id === questionId) || null;
}

/**
 * Human-readable student answer. Stored answers keep their raw machine value
 * (an option index, a boolean, a pair map), so every teacher/released payload
 * renders the same wording the student actually saw on screen.
 */
export function studentAnswerText(question: SnapshotQuestion | null, answer: any): string {
  if (answer === null || answer === undefined || answer === '') return '';
  if (!question) return typeof answer === 'string' ? answer : JSON.stringify(answer);
  const U = shared.util;
  switch (question.type) {
    case 'mcq': {
      const index = Number(answer);
      const option = (question.options || [])[index];
      return option != null ? String(option) : String(answer);
    }
    case 'multi': {
      const indexes = Array.isArray(answer) ? answer : [];
      return indexes
        .map((index: any) => (question.options || [])[Number(index)])
        .filter((option: any) => option != null)
        .join(' / ');
    }
    case 'tf': {
      // A grouped question is read statement by statement, so the wording names
      // each statement and the answer the student gave for it.
      if (hasStatements(question)) {
        const map = statementAnswers(answer);
        return (question.statements || [])
          .filter((statement) => statement && statement.id)
          .map((statement) => {
            const given = map[statement.id];
            const wording = given === true || given === 'true' ? 'درست' : given === false || given === 'false' ? 'نادرست' : '—';
            return statement.text + ' ← ' + wording;
          })
          .join('؛ ');
      }
      return answer === true || answer === 'true' ? 'درست' : 'نادرست';
    }
    case 'numeric':
      return U.faNum(answer);
    case 'matching': {
      const map = answer && typeof answer === 'object' ? answer : {};
      return (question.pairs || [])
        .map((pair) => {
          const chosenId = map[pair.id];
          // The stored answer is a right-column id, so the wording is found by
          // that id — the pair id only keys the row.
          const right = chosenId
            ? (question.pairs || []).find((row) => shared.schema.matchingRightId(row) === chosenId)
            : null;
          return pair.left + ' ← ' + (right && right.right != null ? right.right : '—');
        })
        .join('؛ ');
    }
    default:
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
  }
}

/** Human-readable correct answer, used only in teacher/released payloads. */
export function correctAnswerText(question: SnapshotQuestion): string {
  const U = shared.util;
  if (!question) return '';
  if (question.type === 'mcq') return (question.options || [])[Number(question.correct)] || '—';
  if (question.type === 'multi') {
    return (question.correctIndexes || []).map((index) => (question.options || [])[index]).filter(Boolean).join(' / ') || '—';
  }
  if (question.type === 'matching') {
    return (question.pairs || []).map((pair) => pair.left + ' ← ' + pair.right).join('؛ ') || '—';
  }
  if (question.type === 'tf') {
    if (hasStatements(question)) {
      return (question.statements || [])
        .filter((statement) => statement && statement.id)
        .map((statement) => statement.text + ' ← ' + (statement.correct === true ? 'درست' : 'نادرست'))
        .join('؛ ');
    }
    return question.correct ? 'درست' : 'نادرست';
  }
  if (question.type === 'numeric') {
    const tolerance = Number(question.tolerance) || 0;
    return U.faNum(question.numericAnswer) + (tolerance > 0 ? ' (خطای مجاز: ' + U.faNum(tolerance) + ')' : '');
  }
  if (question.type === 'short' || question.type === 'fill') {
    return (question.acceptedAnswers || []).join(' / ') || question.accepted || '—';
  }
  return '';
}
