import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Read-only operational analytics for the super-admin dashboard.
 *
 * Every number here is a live aggregate over a real table; nothing is cached,
 * estimated or invented. When a source does not exist the endpoint fails rather
 * than answering with a fabricated zero, and the UI renders a metric as
 * «در دسترس نیست» only when the API explicitly returns null.
 *
 * This service never writes: it has no repository with a save/update/delete
 * call and only issues SELECT statements.
 */

export type TrendRange = 'day' | 'week' | 'month';

const TREND_CONFIG: Record<TrendRange, { unit: 'day' | 'week' | 'month'; buckets: number }> = {
  day: { unit: 'day', buckets: 14 },
  week: { unit: 'week', buckets: 12 },
  month: { unit: 'month', buckets: 6 }
};

/** Audit actions that are useful and safe to show in the activity feed. */
const ACTIVITY_ACTIONS = [
  'admin.bootstrap.created',
  'admin.teacher.approved',
  'admin.teacher.rejected',
  'admin.teacher.suspended',
  'admin.teacher.reactivated',
  'admin.teacher.deleted',
  'admin.reauth.granted',
  'admin.reauth.failed',
  'admin.export.teachers',
  'admin.export.students',
  'admin.export.questions',
  'admin.ai_quota.updated',
  'auth.events.purged',
  'auth.teacher.login',
  'auth.password.changed',
  'question.published_by_admin',
  'question.unpublished_by_admin',
  'question.updated_by_admin',
  'question.archived_by_admin',
  'question.owner_changed_by_admin',
  'question.duplicate_withdrawn',
  'exam.duplicate_withdrawn',
  'game.duplicate_withdrawn'
];

const ACTIVITY_LABELS: Record<string, string> = {
  'admin.bootstrap.created': 'ایجاد نخستین حساب مدیر کل',
  'admin.teacher.approved': 'تأیید حساب معلم',
  'admin.teacher.rejected': 'رد درخواست معلم',
  'admin.teacher.suspended': 'تعلیق حساب معلم',
  'admin.teacher.reactivated': 'فعال‌سازی مجدد معلم',
  'admin.teacher.deleted': 'حذف امن حساب معلم',
  'admin.reauth.granted': 'تأیید مجدد هویت مدیر',
  'admin.reauth.failed': 'تلاش ناموفق برای تأیید هویت مدیر',
  'admin.export.teachers': 'خروجی CSV فهرست معلمان',
  'admin.export.students': 'خروجی CSV فهرست دانش‌آموزان',
  'admin.export.questions': 'خروجی CSV بانک سؤال',
  'admin.ai_quota.updated': 'تغییر سهمیه هوش مصنوعی',
  'auth.events.purged': 'پاک‌سازی دوره‌ای رویدادهای احراز هویت',
  'auth.teacher.login': 'ورود معلم به سامانه',
  'auth.password.changed': 'تغییر گذرواژه',
  'question.published_by_admin': 'انتشار سؤال توسط مدیر',
  'question.unpublished_by_admin': 'خروج سؤال از انتشار توسط مدیر',
  'question.updated_by_admin': 'ویرایش سؤال توسط مدیر',
  'question.archived_by_admin': 'بایگانی سؤال توسط مدیر',
  'question.owner_changed_by_admin': 'انتقال مالکیت سؤال',
  'question.duplicate_withdrawn': 'کنارگذاری سؤال تکراری',
  'exam.duplicate_withdrawn': 'کنارگذاری آزمون تکراری',
  'game.duplicate_withdrawn': 'کنارگذاری بازی تکراری'
};

export interface DashboardAlert {
  key: string;
  tone: 'orange' | 'red' | 'violet' | 'green';
  title: string;
  description: string;
  count: number;
  /** A real, existing destination. `null` means there is no page yet. */
  target: string | null;
}

function normalizeRange(value: unknown): TrendRange {
  const text = String(value || '');
  return text === 'week' || text === 'month' ? text : 'day';
}

