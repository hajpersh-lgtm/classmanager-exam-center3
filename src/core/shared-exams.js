/*
 * Shared exam bank («بانک آزمون همکاران») — pure helpers.
 *
 * The server owns every rule (publication, ownership, copying); this module
 * only shapes what the browser sends and shows. It is deliberately DOM-free so
 * the filters, the publication form and the designer label can be tested
 * without a browser.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const DIFFICULTIES = ['آسان', 'متوسط', 'دشوار'];
  const TYPE_LABELS = { graded: 'نمره‌دار', practice: 'تمرینی' };
  const STATUS_LABELS = { published: 'منتشرشده', withdrawn: 'لغو انتشار', removed: 'حذف‌شده' };
  const STATUS_TONES = { published: 'green', withdrawn: 'orange', removed: 'gray' };

  function text(value, max) {
    const clean = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return max ? clean.slice(0, max) : clean;
  }

  /**
   * The query string the bank list expects. Empty filters are dropped, so a
   * cleared box never becomes `?grade=` (which the server would treat as a
   * filter for the empty value).
   */
  function buildQuery(filters) {
    const data = filters || {};
    const keys = ['q', 'grade', 'field', 'subject', 'chapter', 'topic', 'difficulty', 'type', 'sort', 'page', 'pageSize', 'workspaceId'];
    const parts = [];
    keys.forEach((key) => {
      const value = text(data[key], 160);
      if (!value) return;
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /** Publication form rules, mirroring the server's own validation. */
  function validatePublishDraft(draft) {
    const data = draft || {};
    const errors = [];
    if (!text(data.title, 200)) errors.push('عنوان آزمون الزامی است.');
    if (!text(data.subject, 120)) errors.push('درس آزمون را انتخاب کنید.');
    if (data.difficulty && DIFFICULTIES.indexOf(text(data.difficulty)) < 0) {
      errors.push('سطح دشواری باید آسان، متوسط یا دشوار باشد.');
    }
    if (text(data.description).length > 4000) errors.push('توضیحات بیش از حد طولانی است.');
    return errors;
  }

  /**
   * The designer's display name — and nothing else. The bank payload carries no
   * national code, phone or email, and this helper reads only the name so a
   * wider object can never leak private fields into the page.
   */
  function designerName(row) {
    const designer = row && row.designer;
    const name = designer && typeof designer === 'object' ? designer.name : '';
    return text(name, 160) || 'معلم همکار';
  }

  function metaChips(row) {
    const data = row || {};
    const chips = [];
    if (data.grade) chips.push('پایه ' + text(data.grade, 60));
    if (data.field) chips.push(text(data.field, 120));
    if (data.subject) chips.push(text(data.subject, 120));
    if (data.chapter) chips.push(text(data.chapter, 160));
    if (data.topic) chips.push(text(data.topic, 160));
    return chips;
  }

  function typeLabel(type) {
    return TYPE_LABELS[type] || 'نمره‌دار';
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] || 'منتشرشده';
  }

  function statusTone(status) {
    return STATUS_TONES[status] || 'gray';
  }

  // ------------------------------------------------------------- versioning

  const UPDATE_STATUS_LABELS = { pending: 'در انتظار بررسی', accepted: 'پذیرفته‌شده', declined: 'رد شده' };
  const UPDATE_STATUS_TONES = { pending: 'orange', accepted: 'green', declined: 'gray' };

  /** Persian labels for the fields a version comparison can report. */
  const DIFF_FIELD_LABELS = {
    title: 'عنوان آزمون',
    description: 'توضیحات',
    grade: 'پایه',
    field: 'رشته',
    subject: 'درس',
    chapter: 'فصل',
    topic: 'مبحث',
    type: 'نوع آزمون',
    difficulty: 'سطح دشواری',
    durationMinutes: 'مدت آزمون',
    questionCount: 'تعداد سؤال',
    totalScore: 'مجموع بارم',
    text: 'متن سؤال',
    options: 'گزینه‌ها',
    pairs: 'جفت‌های تطبیق',
    correct: 'پاسخ صحیح',
    points: 'بارم سؤال',
    explanation: 'توضیح پاسخ',
    mediaUrl: 'رسانه'
  };

  function num(value) {
    const util = CM.util;
    const n = Number(value);
    return util && util.faNum ? util.faNum(Number.isFinite(n) ? n : 0) : String(value == null ? '' : value);
  }

  function versionLabel(version) {
    const n = Math.max(1, Math.floor(Number(version) || 1));
    return 'نسخه ' + num(n);
  }

  function updateStatusLabel(status) {
    return UPDATE_STATUS_LABELS[status] || 'در انتظار بررسی';
  }

  function updateStatusTone(status) {
    return UPDATE_STATUS_TONES[status] || 'orange';
  }

  function diffFieldLabel(field) {
    return DIFF_FIELD_LABELS[field] || String(field == null ? '' : field);
  }

  /** One value of a comparison, worded for reading — never a raw JSON blob. */
  function diffValueText(value) {
    if (value === null || value === undefined || value === '') return '—';
    if (Array.isArray(value)) {
      const parts = value.filter((item) => item !== null && item !== undefined && String(item).trim() !== '');
      return parts.length ? parts.map((item) => String(item)).join(' / ') : '—';
    }
    if (typeof value === 'boolean') return value ? 'درست' : 'نادرست';
    if (typeof value === 'number') return num(value);
    return String(value);
  }

  /** A one-line Persian summary of what a comparison found. */
  function diffSummary(diff) {
    const counts = (diff && diff.counts) || {};
    const parts = [];
    if (counts.added) parts.push(num(counts.added) + ' سؤال افزوده');
    if (counts.removed) parts.push(num(counts.removed) + ' سؤال حذف‌شده');
    if (counts.modified) parts.push(num(counts.modified) + ' سؤال تغییر‌یافته');
    if (counts.reordered) parts.push(num(counts.reordered) + ' سؤال جابه‌جا‌شده');
    if (counts.meta) parts.push(num(counts.meta) + ' مورد در مشخصات آزمون');
    if (!parts.length) return 'تفاوتی در محتوای دو نسخه پیدا نشد.';
    return parts.join('، ') + '.';
  }

  /** The notice sentence a receiving teacher reads. */
  function updateNotice(row) {
    const data = row || {};
    const title = text(data.examTitle, 200) || 'یک آزمون';
    const designer = text(data.designerName, 160) || 'معلم همکار';
    const from = Math.max(0, Math.floor(Number(data.fromVersion) || 0));
    const to = Math.max(1, Math.floor(Number(data.toVersion) || 1));
    return (
      'نسخه ' +
      num(to) +
      ' آزمون «' +
      title +
      '» از سوی ' +
      designer +
      ' منتشر شد' +
      (from ? ' (نسخه فعلی شما: ' + num(from) + ')' : '') +
      '.'
    );
  }

  CM.sharedExams = {
    DIFFICULTIES: DIFFICULTIES,
    TYPE_LABELS: TYPE_LABELS,
    buildQuery: buildQuery,
    validatePublishDraft: validatePublishDraft,
    designerName: designerName,
    metaChips: metaChips,
    typeLabel: typeLabel,
    statusLabel: statusLabel,
    statusTone: statusTone,
    versionLabel: versionLabel,
    updateStatusLabel: updateStatusLabel,
    updateStatusTone: updateStatusTone,
    diffFieldLabel: diffFieldLabel,
    diffValueText: diffValueText,
    diffSummary: diffSummary,
    updateNotice: updateNotice
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CM.sharedExams;
})(typeof window !== 'undefined' ? window : globalThis);
