/*
 * Shared game bank («بانک بازی همکاران») — pure helpers.
 *
 * The server owns publication, ownership, copying and every access decision;
 * this module only shapes the query string and the labels the browser shows,
 * so the filters and the provenance/update wording are testable without a DOM.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const FILTER_KEYS = ['search', 'scope', 'grade', 'subject', 'chapter', 'topic', 'type', 'format', 'sort', 'page', 'pageSize'];
  const UPDATE_STATUS_LABELS = { pending: 'در انتظار تصمیم', accepted: 'به‌روزرسانی شد', declined: 'رد شد' };
  const UPDATE_STATUS_TONES = { pending: 'orange', accepted: 'green', declined: 'gray' };

  function text(value, max) {
    const clean = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return max ? clean.slice(0, max) : clean;
  }

  /** Persian digits, the same form the rest of the interface shows. */
  function faNum(value) {
    return CM.util && typeof CM.util.faNum === 'function' ? CM.util.faNum(value) : String(value);
  }

  /** Drops empty filters, so a cleared box never becomes `?grade=`. */
  function buildQuery(filters) {
    const data = filters || {};
    const parts = [];
    FILTER_KEYS.forEach((key) => {
      const value = text(data[key], 160);
      if (!value) return;
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  function typeLabel(type) {
    const engine = CM.gameEngine;
    if (engine && typeof engine.typeLabel === 'function') return engine.typeLabel(type);
    return type === 'html5' ? 'بازی HTML5' : String(type || '');
  }

  function versionLabel(version) {
    const n = Math.max(0, Math.floor(Number(version) || 0));
    return n ? 'نسخهٔ ' + faNum(n) : '';
  }

  /** Provenance line of a received copy: who wrote it and which version came. */
  function originLabel(game) {
    const row = game || {};
    if (!row.originGameId) return '';
    const designer = text(row.originDesignerName, 120) || 'همکار';
    const version = versionLabel(row.originVersion);
    return 'دریافت‌شده از ' + designer + (version ? ' — ' + version : '');
  }

  function updateStatusLabel(status) {
    return UPDATE_STATUS_LABELS[status] || String(status || '');
  }

  function updateStatusTone(status) {
    return UPDATE_STATUS_TONES[status] || 'gray';
  }

  function updateNotice(update) {
    const row = update || {};
    return (
      'نسخهٔ ' +
      faNum(Number(row.toVersion) || 0) +
      ' بازی «' +
      text(row.gameTitle, 160) +
      '» منتشر شد' +
      (row.designerName ? ' — ' + text(row.designerName, 120) : '') +
      '.'
    );
  }

  function duplicateNotice(game) {
    const row = game || {};
    if (row.publicationState !== 'duplicate') return '';
    return 'این محتوا با نسخهٔ اصلی یکسان است و از فهرست عمومی خارج شده؛ نسخهٔ اصلی و سوابق آن حفظ می‌شوند.';
  }

  CM.sharedGames = {
    FILTER_KEYS,
    buildQuery,
    typeLabel,
    versionLabel,
    originLabel,
    updateStatusLabel,
    updateStatusTone,
    updateNotice,
    duplicateNotice
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.sharedGames;
})(typeof window !== 'undefined' ? window : globalThis);