function bucketStart(unit: 'day' | 'week' | 'month', input: Date): Date {
  const date = new Date(Date.UTC(input.getUTCFullYear(), input.getUTCMonth(), input.getUTCDate()));
  if (unit === 'week') {
    const offset = (date.getUTCDay() + 6) % 7; // Monday as the first day.
    date.setUTCDate(date.getUTCDate() - offset);
  } else if (unit === 'month') {
    date.setUTCDate(1);
  }
  return date;
}

function previousBucket(unit: 'day' | 'week' | 'month', input: Date): Date {
  const date = new Date(input.getTime());
  if (unit === 'day') date.setUTCDate(date.getUTCDate() - 1);
  else if (unit === 'week') date.setUTCDate(date.getUTCDate() - 7);
  else date.setUTCMonth(date.getUTCMonth() - 1);
  return date;
}

function nextBucket(unit: 'day' | 'week' | 'month', input: Date): Date {
  const date = new Date(input.getTime());
  if (unit === 'day') date.setUTCDate(date.getUTCDate() + 1);
  else if (unit === 'week') date.setUTCDate(date.getUTCDate() + 7);
  else date.setUTCMonth(date.getUTCMonth() + 1);
  return date;
}

@Injectable()
export class AdminAnalyticsService {
  constructor(private readonly dataSource: DataSource) {}

  /** The whole dashboard in one round trip: counts, trends and alerts. */
  async dashboard(rangeInput?: unknown) {
    const range = normalizeRange(rangeInput);
    const checkedAt = new Date();
    const counts = await this.counts();
    const trends = await this.trends(range);

    const teachers = {
      total: counts.teachers_total,
      pending: counts.teachers_pending,
      active: counts.teachers_active,
      suspended: counts.teachers_suspended,
      rejected: counts.teachers_rejected
    };
    const students = { total: counts.students_total, active: counts.students_active };
    const reports = { open: counts.reports_open };
    const ai = { requests24h: counts.ai_requests_24h, errors24h: counts.ai_errors_24h };
    const duplicates = { pending: counts.duplicates_pending };

    return {
      generatedAt: checkedAt.toISOString(),
      range,
      health: { database: 'ok', checkedAt: checkedAt.toISOString() },
      users: {
        teachers,
        students,
        workspaces: { total: counts.workspaces_total },
        classes: { total: counts.classes_total }
      },
      content: {
        questions: { active: counts.questions_active, published: counts.questions_published },
        exams: { published: counts.exams_published },
        games: { published: counts.games_published, shared: counts.games_shared }
      },
      attempts: {
        total: counts.attempts_total,
        submitted: counts.attempts_submitted,
        inProgress: counts.attempts_in_progress
      },
      answerSheets: { released: counts.answer_sheets },
      reports,
      ai,
      duplicates,
      trends,
      alerts: this.alerts({ teachers, reports, ai, duplicates, health: 'ok' }),
      notes: {
        teachers: 'حساب‌های غیرمدیر با وضعیت غیرحذف‌شده',
        students: 'هویت‌های سراسری دانش‌آموز (بدون داده شناسنامه‌ای)',
        questions: 'سؤال‌های فعال؛ «منتشرشده» یعنی حاضر در بانک مشترک',
        exams: 'آزمون‌هایی که وضعیت منتشرشده دارند',
        games: 'بازی‌های منتشرشده و نسخه‌های اشتراکی فعال',
        attempts: 'همه پاسخ‌برگ‌های در جریان آزمون',
        answerSheets: 'پاسخ‌برگ‌های منتشرشده که برگشت نخورده‌اند',
        ai: 'رویدادهای مصرف هوش مصنوعی در ۲۴ ساعت گذشته',
        duplicates: 'جفت‌های تکراری گزارش‌شده در انتظار بررسی'
      }
    };
  }

