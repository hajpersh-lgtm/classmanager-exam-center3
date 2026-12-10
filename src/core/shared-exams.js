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

  CM.sharedExams = {
    DIFFICULTIES: DIFFICULTIES,
    TYPE_LABELS: TYPE_LABELS,
    buildQuery: buildQuery,
    validatePublishDraft: validatePublishDraft,
    designerName: designerName,
    metaChips: metaChips,
    typeLabel: typeLabel,
    statusLabel: statusLabel,
    statusTone: statusTone
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CM.sharedExams;
})(typeof window !== 'undefined' ? window : globalThis);
