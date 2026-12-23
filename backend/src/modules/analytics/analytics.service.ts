import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  ClassRoom,
  Exam,
  ExamAssignment,
  ExamAttempt,
  GradingRecord,
  Student,
  StudentEnrollment
} from '../../database/entities';
import { errors } from '../../common/errors';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { ExamSnapshot, SnapshotQuestion, correctAnswerText, studentAnswerText } from '../exams/snapshot';
import { buildReliabilitySample } from './reliability-sample';

const U = shared.util;
const A = shared.analytics;

/**
 * A handed-in answer sheet is the only valid analytics sample. `graded` is the
 * state finalising a sheet moves it to, so it must stay in this list: leaving it
 * out emptied every report the moment a teacher finalised grading.
 */
const VALID_ATTEMPT_STATUSES = ['submitted', 'graded', 'expired'];

interface AnalyticsQuery {
  classId?: string;
  subject?: string;
  from?: string;
  to?: string;
}

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly access: WorkspaceAccess,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(GradingRecord) private readonly grading: Repository<GradingRecord>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentEnrollment) private readonly enrollments: Repository<StudentEnrollment>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>
  ) {}

  // ------------------------------------------------------------ exam dashboard

  /**
   * Everything the exam dashboard shows, computed from persisted attempts and
   * grading records only. The teacher must be a member of the exam's own
   * workspace; nothing outside that workspace is ever read.
   */
  async examDashboard(userId: string, examId: string, query: AnalyticsQuery = {}) {
    const exam = await this.requireExam(userId, examId);
    const workspaceId = exam.workspaceId;
    const range = this.parseRange(query);
    const classId = query.classId || null;

    const attempts = await this.attempts.find({ where: { examId }, order: { startedAt: 'ASC' } });
    const valid = attempts.filter((attempt) => VALID_ATTEMPT_STATUSES.includes(attempt.status));
    const records = valid.length
      ? await this.grading.find({ where: { attemptId: In(valid.map((attempt) => attempt.id)) } })
      : [];
    const recordByAttempt = new Map(records.map((record) => [record.attemptId, record]));

    // Class of each student comes from the assignment that delivered the exam,
    // falling back to the membership row when the assignment targeted no class.
    const examAssignments = await this.assignments.find({ where: { workspaceId, examId } });
    const classes = await this.classes.find({ where: { workspaceId } });
    const classById = new Map(classes.map((row) => [row.id, row]));
    const enrollments = await this.enrollments.find({ where: { workspaceId } });
    const enrollmentByStudent = new Map(enrollments.map((row) => [row.studentId, row]));
    const assignmentByStudent = new Map<string, ExamAssignment>();
    examAssignments.forEach((row) => {
      if (row.studentId) assignmentByStudent.set(row.studentId, row);
    });
    const classOf = (studentId: string): string | null => {
      const assignment = assignmentByStudent.get(studentId);
      if (assignment && assignment.classId) return assignment.classId;
      const enrollment = enrollmentByStudent.get(studentId);
      return (enrollment && enrollment.classId) || null;
    };

    const studentsById = await this.studentsById(attempts.map((attempt) => attempt.studentId));
    const rows = valid
      .map((attempt) => {
        const record = recordByAttempt.get(attempt.id) || null;
        const student = studentsById.get(attempt.studentId) || null;
        const enrollment = enrollmentByStudent.get(attempt.studentId) || null;
        const attemptClassId = classOf(attempt.studentId);
        const total = record ? Number(record.maxScore) : 0;
        const score = record ? Number(record.total) : null;
        return {
          attemptId: attempt.id,
          studentId: attempt.studentId,
          studentName: student ? student.fullName : '',
          studentCode: (enrollment && enrollment.localCode) || (student && student.code) || '',
          classId: attemptClassId,
          className: attemptClassId ? ((classById.get(attemptClassId) || {}).name || '') : '',
          status: attempt.status,
          submittedAt: attempt.submittedAt || attempt.startedAt,
          gradingStatus: record ? record.status : null,
          pendingManual: record ? record.status === 'pending_manual' : false,
          score: score,
          total: total,
          percentage: record && total > 0 && score != null ? U.roundTo((score / total) * 100, 1) : null
        };
      })
      .filter((row) => (classId ? row.classId === classId : true))
      .filter((row) => this.inRange(row.submittedAt, range));

    const eligible = await this.eligibleStudents(examAssignments, classId);
    const snapshot = (exam.publishedSnapshot || {}) as unknown as ExamSnapshot;
    // The question and teaching analysis must honour the same filters as the
    // class summary: a date range or class that removes an answer sheet must
    // remove its answers everywhere, never only from the average.
    const included = new Set(rows.map((row) => row.attemptId));
    const sampledAttempts = valid.filter((attempt) => included.has(attempt.id));
    const questionRows = this.questionAnalytics(sampledAttempts, recordByAttempt, snapshot, rows);
    // Reliability uses the same filtered sample as every other figure, so a
    // class or date filter can never leave a coefficient computed from sheets
    // the teacher excluded.
    const reliability = this.reliabilityReport(sampledAttempts, recordByAttempt, snapshot);

    const percentages = rows.filter((row) => row.percentage != null).map((row) => row.percentage);
    const scores = rows.filter((row) => row.score != null).map((row) => row.score);
    const stats = A.describe(percentages);
    const participation = {
      eligible: eligible.length,
      submitted: rows.length,
      started: attempts.filter(
        (attempt) =>
          (classId ? classOf(attempt.studentId) === classId : true) &&
          this.inRange(attempt.submittedAt || attempt.startedAt, range)
      ).length,
      percent: A.percent(rows.length, eligible.length)
    };

    const byClass = classes
      .map((row) => {
        const members = rows.filter((entry) => entry.classId === row.id);
        const memberEligible = eligible.filter((entry) => entry.classId === row.id).length;
        return {
          classId: row.id,
          className: row.name,
          submitted: members.length,
          eligible: memberEligible,
          participation: A.percent(members.length, memberEligible),
          average: A.describe(members.filter((entry) => entry.percentage != null).map((entry) => entry.percentage)).mean
        };
      })
      .filter((row) => row.eligible > 0 || row.submitted > 0);

    const trend = await this.classTrend(userId, exam, classId, range, query.subject || '');
    const taxonomy = {
      questionCount: questionRows.length,
      missing: questionRows.filter((row) => !row.taxonomy.chapter && !row.taxonomy.topic && !row.taxonomy.subject).length
    };

    const studentRows = this.studentAnalytics(rows, questionRows, recordByAttempt, sampledAttempts);
    const plan = A.teachingPlan(
      questionRows
        .filter((row) => row.accuracy != null && row.taxonomy.topic)
        .map((row) => ({
          topic: row.taxonomy.topic,
          chapter: row.taxonomy.chapter,
          subject: row.taxonomy.subject,
          samples: row.answered,
          correct: row.correct,
          wrong: row.incorrect,
          accuracy: row.accuracy
        })),
      {
        validAttempts: rows.length,
        questionCount: questionRows.length,
        missingTaxonomy: taxonomy.missing,
        pendingManual: questionRows.reduce((sum, row) => sum + (row.requiresManual ? 1 : 0), 0)
      }
    );

    return {
      exam: {
        id: exam.id,
        title: exam.title,
        grade: exam.grade || '',
        subject: exam.subject || '',
        status: exam.status,
        publishedAt: exam.publishedAt,
        totalScore: snapshot.totalScore || 0,
        questionCount: (snapshot.questions || []).length || questionRows.length
      },
      scope: { workspaceId: workspaceId, classId: classId, from: range.from, to: range.to, subject: query.subject || '' },
      validity: {
        attempts: attempts.length,
        validAttempts: rows.length,
        graded: rows.filter((row) => row.score != null).length,
        pendingManual: rows.filter((row) => row.pendingManual).length,
        lowSample: rows.length < A.MIN_SAMPLE,
        sampleThreshold: A.MIN_SAMPLE,
        taxonomy: taxonomy,
        notes: this.validityNotes(rows.length, taxonomy)
      },
      class: {
        participation: participation,
        scores: stats,
        distribution: A.distribution(percentages),
        byClass: byClass,
        trend: trend
      },
      questions: questionRows,
      students: studentRows,
      teaching: plan,
      reliability: reliability
    };
  }

  // ---------------------------------------------------------- student analysis

  /**
   * One student's answers in one exam, with the answer key, topic strengths and
   * their own previous result. Only a member of the exam's workspace may read
   * it, and the student must have taken that exam in that workspace.
   */
  async studentAnalysis(userId: string, examId: string, studentId: string) {
    const exam = await this.requireExam(userId, examId);
    const attempt = await this.attempts.findOne({ where: { examId, studentId } });
    // An answer sheet still in progress has no graded answers to analyse.
    if (!attempt || !VALID_ATTEMPT_STATUSES.includes(attempt.status)) {
      throw errors.notFound('این دانش‌آموز در این آزمون شرکت نکرده است.');
    }
    const student = await this.students.findOne({ where: { id: studentId } });
    const record = await this.grading.findOne({ where: { attemptId: attempt.id } });
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const details: any = (record && record.details) || {};
    const answers: any[] = Array.isArray(details.questions) ? details.questions : [];
    const byId = new Map((snapshot.questions || []).map((question) => [question.id, question]));

    const questions = answers.map((answer: any) => {
      const question = byId.get(answer.questionId) || null;
      return {
        questionId: answer.questionId,
        order: Number(answer.order) || 0,
        text: answer.text || '',
        type: answer.type || '',
        points: Number(answer.points) || 0,
        answerText: question ? studentAnswerText(question, answer.answer) : String(answer.answer || ''),
        correctText: question ? correctAnswerText(question) : '',
        isCorrect: answer.isCorrect === true,
        requiresManual: answer.requiresManual === true,
        earned: Number(answer.earned) || 0,
        // The machine's mark and any teacher adjustment stay readable beside the
        // mark the sheet carries, and a grouped question lists its statements.
        autoEarned: answer.autoEarned != null ? Number(answer.autoEarned) : null,
        teacherScore: answer.teacherScore != null ? Number(answer.teacherScore) : null,
        statements: Array.isArray(answer.statements) ? answer.statements : null,
        taxonomy: this.taxonomyOf(question)
      };
    });

    const topics = A.topicAccuracy(
      questions.map((row) => ({
        taxonomy: row.taxonomy,
        answered: 1,
        correct: row.isCorrect ? 1 : 0,
        accuracy: row.requiresManual ? null : row.isCorrect ? 100 : 0
      }))
    ).map((row) => Object.assign(row, { samples: row.questions }));

    const history = await this.studentHistory(exam.workspaceId, studentId);
    const total = record ? Number(record.maxScore) : Number(snapshot.totalScore) || 0;
    const score = record ? Number(record.total) : null;
    const current = {
      examId: exam.id,
      title: exam.title,
      percentage: record && total > 0 && score != null ? U.roundTo((score / total) * 100, 1) : null
    };
    const previous = history.filter((row) => row.examId !== exam.id).slice(-1)[0] || null;

    return {
      student: {
        id: studentId,
        name: student ? student.fullName : '',
        code: (student && student.code) || ''
      },
      exam: { id: exam.id, title: exam.title, total: total },
      attempt: {
        attemptId: attempt.id,
        status: attempt.status,
        submittedAt: attempt.submittedAt,
        gradingStatus: record ? record.status : null
      },
      score: {
        score: score,
        total: total,
        percentage: current.percentage,
        pendingManual: record ? record.status === 'pending_manual' : false
      },
      questions: questions,
      topics: topics,
      strengths: topics.filter((row) => row.accuracy != null && row.accuracy >= 75).slice(0, 5),
      weaknesses: topics
        .filter((row) => row.accuracy != null && row.accuracy < 60)
        .sort((a, b) => a.accuracy - b.accuracy)
        .slice(0, 5),
      history: history,
      comparison: {
        previous: previous,
        delta: previous && previous.percentage != null && current.percentage != null ? U.roundTo(current.percentage - previous.percentage, 1) : null
      },
      /** The answer key is only ever exposed on this teacher-only route. */
      answerKeyAvailable: true
    };
  }

  // ------------------------------------------------------------------ internals

  private async requireExam(userId: string, examId: string) {
    const exam = await this.exams.findOne({ where: { id: examId } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireMember(userId, exam.workspaceId);
    return exam;
  }

  private parseRange(query: AnalyticsQuery) {
    const read = (value?: string) => {
      if (!value) return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    };
    return { from: read(query.from), to: read(query.to) };
  }

  private inRange(value: Date | string | null | undefined, range: { from: Date | null; to: Date | null }) {
    if (!value) return !range.from && !range.to;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    if (range.from && date.getTime() < range.from.getTime()) return false;
    if (range.to && date.getTime() > range.to.getTime()) return false;
    return true;
  }

  private async studentsById(ids: string[]) {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (!unique.length) return new Map<string, Student>();
    const rows = await this.students.find({ where: { id: In(unique) } });
    return new Map(rows.map((row) => [row.id, row]));
  }

  /** Every student the exam was assigned to, restricted to one class when asked. */
  private async eligibleStudents(assignments: ExamAssignment[], classId: string | null) {
    const out = new Map<string, { studentId: string; classId: string | null }>();
    const classIds = assignments.map((row) => row.classId).filter(Boolean) as string[];
    const enrollments = classIds.length
      ? await this.enrollments.find({ where: { classId: In(classIds), status: 'active' } })
      : [];
    assignments.forEach((row) => {
      if (row.studentId) out.set(row.studentId, { studentId: row.studentId, classId: row.classId || null });
    });
    enrollments.forEach((row) => {
      if (!out.has(row.studentId)) out.set(row.studentId, { studentId: row.studentId, classId: row.classId || null });
    });
    return Array.from(out.values()).filter((row) => (classId ? row.classId === classId : true));
  }

  /**
   * Per-question aggregation from the grading records. The taxonomy comes from
   * the attempt's own frozen snapshot, so editing or deleting a bank question
   * never rewrites a past analysis.
   */
  private questionAnalytics(
    attempts: ExamAttempt[],
    recordByAttempt: Map<string, GradingRecord>,
    snapshot: ExamSnapshot,
    studentRows: any[]
  ) {
    const percentageByAttempt = new Map(studentRows.map((row) => [row.attemptId, row.percentage]));
    const byQuestion = new Map<string, any>();
    const taxonomyByQuestion = new Map<string, any>();
    const snapshotQuestionById = new Map<string, SnapshotQuestion>();

    attempts.forEach((attempt) => {
      const attemptSnapshot = (attempt.snapshot || snapshot) as unknown as ExamSnapshot;
      (attemptSnapshot.questions || []).forEach((question) => {
        if (!snapshotQuestionById.has(question.id)) snapshotQuestionById.set(question.id, question);
        if (!taxonomyByQuestion.has(question.id)) taxonomyByQuestion.set(question.id, this.taxonomyOf(question));
      });
      const record = recordByAttempt.get(attempt.id);
      const details: any = (record && record.details) || {};
      const list: any[] = Array.isArray(details.questions) ? details.questions : [];
      list.forEach((answer: any) => {
        const key = String(answer.questionId || '');
        if (!key) return;
        if (!byQuestion.has(key)) {
          byQuestion.set(key, {
            questionId: key,
            text: answer.text || '',
            type: answer.type || '',
            points: Number(answer.points) || 0,
            order: Number(answer.order) || 0,
            answered: 0,
            correct: 0,
            incorrect: 0,
            requiresManual: false,
            earnedTotal: 0,
            autoEarnedTotal: 0,
            adjusted: 0,
            // One row per statement of a grouped true/false question.
            statements: new Map<string, any>(),
            rows: [],
            choices: [],
            cells: []
          });
        }
        const entry = byQuestion.get(key);
        const answered = this.answerPresent(answer.answer);
        if (answered) entry.answered += 1;
        entry.requiresManual = entry.requiresManual || answer.requiresManual === true;
        entry.earnedTotal += Number(answer.earned) || 0;
        entry.autoEarnedTotal += Number(answer.autoEarned != null ? answer.autoEarned : answer.earned) || 0;
        if (answer.teacherScore != null) entry.adjusted += 1;
        (Array.isArray(answer.statements) ? answer.statements : []).forEach((statement: any) => {
          const statementId = String((statement && statement.id) || '');
          if (!statementId) return;
          if (!entry.statements.has(statementId)) {
            entry.statements.set(statementId, {
              id: statementId,
              text: statement.text || '',
              points: Number(statement.points) || 0,
              answered: 0,
              correct: 0,
              incorrect: 0
            });
          }
          const row = entry.statements.get(statementId);
          const given = statement.answer === true || statement.answer === false;
          if (given) row.answered += 1;
          if (statement.isCorrect === true) row.correct += 1;
          else if (given) row.incorrect += 1;
        });
        entry.cells.push({
          studentId: attempt.studentId,
          answered: answered,
          isCorrect: answer.requiresManual === true ? null : answer.isCorrect === true
        });
        if (answer.requiresManual !== true) {
          if (answer.isCorrect === true) entry.correct += 1;
          else if (answered) entry.incorrect += 1;
          entry.rows.push({
            percentage: percentageByAttempt.get(attempt.id) ?? null,
            isCorrect: answer.isCorrect === true,
            requiresManual: false
          });
        }
        const question = snapshotQuestionById.get(key) || null;
        const chosen = this.chosenIndexes(question, answer.answer);
        if (chosen) entry.choices.push(chosen);
      });
    });

    return Array.from(byQuestion.values())
      .map((entry) => {
        const question = snapshotQuestionById.get(entry.questionId) || null;
        const autoGraded = entry.correct + entry.incorrect;
        const accuracy = autoGraded > 0 ? U.roundTo((entry.correct / autoGraded) * 100, 1) : null;
        const options = this.optionRows(question, entry.choices, entry.answered);
        const out: any = {
          questionId: entry.questionId,
          order: entry.order,
          text: entry.text,
          type: entry.type,
          points: entry.points,
          answered: entry.answered,
          correct: entry.correct,
          incorrect: entry.incorrect,
          unanswered: Math.max(0, attempts.length - entry.answered),
          requiresManual: entry.requiresManual,
          accuracy: accuracy,
          averageEarned: attempts.length ? U.roundTo(entry.earnedTotal / attempts.length, 2) : null,
          // The machine's own average and how many sheets the teacher adjusted,
          // so a grouped (or any adjusted) question shows both marks.
          averageAutoEarned: attempts.length ? U.roundTo(entry.autoEarnedTotal / attempts.length, 2) : null,
          adjusted: entry.adjusted,
          statements: Array.from((entry.statements as Map<string, any>).values()).map((row: any) =>
            Object.assign(row, {
              accuracy: row.answered > 0 ? U.roundTo((row.correct / row.answered) * 100, 1) : null
            })
          ),
          difficulty: A.difficultyOf(accuracy, autoGraded),
          discrimination: A.discrimination(entry.rows),
          options: options,
          topWrong: options.filter((option) => !option.isCorrect && option.count > 0).sort((a, b) => b.count - a.count).slice(0, 2),
          cells: entry.cells,
          taxonomy: taxonomyByQuestion.get(entry.questionId) || this.emptyTaxonomy()
        };
        const hints = A.ambiguityHints(out);
        out.ambiguous = hints.length > 0;
        out.ambiguityHints = hints;
        return out;
      })
      .sort((a, b) => a.order - b.order);
  }

  /**
   * Reliability sample.
   *
   * The eligible item set comes from the exam's published snapshot plus the
   * grading rows that actually scored each question, never from the items that
   * happen to be present on one sheet. A sheet with incomplete grading (a
   * pending manual score, or a missing/non-numeric item score) leaves the
   * sample as a whole, so one incomplete sheet can no longer delete an
   * otherwise eligible item for every other student. A manually graded item
   * enters the coefficient only when every included sheet carries a valid
   * teacher score for it; otherwise the item is excluded, never filled in.
   * Zero is a real score — only an absent or non-numeric value counts as
   * missing. The shared engine picks KR-20 versus Cronbach's alpha and applies
   * the documented minimum-sample policy.
   */
  private reliabilityReport(
    attempts: ExamAttempt[],
    recordByAttempt: Map<string, GradingRecord>,
    snapshot: ExamSnapshot
  ) {
    const sample = buildReliabilitySample(attempts, recordByAttempt, snapshot);
    return A.reliability(sample.items, sample.students);
  }

  /** Option labels with how often each was chosen; null for free-text types. */
  private optionRows(question: SnapshotQuestion | null, choices: any[], answered: number) {
    if (!question) return [];
    let labels: string[] = [];
    let correctIndexes: number[] = [];
    if (question.type === 'mcq' || question.type === 'multi') {
      labels = (question.options || []).map(String);
      correctIndexes = question.type === 'mcq' ? [Number(question.correct)] : (question.correctIndexes || []).map(Number);
    } else if (question.type === 'tf') {
      // A grouped true/false question has no single answer to distribute: each
      // statement is reported on its own instead.
      if (this.isGroupedTf(question)) return [];
      labels = ['درست', 'نادرست'];
      correctIndexes = [question.correct ? 0 : 1];
    } else {
      return [];
    }
    const counts = A.optionFrequency(choices, labels.length);
    return labels.map((label, index) => ({
      index: index,
      label: label,
      count: counts[index] || 0,
      share: A.percent(counts[index] || 0, answered),
      isCorrect: correctIndexes.includes(index)
    }));
  }

  /** The option indexes a stored answer points at, for option frequency. */
  private chosenIndexes(question: SnapshotQuestion | null, answer: any): number[] | null {
    if (!question) return null;
    if (answer === null || answer === undefined || String(answer).trim() === '') return null;
    if (question.type === 'mcq') {
      const index = Number(answer);
      return Number.isInteger(index) ? [index] : null;
    }
    if (question.type === 'multi') {
      return Array.isArray(answer) ? answer.map(Number).filter((value) => Number.isInteger(value)) : null;
    }
    if (question.type === 'tf') {
      // A grouped answer is a statement map, not one درست/نادرست choice.
      if (this.isGroupedTf(question)) return null;
      const value = answer === true || answer === 'true';
      return [value ? 0 : 1];
    }
    return null;
  }

  /** True when a true/false question is the grouped (statement-by-statement) form. */
  private isGroupedTf(question: SnapshotQuestion | null): boolean {
    return !!question && Array.isArray(question.statements) && question.statements.some((row: any) => row && row.id);
  }

  /**
   * Whether a stored answer carries a real choice. A grouped true/false answer is
   * a statement map, so an empty map is unanswered rather than answered.
   */
  private answerPresent(value: unknown): boolean {
    if (value === undefined || value === null || value === '') return false;
    if (typeof value === 'object' && !Array.isArray(value)) {
      const nested = (value as any).statements;
      const map = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : value;
      return Object.keys(map as Record<string, unknown>).some((key) => {
        const given = (map as Record<string, unknown>)[key];
        return given != null && String(given).trim() !== '';
      });
    }
    return String(value).trim() !== '';
  }

  private taxonomyOf(question: SnapshotQuestion | null) {
    const data: any = question || {};
    return {
      grade: String(data.grade || ''),
      branch: String(data.branch || ''),
      field: String(data.field || ''),
      subject: String(data.subject || ''),
      chapter: String(data.chapter || ''),
      topic: String(data.topic || ''),
      skill: String(data.skill || ''),
      difficulty: String(data.difficulty || ''),
      tags: Array.isArray(data.tags) ? data.tags.map(String) : []
    };
  }

  private emptyTaxonomy() {
    return { grade: '', branch: '', field: '', subject: '', chapter: '', topic: '', skill: '', difficulty: '', tags: [] };
  }

  /**
   * Per-student summary: rank, topic strengths and weaknesses from that
   * student's own answers, and their previous attempt in this workspace.
   */
  private studentAnalytics(
    rows: any[],
    questionRows: any[],
    recordByAttempt: Map<string, GradingRecord>,
    attempts: ExamAttempt[]
  ) {
    const questionById = new Map(questionRows.map((row) => [row.questionId, row]));
    const attemptById = new Map(attempts.map((attempt) => [attempt.id, attempt]));
    const ranked = rows
      .filter((row) => row.percentage != null)
      .slice()
      .sort((a, b) => b.percentage - a.percentage);
    const rankByStudent = new Map(ranked.map((row, index) => [row.studentId, index + 1]));

    return rows
      .map((row) => {
        const record = recordByAttempt.get(row.attemptId);
        const details: any = (record && record.details) || {};
        const answers: any[] = Array.isArray(details.questions) ? details.questions : [];
        const attempt = attemptById.get(row.attemptId);
        const snapshot = (attempt && (attempt.snapshot as unknown as ExamSnapshot)) || ({ questions: [] } as any);
        const byId = new Map<string, SnapshotQuestion>(
          ((snapshot.questions || []) as SnapshotQuestion[]).map((question) => [question.id, question] as [string, SnapshotQuestion])
        );
        const topicRows = answers
          .map((answer: any) => {
            const question = byId.get(answer.questionId) || null;
            const meta = questionById.get(answer.questionId);
            return {
              taxonomy: meta ? meta.taxonomy : this.taxonomyOf(question),
              answered: 1,
              correct: answer.isCorrect === true ? 1 : 0,
              accuracy: answer.requiresManual ? null : answer.isCorrect === true ? 100 : 0
            };
          })
          .filter((entry: any) => entry.accuracy != null);
        const topics = A.topicAccuracy(topicRows).map((entry) => Object.assign(entry, { samples: entry.questions }));
        return {
          studentId: row.studentId,
          studentName: row.studentName,
          studentCode: row.studentCode,
          classId: row.classId,
          className: row.className,
          attemptId: row.attemptId,
          status: row.status,
          submittedAt: row.submittedAt,
          score: row.score,
          total: row.total,
          percentage: row.percentage,
          rank: rankByStudent.get(row.studentId) || null,
          pendingManual: row.pendingManual,
          strengths: topics.filter((entry) => entry.accuracy != null && entry.accuracy >= 75).slice(0, 3),
          weaknesses: topics
            .filter((entry) => entry.accuracy != null && entry.accuracy < 60)
            .sort((a, b) => a.accuracy - b.accuracy)
            .slice(0, 3)
        };
      })
      .sort((a, b) => {
        if (a.percentage == null && b.percentage == null) return a.studentName.localeCompare(b.studentName);
        if (a.percentage == null) return 1;
        if (b.percentage == null) return -1;
        return b.percentage - a.percentage;
      });
  }

  /**
   * Average percentage of every earlier published exam the same class sat,
   * oldest first, ending with the current exam. A subject filter keeps only
   * exams of that subject. Empty when the class has no comparable history — the
   * UI says so instead of drawing a fake line.
   *
   * With a class filter the series belongs to that class alone: only exams
   * actually assigned to it become points, and each point averages only the
   * answer sheets of its own students. An exam shared with another class
   * therefore never mixes the other class's results into this trend. Without a
   * filter the series stays workspace-wide, and `scope` says so.
   */
  private async classTrend(
    userId: string,
    exam: Exam,
    classId: string | null,
    range: { from: Date | null; to: Date | null },
    subject: string
  ) {
    const workspaceId = exam.workspaceId;
    const assignments = await this.assignments.find({ where: { workspaceId } });
    const examIds = new Set<string>();
    assignments.forEach((row) => {
      if (classId) {
        // Only an exam delivered to the chosen class belongs to its trend.
        if (row.classId === classId) examIds.add(row.examId);
      } else if (row.classId) {
        examIds.add(row.examId);
      }
    });
    // The exam under analysis is always a candidate when no class is chosen; a
    // class filter keeps it only through its own assignment above.
    if (!classId) examIds.add(exam.id);

    // A student's class for one attempt comes from the assignment that
    // delivered it, falling back to their active membership in this workspace —
    // the same rule the class summary uses. Both relations are workspace-scoped.
    const assignmentById = new Map(assignments.map((row) => [row.id, row]));
    const enrollments = classId
      ? await this.enrollments.find({ where: { workspaceId, status: 'active' } })
      : [];
    const enrolledClass = new Map<string, string>();
    enrollments.forEach((row) => {
      if (row.classId && !enrolledClass.has(row.studentId)) enrolledClass.set(row.studentId, row.classId);
    });
    const classOfAttempt = (attempt: ExamAttempt): string | null => {
      const assignment = assignmentById.get(attempt.assignmentId);
      if (assignment && assignment.classId) return assignment.classId;
      return enrolledClass.get(attempt.studentId) || null;
    };

    const exams = await this.exams.find({ where: { id: In(Array.from(examIds)), workspaceId } });
    const published = exams
      .filter((row) => row.status === 'published' && row.publishedSnapshot)
      // A subject filter narrows the comparison to exams of that subject; the
      // current exam only appears when it belongs to the same subject.
      .filter((row) => (subject ? row.subject === subject : true));
    // One attempts query and one grading query for every published exam in the
    // trend, instead of two per exam. A workspace with 40 published exams used
    // to issue 80 queries just to draw this series; it now issues two.
    const publishedIds = published.map((row) => row.id);
    const allAttempts = publishedIds.length
      ? await this.attempts.find({ where: { examId: In(publishedIds), workspaceId } })
      : [];
    const attemptsByExam = new Map<string, ExamAttempt[]>();
    allAttempts.forEach((attempt) => {
      const list = attemptsByExam.get(attempt.examId);
      if (list) list.push(attempt);
      else attemptsByExam.set(attempt.examId, [attempt]);
    });
    const validByExam = new Map<string, ExamAttempt[]>();
    const validIds: string[] = [];
    published.forEach((row) => {
      const valid = (attemptsByExam.get(row.id) || [])
        .filter((attempt) => VALID_ATTEMPT_STATUSES.includes(attempt.status))
        .filter((attempt) => (classId ? classOfAttempt(attempt) === classId : true));
      if (!valid.length) return;
      validByExam.set(row.id, valid);
      valid.forEach((attempt) => validIds.push(attempt.id));
    });
    const allRecords = validIds.length
      ? await this.grading.find({ where: { attemptId: In(validIds) } })
      : [];
    const recordByAttemptId = new Map(allRecords.map((record) => [record.attemptId, record]));
    const points: any[] = [];
    for (const row of published) {
      const valid = validByExam.get(row.id);
      if (!valid) continue;
      const percentages = valid
        .map((attempt) => recordByAttemptId.get(attempt.id))
        .filter((record): record is GradingRecord => !!record)
        .map((record) => {
          const total = Number(record.maxScore);
          return total > 0 ? U.roundTo((Number(record.total) / total) * 100, 1) : null;
        })
        .filter((value): value is number => value != null);
      if (!percentages.length) continue;
      const date = row.publishedAt || row.createdAt;
      if (!this.inRange(date, range)) continue;
      points.push({
        examId: row.id,
        title: row.title,
        date: date,
        attempts: percentages.length,
        percentage: U.roundTo(percentages.reduce((sum, value) => sum + value, 0) / percentages.length, 1),
        current: row.id === exam.id
      });
    }
    points.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    const trend = A.trendOf(points);
    return {
      available: points.length >= 2,
      points: points,
      delta: trend.delta,
      direction: trend.direction,
      classId: classId,
      /** `class` averages only the chosen class; `workspace` spans all classes. */
      scope: classId ? 'class' : 'workspace'
    };
  }

  /** Every graded attempt of one student inside one workspace, oldest first. */
  private async studentHistory(workspaceId: string, studentId: string) {
    const attempts = await this.attempts.find({ where: { workspaceId, studentId } });
    const valid = attempts.filter((attempt) => VALID_ATTEMPT_STATUSES.includes(attempt.status));
    if (!valid.length) return [];
    const records = await this.grading.find({ where: { attemptId: In(valid.map((attempt) => attempt.id)) } });
    const recordByAttempt = new Map(records.map((record) => [record.attemptId, record]));
    const exams = await this.exams.find({ where: { id: In(Array.from(new Set(valid.map((attempt) => attempt.examId)))) } });
    const examById = new Map(exams.map((row) => [row.id, row]));
    return valid
      .map((attempt) => {
        const record = recordByAttempt.get(attempt.id);
        const exam = examById.get(attempt.examId);
        const total = record ? Number(record.maxScore) : 0;
        return {
          examId: attempt.examId,
          title: exam ? exam.title : '',
          subject: exam ? exam.subject : '',
          date: attempt.submittedAt || attempt.startedAt,
          percentage: record && total > 0 ? U.roundTo((Number(record.total) / total) * 100, 1) : null,
          score: record ? Number(record.total) : null,
          total: total
        };
      })
      .filter((row) => row.percentage != null)
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  }

  private validityNotes(validAttempts: number, taxonomy: { questionCount: number; missing: number }) {
    const notes: string[] = [];
    if (!validAttempts) notes.push('هیچ پاسخ‌برگ معتبری وجود ندارد؛ آمار این صفحه خالی است.');
    else if (validAttempts < A.MIN_SAMPLE) notes.push('نمونه کمتر از ' + U.faNum(A.MIN_SAMPLE) + ' پاسخ‌برگ است؛ اعداد فقط نشانه‌اند.');
    if (taxonomy.missing) notes.push('مبحث/فصل ' + U.faNum(taxonomy.missing) + ' سؤال ثبت نشده است.');
    return notes;
  }
}