  private async counts(): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(`
      SELECT
        (SELECT count(*) FROM users WHERE is_platform_admin = false AND status <> 'deleted')::int AS teachers_total,
        (SELECT count(*) FROM users WHERE is_platform_admin = false AND status = 'pending')::int AS teachers_pending,
        (SELECT count(*) FROM users WHERE is_platform_admin = false AND status = 'active')::int AS teachers_active,
        (SELECT count(*) FROM users WHERE is_platform_admin = false AND status = 'suspended')::int AS teachers_suspended,
        (SELECT count(*) FROM users WHERE is_platform_admin = false AND status = 'rejected')::int AS teachers_rejected,
        (SELECT count(*) FROM students)::int AS students_total,
        (SELECT count(*) FROM students WHERE status = 'active')::int AS students_active,
        (SELECT count(*) FROM workspaces WHERE status <> 'archived')::int AS workspaces_total,
        (SELECT count(*) FROM classes)::int AS classes_total,
        (SELECT count(*) FROM questions WHERE status = 'active')::int AS questions_active,
        (SELECT count(*) FROM questions WHERE status = 'active' AND visibility = 'shared' AND publish_status = 'published')::int AS questions_published,
        (SELECT count(*) FROM exams WHERE status = 'published')::int AS exams_published,
        (SELECT count(*) FROM games WHERE status = 'published')::int AS games_published,
        (SELECT count(*) FROM games WHERE status = 'published' AND visibility = 'shared' AND publication_state = 'active')::int AS games_shared,
        (SELECT count(*) FROM exam_attempts)::int AS attempts_total,
        (SELECT count(*) FROM exam_attempts WHERE status = 'submitted')::int AS attempts_submitted,
        (SELECT count(*) FROM exam_attempts WHERE status = 'in_progress')::int AS attempts_in_progress,
        (SELECT count(*) FROM published_results WHERE withdrawn_at IS NULL)::int AS answer_sheets,
        (SELECT count(*) FROM question_reports WHERE status = 'open')::int AS reports_open,
        (SELECT count(*) FROM ai_usage_events WHERE created_at >= now() - interval '24 hours')::int AS ai_requests_24h,
        (SELECT count(*) FROM ai_usage_events WHERE created_at >= now() - interval '24 hours' AND status IN ('failed', 'rejected'))::int AS ai_errors_24h,
        (SELECT count(*) FROM content_duplicates WHERE status = 'reported')::int AS duplicates_pending
    `);
    return (rows && rows[0]) || {};
  }

  /**
   * Time series over real timestamps only. Each bucket is a genuine UTC period;
   * a bucket with no rows is a real zero, not an estimate.
   */
  private async trends(range: TrendRange) {
    const config = TREND_CONFIG[range];
    const current = bucketStart(config.unit, new Date());
    let start = current;
    for (let index = 1; index < config.buckets; index += 1) start = previousBucket(config.unit, start);

    const buckets: { start: string; label: string; signups: number; attempts: number; questions: number }[] = [];
    let cursor = start;
    for (let index = 0; index < config.buckets; index += 1) {
      buckets.push({ start: cursor.toISOString(), label: cursor.toISOString().slice(0, 10), signups: 0, attempts: 0, questions: 0 });
      cursor = nextBucket(config.unit, cursor);
    }
    const byDay = new Map(buckets.map((bucket) => [bucket.label, bucket]));

    const [signups, attempts, questions] = await Promise.all([
      this.dataSource.query(
        `SELECT date_trunc($1, created_at) AS bucket, count(*)::int AS n
           FROM users
          WHERE is_platform_admin = false AND created_at >= $2
          GROUP BY 1`,
        [config.unit, start]
      ),
      this.dataSource.query(
        `SELECT date_trunc($1, created_at) AS bucket, count(*)::int AS n
           FROM exam_attempts
          WHERE created_at >= $2
          GROUP BY 1`,
        [config.unit, start]
      ),
      this.dataSource.query(
        `SELECT date_trunc($1, created_at) AS bucket, count(*)::int AS n
           FROM questions
          WHERE created_at >= $2
          GROUP BY 1`,
        [config.unit, start]
      )
    ]);

    const apply = (rows: any[], field: 'signups' | 'attempts' | 'questions') => {
      for (const row of rows || []) {
        const bucket = byDay.get(new Date(row.bucket).toISOString().slice(0, 10));
        if (bucket) bucket[field] = Number(row.n) || 0;
      }
    };
    apply(signups, 'signups');
    apply(attempts, 'attempts');
    apply(questions, 'questions');

    return {
      range,
      unit: config.unit,
      buckets,
      totals: {
        signups: buckets.reduce((sum, bucket) => sum + bucket.signups, 0),
        attempts: buckets.reduce((sum, bucket) => sum + bucket.attempts, 0),
        questions: buckets.reduce((sum, bucket) => sum + bucket.questions, 0)
      }
    };
  }

  private alerts(input: {
    teachers: { pending: number };
    reports: { open: number };
    ai: { errors24h: number };
    duplicates: { pending: number };
    health: string;
  }): DashboardAlert[] {
    const list: DashboardAlert[] = [];
    if (input.health !== 'ok') {
      list.push({
        key: 'database-health',
        tone: 'red',
        title: 'سلامت پایگاه داده',
        description: 'ارتباط با پایگاه داده در وضعیت مورد انتظار نیست.',
        count: 1,
        target: null
      });
    }
    if (input.teachers.pending > 0) {
      list.push({
        key: 'pending-teachers',
        tone: 'orange',
        title: 'معلمان در انتظار تأیید',
        description: 'درخواست‌های ثبت‌نام منتظر تصمیم مدیر کل هستند.',
        count: input.teachers.pending,
        target: 'teachers:pending'
      });
    }
    if (input.reports.open > 0) {
      list.push({
        key: 'open-reports',
        tone: 'red',
        title: 'گزارش‌های باز',
        description: 'گزارش تخلف یا اشکال محتوایی در انتظار بازبینی است.',
        count: input.reports.open,
        target: 'moderation'
      });
    }
    if (input.ai.errors24h > 0) {
      list.push({
        key: 'ai-errors',
        tone: 'red',
        title: 'خطاهای هوش مصنوعی',
        description: 'درخواست‌های ناموفق هوش مصنوعی در ۲۴ ساعت گذشته.',
        count: input.ai.errors24h,
        target: null
      });
    }
    if (input.duplicates.pending > 0) {
      list.push({
        key: 'duplicates',
        tone: 'violet',
        title: 'محتوای تکراری در انتظار بررسی',
        description: 'جفت‌های مشابه گزارش‌شده که هنوز بررسی نشده‌اند.',
        count: input.duplicates.pending,
        target: null
      });
    }
    return list;
  }

  /**
   * Recent administrative activity. Only an allowlisted set of actions is
   * returned and only the actor's name/email is joined — no student identity
   * and no event metadata (which may carry moderation notes) leaves the API.
   */
  async activity(limitInput?: unknown) {
    const requested = Number(limitInput);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 100) : 20;
    const rows = await this.dataSource.query(
      `SELECT e.created_at, e.action, e.entity, e.entity_id, u.name AS actor_name, u.email AS actor_email
         FROM audit_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
        WHERE e.action = ANY($1::text[])
        ORDER BY e.created_at DESC
        LIMIT $2`,
      [ACTIVITY_ACTIONS, limit]
    );
    return (rows || []).map((row: any) => ({
      action: row.action,
      label: ACTIVITY_LABELS[row.action] || row.action,
      entity: row.entity || '',
      entityId: row.entity_id || '',
      actorName: row.actor_name || '',
      actorEmail: row.actor_email || '',
      createdAt: row.created_at
    }));
  }
}
