import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { Exam, ExamAttempt, GradingRecord, PublishedResult, Student, Workspace } from '../../database/entities';
import { errors } from '../../common/errors';
import { shared } from '../../shared/engine';
import { contextFor, studentContexts } from '../auth/student-identity';
import { ExamSnapshot, SnapshotQuestion } from '../exams/snapshot';

const U = shared.util;

/** A trend claim needs at least this many released exams. */
const MIN_TREND_SAMPLES = 3;
/** A taxonomy bucket is only judged with this many graded questions. */
const MIN_TOPIC_SAMPLE = shared.analytics.MIN_TOPIC_SAMPLE;
/** Accuracy at or above this is a strength. */
const STRONG_ACCURACY = 75;
/** Accuracy below this is a weakness that deserves practice. */
const WEAK_ACCURACY = 60;
/** A percentage move smaller than this is reported as stable, not a trend. */
const TREND_TOLERANCE = 5;

/** One answer row of a released result, joined to the taxonomy it was asked in. */
interface AnswerRow {
  questionId: string;
  subject: string;
  chapter: string;
  topic: string;
  manual: boolean;
  blank: boolean;
  correct: boolean;
  wrong: boolean;
}

type TaxonomyLevel = 'subject' | 'chapter' | 'topic';

/**
 * The student's own performance across the online exams they actually sat.
 *
 * Only two sources are read: the attempt's frozen snapshot (what was asked and
 * in which subject/chapter/topic) and the *active* published result (the marks a
 * teacher released and has not withdrawn). Everything else — an unfinished
 * attempt, an unreleased or withdrawn sheet, a manually graded question with no
 * correct/incorrect flag — is reported as a limitation instead of being guessed.
 *
 * The student id always comes from the authenticated session; the only input is
 * an optional workspace filter that must be one of the student's own active
 * memberships.
 */
