/*
 * Server-side pagination for the teacher screens.
 *
 * The teacher lists (students, classes, members, exams, assignments, answer
 * sheets) answer with `{ items, total, page, pageSize, totalPages }` when they
 * are asked for a page. This helper owns the small amount of state such a list
 * needs, so every screen behaves the same way:
 *
 *  - a page or filter change always starts a fresh request;
 *  - an answer from a superseded request (the teacher clicked "next" twice, or
 *    switched the workspace filter while a page was loading) resolves to `null`
 *    and is never drawn — the newest request always wins;
 *  - a response without the envelope is an error, never a short list: a client
 *    that keeps receiving the old bare array must not silently hide rows beyond
 *    the server's legacy cap;
 *  - a page that no longer exists (rows were deleted elsewhere) is clamped to
 *    the last real page and re-read instead of showing an empty screen.
 *
 * The module is framework-free so the behaviour above is unit tested.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const DEFAULT_PAGE_SIZE = 25;

  function create(options) {
    const opts = options || {};
    const pageSize = Math.max(1, Number(opts.pageSize) || DEFAULT_PAGE_SIZE);
    const fetchPage = opts.fetch;
    if (typeof fetchPage !== 'function') throw new Error('pagedList needs a fetch function.');

    let page = 1;
    let params = {};
    // Every request gets a number; an answer whose number is no longer the
    // newest is stale, whatever the network did with it.
    let sequence = 0;
    let latest = null;

    function query() {
      return Object.assign({}, params, { page: page, pageSize: pageSize });
    }

    async function load() {
      const mine = ++sequence;
      const payload = await fetchPage(query());
      if (mine !== sequence) return null;
      if (!payload || !Array.isArray(payload.items)) {
        const error = new Error('پاسخ صفحه‌بندی‌شده دریافت نشد؛ فهرست ناقص نمایش داده نمی‌شود.');
        error.code = 'PAGINATION_MISSING';
        throw error;
      }
      const result = {
        items: payload.items,
        total: Math.max(0, Number(payload.total) || 0),
        page: Math.max(1, Number(payload.page) || page),
        pageSize: Math.max(1, Number(payload.pageSize) || pageSize),
        totalPages: Math.max(1, Number(payload.totalPages) || 1)
      };
      if (result.page > result.totalPages) {
        page = result.totalPages;
        return load();
      }
      latest = result;
      return result;
    }

    return {
      load: load,
      page: function () {
        return page;
      },
      pageSize: function () {
        return pageSize;
      },
      params: function () {
        return Object.assign({}, params);
      },
      latest: function () {
        return latest;
      },
      setPage: function (next) {
        const value = Number(next);
        if (Number.isInteger(value) && value >= 1) page = value;
      },
      /** A filter change always restarts at page 1. */
      setParams: function (next) {
        params = Object.assign({}, next || {});
        page = 1;
      },
      /** A workspace switch drops the previous workspace's page and filters. */
      reset: function () {
        params = {};
        page = 1;
        latest = null;
        sequence += 1;
      }
    };
  }

  CM.pagedList = { create: create, DEFAULT_PAGE_SIZE: DEFAULT_PAGE_SIZE };
  if (typeof module !== 'undefined' && module.exports) module.exports = CM.pagedList;
})(typeof window !== 'undefined' ? window : globalThis);
