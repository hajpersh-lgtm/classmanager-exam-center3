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

  /** Page size of a complete read (dropdowns and exports). */
  const FULL_LIST_PAGE_SIZE = 100;
  /** The page ceiling of a complete read; a longer list is an error, never a short list. */
  const FULL_LIST_MAX_PAGES = 200;

  function incompleteList(reason) {
    const error = new Error(reason + ' عملیات کامل نشد و هیچ خروجی یا انتشار ناقصی انجام نشد.');
    error.code = 'INCOMPLETE_LIST';
    return error;
  }

  /**
   * A complete read of every page of one list.
   *
   * A full read is only usable when it is complete: an export or a "release
   * all" that quietly returns the pages it managed to fetch reports success for
   * a partial set, which is worse than failing. So this reader fails closed
   * instead of truncating:
   *
   *  - a response without the envelope is an error;
   *  - a list longer than `maxPages` is an error before the second page is read,
   *    so the browser never loads an unbounded set into memory;
   *  - every answer must echo the page number and page size that were asked
   *    for: the offsets of the following pages are computed from them, so a
   *    clamped page size or a drifted page number would shift every later
   *    slice and the rows would no longer be the pages this reader counted;
   *  - every page must report the same `total` as the first one, and no row may
   *    appear twice: a list that changed while it was read is not a snapshot,
   *    and mixing its pages would silently drop or duplicate rows;
   *  - the rows must add up to the `total` the server reported; a short read is
   *    an error, never a list.
   *
   * Every message says the operation did not complete and that nothing
   * incomplete was exported or published, so a caller can show it as it is.
   *
   * What this reader cannot prove: the API pages with `LIMIT`/`OFFSET` and has
   * no snapshot token and no stable cursor. Deleting one row and inserting
   * another between two page reads keeps `total` unchanged and produces no
   * duplicate id, so that substitution is invisible here — a row can be missing
   * from the result while every check above still passes. The checks prove the
   * read is complete against the total it reported and internally consistent;
   * they do not make it a transactional snapshot. Closing that gap needs a
   * server-side snapshot/cursor, which is not part of this change; the limit is
   * recorded in `docs/KNOWN-LIMITATIONS.md`.
   */
  function all(options) {
    const opts = options || {};
    const fetchPage = opts.fetch;
    if (typeof fetchPage !== 'function') throw new Error('pagedList.all needs a fetch function.');
    const pageSize = Math.max(1, Number(opts.pageSize) || FULL_LIST_PAGE_SIZE);
    const maxPages = Math.max(1, Number(opts.maxPages) || FULL_LIST_MAX_PAGES);

    return async function readAll() {
      const rows = [];
      const seen = new Set();
      let total = null;
      let totalPages = 1;
      for (let page = 1; page <= totalPages; page += 1) {
        const envelope = await fetchPage({ page: page, pageSize: pageSize });
        if (!envelope || !Array.isArray(envelope.items)) {
          throw incompleteList('پاسخ صفحه‌بندی‌شده دریافت نشد؛ فهرست ناقص نمایش داده نمی‌شود.');
        }
        // The answer must be the window that was asked for. A server that
        // clamps the page size or drifts the page number shifts every later
        // offset, so the slices would stop being the pages counted below.
        if (Number(envelope.page) !== page) {
          throw incompleteList('شماره صفحه بازگشتی با صفحه درخواستی نمی‌خواند؛ فهرست ناقص نمایش داده نمی‌شود.');
        }
        if (Number(envelope.pageSize) !== pageSize) {
          throw incompleteList('اندازه صفحه بازگشتی با اندازه درخواستی نمی‌خواند؛ فهرست ناقص نمایش داده نمی‌شود.');
        }
        const pageTotal = Math.max(0, Number(envelope.total) || 0);
        const pageCount = Math.max(1, Number(envelope.totalPages) || 1);
        if (page === 1) {
          total = pageTotal;
          totalPages = pageCount;
          if (totalPages > maxPages) {
            throw incompleteList('این فهرست ' + totalPages + ' صفحه دارد و بیش از سقف مجاز برای خواندن کامل است.');
          }
        } else if (pageTotal !== total || pageCount !== totalPages) {
          throw incompleteList('تعداد داده‌ها هنگام خواندن تغییر کرد.');
        }
        for (const row of envelope.items) {
          const key = row ? (row.id != null ? row.id : row.attemptId) : null;
          if (key != null) {
            if (seen.has(key)) throw incompleteList('داده‌ها هنگام خواندن جابه‌جا شدند.');
            seen.add(key);
          }
          rows.push(row);
        }
        if (rows.length > total) {
          throw incompleteList('تعداد داده‌های خوانده‌شده از تعداد اعلام‌شده بیشتر شد.');
        }
      }
      if (rows.length !== total) {
        throw incompleteList('خواندن همهٔ صفحه‌ها کامل نشد.');
      }
      return rows;
    };
  }

  CM.pagedList = {
    create: create,
    all: all,
    DEFAULT_PAGE_SIZE: DEFAULT_PAGE_SIZE,
    FULL_LIST_PAGE_SIZE: FULL_LIST_PAGE_SIZE,
    FULL_LIST_MAX_PAGES: FULL_LIST_MAX_PAGES
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CM.pagedList;
})(typeof window !== 'undefined' ? window : globalThis);