@Injectable()
export class StudentPerformanceService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(GradingRecord) private readonly grading: Repository<GradingRecord>,
    @InjectRepository(PublishedResult) private readonly results: Repository<PublishedResult>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>
  ) {}

  async overview(studentId: string, workspaceId?: string) {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student || student.status !== 'active') throw errors.unauthorized('حساب دانش‌آموز فعال نیست.');

    const contexts = await studentContexts(this.dataSource, student.id);
    let scope = contexts.map((context) => context.workspaceId);
    if (workspaceId) {
      // A workspace the student holds no active membership in is invisible.
      if (!contextFor(contexts, workspaceId)) throw errors.notFound('این فضای کاری برای شما در دسترس نیست.');
      scope = [workspaceId];
    }

    const base = this.emptyOverview(workspaceId || null);
    base.scope.workspaces = scope.length;
    if (!scope.length) return base;

    const attempts = await this.attempts.find({
      where: { studentId: student.id, workspaceId: In(scope) },
      order: { startedAt: 'ASC' }
    });
    if (!attempts.length) return base;

    const attemptIds = attempts.map((attempt) => attempt.id);
    const records = await this.grading.find({ where: { attemptId: In(attemptIds) } });
    const recordByAttempt = new Map(records.map((record) => [record.attemptId, record]));
    // A withdrawn release (the teacher reopened the sheet) is not a result, but
    // it is still reported so the student knows why an exam disappeared.
    const published = await this.results.find({ where: { attemptId: In(attemptIds) } });
    const releasedByAttempt = new Map(
      published.filter((row) => !row.withdrawnAt).map((row) => [row.attemptId, row])
    );
    const withdrawnAttempts = new Set(
      published.filter((row) => !!row.withdrawnAt && !releasedByAttempt.has(row.attemptId)).map((row) => row.attemptId)
    );

    const examIds = Array.from(new Set(attempts.map((attempt) => attempt.examId)));
    const exams = await this.exams.find({ where: { id: In(examIds) } });
    const examById = new Map(exams.map((exam) => [exam.id, exam]));
    const workspaces = await this.workspaces.find({ where: { id: In(scope) } });
    const workspaceById = new Map(workspaces.map((row) => [row.id, row]));

    const notes: string[] = [];
    // One exam is one point of the history: a second sitting of the same exam
    // (another assignment of it) never counts twice.
    const byExam = new Map<string, any>();
    const rowsByExam = new Map<string, AnswerRow[]>();
    let duplicateAttempts = 0;
    let unreleased = 0;
    let withdrawn = 0;

    for (const attempt of attempts) {
      const record = recordByAttempt.get(attempt.id);
      const released = releasedByAttempt.get(attempt.id);
      if (!released) {
        // Only a released sheet is a result the student may see; the rest is
        // counted (so the summary is honest) and left out of the analysis.
        if (withdrawnAttempts.has(attempt.id)) withdrawn += 1;
        else if (record) unreleased += 1;
        continue;
      }
      if (!record || record.status !== 'finalized') {
        unreleased += 1;
        continue;
      }
      const payload: any = released.payload || {};
      const snapshot = attempt.snapshot as unknown as ExamSnapshot;
      const answers = this.answerRows(snapshot, this.answersOf(payload, record));
      const counts = this.counts(answers);
      const exam = examById.get(attempt.examId) || null;
      const total = Number(payload.total != null ? payload.total : record.maxScore) || 0;
      const score = Number(payload.score != null ? payload.score : record.total) || 0;
      const entry = {
        attemptId: attempt.id,
        examId: attempt.examId,
        examTitle: payload.examTitle || (exam && exam.title) || snapshot.title || '',
        examType: (exam && exam.type) || snapshot.type || '',
        subject: (exam && exam.subject) || '',
        grade: (exam && exam.grade) || '',
        workspaceId: attempt.workspaceId,
        workspaceName: (workspaceById.get(attempt.workspaceId) || ({} as Workspace)).name || '',
        date: attempt.submittedAt || attempt.startedAt,
        releasedAt: released.releasedAt,
        score: score,
        total: total,
        percentage: total > 0 ? U.roundTo((score / total) * 100, 1) : null,
        questions: counts.questions,
        correct: counts.correct,
        wrong: counts.wrong,
        blank: counts.blank,
        manual: counts.manual,
        accuracy: counts.gradable > 0 ? U.roundTo((counts.correct / counts.gradable) * 100, 1) : null,
        taxonomy: this.labels(answers)
      };
      if (byExam.has(attempt.examId)) duplicateAttempts += 1;
      byExam.set(attempt.examId, entry);
      rowsByExam.set(attempt.examId, answers);
    }

    const analyzed = Array.from(byExam.values()).sort(
      (a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime()
    );
    // The taxonomy aggregates read exactly the rows of the kept results, so a
    // bucket is measured only from questions that reached the student as a
    // released result.
    const allRows: AnswerRow[] = [];
    analyzed.forEach((entry: any) => allRows.push(...(rowsByExam.get(entry.examId) || [])));

    const totals = this.counts(allRows);
    const missing = {
      subject: allRows.filter((row) => !row.subject).length,
      chapter: allRows.filter((row) => !row.chapter).length,
      topic: allRows.filter((row) => !row.topic).length
    };
    const subjects = this.buckets(allRows, 'subject');
    const chapters = this.buckets(allRows, 'chapter');
    const topics = this.buckets(allRows, 'topic');

    const percentages = analyzed.map((entry: any) => entry.percentage).filter((value: any) => value != null);
    const averagePercentage = percentages.length ? U.roundTo(U.sum(percentages, (v: number) => v) / percentages.length, 1) : null;

    if (duplicateAttempts) {
      notes.push(
        U.faNum(duplicateAttempts) +
          ' تلاش تکراری از آزمونی که قبلاً تحلیل شده بود شمرده نشد؛ هر آزمون یک بار در تاریخچه می‌آید.'
      );
    }
    if (unreleased) {
      notes.push(U.faNum(unreleased) + ' پاسخ‌برگ تصحیح‌شده هنوز توسط معلم منتشر نشده و در تحلیل نیامده است.');
    }
    if (withdrawn) {
      notes.push(U.faNum(withdrawn) + ' نتیجهٔ منتشرشده توسط معلم برای بازبینی پس گرفته شده و فعلاً در تحلیل نیست.');
    }
    if (missing.topic) {
      notes.push(
        'برای ' + U.faNum(missing.topic) + ' سؤال از ' + U.faNum(allRows.length) + ' سؤال، مبحث ثبت نشده است؛ این سؤال‌ها در تحلیل مبحثی نیامده‌اند.'
      );
    }

    const summary = {
      attempts: attempts.length,
      inProgress: attempts.filter((attempt) => attempt.status === 'in_progress').length,
      submitted: attempts.filter((attempt) => ['submitted', 'expired', 'graded'].includes(attempt.status)).length,
      graded: attempts.filter((attempt) => {
        const record = recordByAttempt.get(attempt.id);
        return !!record && record.status === 'finalized';
      }).length,
      pendingManual: attempts.filter((attempt) => {
        const record = recordByAttempt.get(attempt.id);
        return !!record && record.status === 'pending_manual';
      }).length,
      pendingRelease: attempts.filter((attempt) => {
        const record = recordByAttempt.get(attempt.id);
        return !!record && record.status === 'finalized' && !releasedByAttempt.get(attempt.id);
      }).length,
      analyzable: analyzed.length,
      averagePercentage: averagePercentage,
      averageSuccessRate: totals.gradable > 0 ? U.roundTo((totals.correct / totals.gradable) * 100, 1) : null,
      questions: totals.questions,
      correct: totals.correct,
      wrong: totals.wrong,
      blank: totals.blank,
      manual: totals.manual
    };

    return {
      generatedAt: new Date().toISOString(),
      scope: { workspaceId: workspaceId || null, workspaces: scope.length },
      summary: summary,
      timeline: analyzed.map((entry: any) => ({
        attemptId: entry.attemptId,
        examId: entry.examId,
        examTitle: entry.examTitle,
        examType: entry.examType,
        subject: entry.subject,
        workspaceName: entry.workspaceName,
        date: entry.date,
        percentage: entry.percentage,
        score: entry.score,
        total: entry.total,
        correct: entry.correct,
        wrong: entry.wrong,
        blank: entry.blank,
        manual: entry.manual
      })),
      trend: this.trend(analyzed),
      taxonomy: {
        questions: totals.questions,
        missing: missing,
        subjects: subjects,
        chapters: chapters,
        topics: topics,
        limitations: this.taxonomyLimitations(allRows.length, missing, totals)
      },
      strengths: {
        subjects: this.pick(subjects, 'strong'),
        chapters: this.pick(chapters, 'strong'),
        topics: this.pick(topics, 'strong')
      },
      weaknesses: {
        subjects: this.pick(subjects, 'weak'),
        chapters: this.pick(chapters, 'weak'),
        topics: this.pick(topics, 'weak')
      },
      recommendations: this.recommendations(topics, chapters, subjects, analyzed.length),
      exams: analyzed
        .slice()
        .reverse()
        .map((entry: any) => ({
          attemptId: entry.attemptId,
          examId: entry.examId,
          examTitle: entry.examTitle,
          examType: entry.examType,
          subject: entry.subject,
          grade: entry.grade,
          workspaceName: entry.workspaceName,
          date: entry.date,
          releasedAt: entry.releasedAt,
          score: entry.score,
          total: entry.total,
          percentage: entry.percentage,
          questions: entry.questions,
          correct: entry.correct,
          wrong: entry.wrong,
          blank: entry.blank,
          manual: entry.manual,
          accuracy: entry.accuracy,
          taxonomy: entry.taxonomy
        })),
      limits: { minTrendSamples: MIN_TREND_SAMPLES, minSample: MIN_TOPIC_SAMPLE },
      notes: notes
    };
  }

  // ---------------------------------------------------------------- internals

  private emptyOverview(workspaceId: string | null) {
    return {
      generatedAt: new Date().toISOString(),
      scope: { workspaceId: workspaceId, workspaces: 0 },
      summary: {
        attempts: 0,
        inProgress: 0,
        submitted: 0,
        graded: 0,
        pendingManual: 0,
        pendingRelease: 0,
        analyzable: 0,
        averagePercentage: null,
        averageSuccessRate: null,
        questions: 0,
        correct: 0,
        wrong: 0,
        blank: 0,
        manual: 0
      },
      timeline: [] as any[],
      trend: this.trend([]),
      taxonomy: {
        questions: 0,
        missing: { subject: 0, chapter: 0, topic: 0 },
        subjects: [] as any[],
        chapters: [] as any[],
        topics: [] as any[],
        limitations: ['هنوز نتیجهٔ منتشرشده‌ای برای تحلیل درس، فصل و مبحث وجود ندارد.']
      },
      strengths: { subjects: [], chapters: [], topics: [] },
      weaknesses: { subjects: [], chapters: [], topics: [] },
      recommendations: { items: [], note: 'پس از انتشار نتیجهٔ نخستین آزمون، پیشنهادها بر پایهٔ دادهٔ واقعی ساخته می‌شود.' },
      exams: [] as any[],
      limits: { minTrendSamples: MIN_TREND_SAMPLES, minSample: MIN_TOPIC_SAMPLE },
      notes: [] as string[]
    };
  }

  /**
   * The released payload carries the answer wording and the correctness flag;
   * an older release may only have the grading record, which stores the same
   * per-question rows.
   */
  private answersOf(payload: any, record: GradingRecord | undefined | null): any[] {
    const fromPayload = Array.isArray(payload && payload.answers) ? payload.answers : [];
    if (fromPayload.length) return fromPayload;
    const details: any = (record && record.details) || {};
    return Array.isArray(details.questions) ? details.questions : [];
  }

  private answerRows(snapshot: ExamSnapshot, answers: any[]): AnswerRow[] {
    const byId = new Map((snapshot && snapshot.questions ? snapshot.questions : []).map((question) => [question.id, question]));
    return (answers || []).map((row: any) => {
      const question = (byId.get(row.questionId) as SnapshotQuestion) || null;
      const manual = row.requiresManual === true;
      const blank = !manual && this.isBlank(row.answer);
      return {
        questionId: row.questionId,
        subject: this.field(question, 'subject'),
        chapter: this.field(question, 'chapter'),
        topic: this.field(question, 'topic'),
        manual: manual,
        blank: blank,
        correct: !manual && !blank && row.isCorrect === true,
        wrong: !manual && !blank && row.isCorrect === false
      };
    });
  }

  private field(question: SnapshotQuestion | null, name: 'subject' | 'chapter' | 'topic'): string {
    const data: any = question || {};
    return String(data[name] == null ? '' : data[name]).trim();
  }

  private isBlank(answer: unknown): boolean {
    if (answer === null || answer === undefined) return true;
    if (Array.isArray(answer)) return answer.length === 0;
    if (typeof answer === 'object') {
      const values = Object.values(answer as Record<string, unknown>);
      return !values.length || values.every((value) => value == null || String(value).trim() === '');
    }
    return String(answer).trim() === '';
  }

  private counts(rows: AnswerRow[]) {
    const out = { questions: 0, correct: 0, wrong: 0, blank: 0, manual: 0, gradable: 0 };
    (rows || []).forEach((row) => {
      out.questions += 1;
      if (row.manual) out.manual += 1;
      else if (row.correct) out.correct += 1;
      else if (row.wrong) out.wrong += 1;
      else out.blank += 1;
    });
    out.gradable = out.correct + out.wrong + out.blank;
    return out;
  }

  /** Distinct taxonomy labels an exam touched, for the per-exam detail. */
  private labels(rows: AnswerRow[]) {
    const unique = (values: string[]) => Array.from(new Set(values.filter(Boolean)));
    return {
      subjects: unique(rows.map((row) => row.subject)),
      chapters: unique(rows.map((row) => row.chapter)),
      topics: unique(rows.map((row) => row.topic))
    };
  }

  /**
   * Accuracy per subject, chapter or topic. A question whose taxonomy is not
   * filled in is never attributed to an "unknown" bucket; it is reported in
   * `missing` instead, so a half-classified question cannot skew a conclusion.
   */
  private buckets(rows: AnswerRow[], level: TaxonomyLevel) {
    const groups = new Map<string, any>();
    (rows || []).forEach((row) => {
      if (!row.subject) return;
      if (level !== 'subject' && !row.chapter) return;
      if (level === 'topic' && !row.topic) return;
      const name = level === 'subject' ? row.subject : level === 'chapter' ? row.chapter : row.topic;
      const key = level === 'subject' ? row.subject : [row.subject, row.chapter, name].join('|');
      if (!groups.has(key)) {
        groups.set(key, {
          name: name,
          subject: row.subject,
          chapter: level === 'subject' ? '' : row.chapter,
          questions: 0,
          correct: 0,
          wrong: 0,
          blank: 0,
          manual: 0,
          samples: 0
        });
      }
      const entry = groups.get(key);
      entry.questions += 1;
      if (row.manual) entry.manual += 1;
      else if (row.correct) entry.correct += 1;
      else if (row.wrong) entry.wrong += 1;
      else entry.blank += 1;
    });
    return Array.from(groups.values())
      .map((entry) => {
        entry.samples = entry.correct + entry.wrong + entry.blank;
        return Object.assign(entry, {
          accuracy: entry.samples > 0 ? U.roundTo((entry.correct / entry.samples) * 100, 1) : null
        });
      })
      .sort((a: any, b: any) => {
        const left = a.accuracy == null ? 101 : a.accuracy;
        const right = b.accuracy == null ? 101 : b.accuracy;
        return left - right || b.samples - a.samples;
      });
  }

  private pick(rows: any[], kind: 'strong' | 'weak') {
    return rows
      .filter(
        (row) =>
          row.accuracy != null &&
          row.samples >= MIN_TOPIC_SAMPLE &&
          (kind === 'strong' ? row.accuracy >= STRONG_ACCURACY : row.accuracy < WEAK_ACCURACY)
      )
      .slice()
      .sort((a, b) => (kind === 'strong' ? b.accuracy - a.accuracy : a.accuracy - b.accuracy))
      .slice(0, 5);
  }

  /**
   * Rule-based suggestions, each one tied to a measured bucket with a large
   * enough sample. With no such bucket the note says why instead of inventing
   * advice.
   */
  private recommendations(topics: any[], chapters: any[], subjects: any[], analyzed: number) {
    if (!analyzed) {
      return {
        items: [] as any[],
        note: 'تا زمانی که نتیجهٔ دست‌کم یک آزمون منتشر نشود، پیشنهاد آموزشی ساخته نمی‌شود.'
      };
    }
    const items: any[] = [];
    const suggestedChapters = new Set<string>();
    topics
      .filter((row) => row.accuracy != null && row.samples >= MIN_TOPIC_SAMPLE && row.accuracy < WEAK_ACCURACY)
      .slice(0, 3)
      .forEach((row) => {
        suggestedChapters.add(row.chapter);
        items.push({
          kind: 'topic',
          title: 'تمرین بیشتر در مبحث «' + row.name + '»',
          detail:
            U.faNum(row.wrong + row.blank) +
            ' پاسخ نادرست یا بی‌پاسخ از ' +
            U.faNum(row.samples) +
            ' سؤال این مبحث (دقت ' +
            U.faNum(row.accuracy) +
            '٪).',
          accuracy: row.accuracy,
          samples: row.samples
        });
      });
    chapters
      .filter(
        (row) =>
          row.accuracy != null &&
          row.samples >= MIN_TOPIC_SAMPLE &&
          row.accuracy < WEAK_ACCURACY &&
          !suggestedChapters.has(row.name)
      )
      .slice(0, 2)
      .forEach((row) => {
        items.push({
          kind: 'chapter',
          title: 'مرور فصل «' + row.name + '»',
          detail:
            'دقت ' +
            U.faNum(row.accuracy) +
            '٪ در ' +
            U.faNum(row.samples) +
            ' سؤال این فصل' +
            (row.subject ? ' (درس ' + row.subject + ')' : '') +
            '.',
          accuracy: row.accuracy,
          samples: row.samples
        });
      });
    subjects
      .filter((row) => row.accuracy != null && row.samples >= MIN_TOPIC_SAMPLE && row.accuracy >= STRONG_ACCURACY)
      .slice(0, 2)
      .forEach((row) => {
        items.push({
          kind: 'subject',
          title: 'حفظ روند مثبت در درس «' + row.name + '»',
          detail: 'دقت ' + U.faNum(row.accuracy) + '٪ در ' + U.faNum(row.samples) + ' سؤال این درس.',
          accuracy: row.accuracy,
          samples: row.samples
        });
      });
    topics
      .filter((row) => row.accuracy != null && row.samples >= MIN_TOPIC_SAMPLE && row.accuracy >= STRONG_ACCURACY)
      .slice(0, 1)
      .forEach((row) => {
        items.push({
          kind: 'strength',
          title: 'حفظ روند مثبت در مبحث «' + row.name + '»',
          detail: 'دقت ' + U.faNum(row.accuracy) + '٪ در ' + U.faNum(row.samples) + ' سؤال این مبحث.',
          accuracy: row.accuracy,
          samples: row.samples
        });
      });
    return {
      items: items.slice(0, 6),
      note: items.length
        ? ''
        : 'با دادهٔ فعلی هیچ مبحث یا فصلی با نمونهٔ کافی زیر آستانهٔ ' +
          U.faNum(WEAK_ACCURACY) +
          '٪ نیست؛ برای پیشنهاد دقیق‌تر، آزمون‌های بیشتری لازم است.'
    };
  }

  private trend(analyzed: any[]) {
    const points = (analyzed || []).filter((entry) => entry.percentage != null);
    if (points.length < MIN_TREND_SAMPLES) {
      return {
        available: false,
        samples: points.length,
        minSamples: MIN_TREND_SAMPLES,
        delta: null,
        direction: 'none',
        first: points.length ? points[0].percentage : null,
        last: points.length ? points[points.length - 1].percentage : null,
        average: null,
        message: points.length
          ? 'برای تشخیص روند، دست‌کم ' +
            U.faNum(MIN_TREND_SAMPLES) +
            ' آزمون منتشرشده لازم است؛ فعلاً ' +
            U.faNum(points.length) +
            ' آزمون قابل تحلیل دارید.'
          : 'هنوز نتیجهٔ منتشرشده‌ای برای تحلیل روند وجود ندارد.'
      };
    }
    const first = Number(points[0].percentage);
    const last = Number(points[points.length - 1].percentage);
    const average = U.roundTo(U.sum(points, (entry: any) => Number(entry.percentage)) / points.length, 1);
    const delta = U.roundTo(last - first, 1);
    const direction = delta > TREND_TOLERANCE ? 'up' : delta < -TREND_TOLERANCE ? 'down' : 'flat';
    const message =
      direction === 'up'
        ? 'عملکرد شما از اولین آزمون تا آخرین آزمون ' + U.faNum(Math.abs(delta)) + ' درصد بهتر شده است.'
        : direction === 'down'
          ? 'عملکرد شما از اولین آزمون تا آخرین آزمون ' + U.faNum(Math.abs(delta)) + ' درصد افت کرده است.'
          : 'عملکرد شما در این بازه تقریباً ثابت مانده است.';
    return {
      available: true,
      samples: points.length,
      minSamples: MIN_TREND_SAMPLES,
      delta: delta,
      direction: direction,
      first: first,
      last: last,
      average: average,
      message: message
    };
  }

  private taxonomyLimitations(questions: number, missing: any, totals: any) {
    const notes: string[] = [];
    if (!questions) return ['هنوز سؤالی برای تحلیل درس، فصل و مبحث وجود ندارد.'];
    if (missing.topic) {
      notes.push(
        U.faNum(missing.topic) + ' سؤال بدون مبحث ثبت‌شده است و در تحلیل مبحثی شمرده نشد.'
      );
    }
    if (missing.chapter) notes.push(U.faNum(missing.chapter) + ' سؤال فصل ثبت‌شده ندارد.');
    if (missing.subject) notes.push(U.faNum(missing.subject) + ' سؤال درس ثبت‌شده ندارد.');
    if (totals.manual) {
      notes.push(
        U.faNum(totals.manual) + ' سؤال تشریحی با نمرهٔ دستی معلم است؛ در درصد پاسخ صحیح شمرده نمی‌شود.'
      );
    }
    return notes;
  }
}
