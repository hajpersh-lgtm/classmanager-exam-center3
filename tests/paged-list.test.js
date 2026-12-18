'use strict';
/*
 * The teacher lists are paged by the server. `src/core/paged-list.js` owns the
 * state those screens share, and the behaviour below is what keeps a page from
 * ever showing the wrong rows:
 *
 *  - every request carries the current page, the page size and the active
 *    filters;
 *  - a filter change restarts at page 1;
 *  - an answer to a superseded request is dropped, so two fast clicks on "next"
 *    cannot draw the older page last;
 *  - a response without the `{ items, total, page, pageSize, totalPages }`
 *    envelope is an error, never a short list;
 *  - a page that no longer exists is clamped to the last real page.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const pagedList = require('../src/core/paged-list.js');

function envelope(items, page, pageSize, total) {
  return {
    items: items,
    page: page,
    pageSize: pageSize,
    total: total,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
  };
}

test('a list asks for page 1 with the configured size and the active filters', async () => {
  const calls = [];
  const list = pagedList.create({
    pageSize: 25,
    fetch: async (query) => {
      calls.push(query);
      return envelope([{ id: 'a' }], 1, 25, 60);
    }
  });
  list.setParams({ classId: 'class-1' });
  const result = await list.load();

  assert.deepEqual(calls, [{ classId: 'class-1', page: 1, pageSize: 25 }]);
  assert.equal(result.total, 60);
  assert.equal(result.totalPages, 3);
  assert.deepEqual(result.items, [{ id: 'a' }]);
});

test('the next page keeps the filter and the page size', async () => {
  const calls = [];
  const list = pagedList.create({
    pageSize: 10,
    fetch: async (query) => {
      calls.push(query);
      return envelope([], query.page, 10, 30);
    }
  });
  list.setParams({ classId: 'class-2' });
  await list.load();
  list.setPage(3);
  await list.load();

  assert.deepEqual(calls[1], { classId: 'class-2', page: 3, pageSize: 10 });
});

test('a filter change always restarts at page 1', async () => {
  const calls = [];
  const list = pagedList.create({
    pageSize: 10,
    fetch: async (query) => {
      calls.push(query);
      return envelope([], query.page, 10, 30);
    }
  });
  list.setPage(3);
  await list.load();
  list.setParams({ classId: 'class-3' });
  await list.load();

  assert.equal(calls[1].page, 1);
  assert.equal(calls[1].classId, 'class-3');
});

test('an answer from a superseded request is never drawn', async () => {
  const pending = [];
  const list = pagedList.create({
    pageSize: 10,
    fetch: (query) =>
      new Promise((resolve) => {
        pending.push({ query: query, resolve: resolve });
      })
  });

  const first = list.load();
  list.setPage(2);
  const second = list.load();

  // The second request answers first, then the first one arrives late.
  pending[1].resolve(envelope([{ id: 'page-2' }], 2, 10, 30));
  const secondResult = await second;
  pending[0].resolve(envelope([{ id: 'page-1' }], 1, 10, 30));
  const firstResult = await first;

  assert.equal(firstResult, null, 'the late answer resolves to null');
  assert.deepEqual(secondResult.items, [{ id: 'page-2' }]);
  assert.deepEqual(list.latest().items, [{ id: 'page-2' }]);
});

test('a response without the pagination envelope is an error, never a short list', async () => {
  const list = pagedList.create({
    pageSize: 10,
    // The old bare-array shape the server answered before pagination existed.
    fetch: async () => [{ id: 'a' }, { id: 'b' }]
  });
  await assert.rejects(() => list.load(), (error) => error.code === 'PAGINATION_MISSING');
});

test('a page that no longer exists is clamped to the last real page', async () => {
  const calls = [];
  const list = pagedList.create({
    pageSize: 10,
    fetch: async (query) => {
      calls.push(query.page);
      return envelope([{ id: 'last' }], query.page, 10, 10);
    }
  });
  list.setPage(5);
  const result = await list.load();

  assert.deepEqual(calls, [5, 1]);
  assert.equal(result.page, 1);
  assert.equal(list.page(), 1);
});

test('a list larger than 1000 rows is collected page by page without a gap', async () => {
  // The server caps a page at 100 rows, and the legacy array shape stopped at
  // 1000. This is the client half of the proof: walking the pages of a 1205-row
  // list yields every row exactly once.
  const total = 1205;
  const pageSize = 100;
  const rows = Array.from({ length: total }, (unused, index) => ({ id: 'row-' + index }));
  const list = pagedList.create({
    pageSize: pageSize,
    fetch: async (query) => {
      const start = (query.page - 1) * query.pageSize;
      return envelope(rows.slice(start, start + query.pageSize), query.page, query.pageSize, total);
    }
  });

  const seen = new Set();
  let page = 1;
  let totalPages = 1;
  do {
    const result = await list.load();
    totalPages = result.totalPages;
    assert.equal(result.total, total);
    result.items.forEach((row) => {
      assert.ok(!seen.has(row.id), `${row.id} was returned twice`);
      seen.add(row.id);
    });
    page += 1;
    list.setPage(page);
  } while (page <= totalPages);

  assert.equal(seen.size, total, 'every row past the old 1000-row cap is reachable');
});

test('reset drops the previous workspace page, filters and in-flight answer', async () => {
  const pending = [];
  const list = pagedList.create({
    pageSize: 10,
    fetch: (query) =>
      new Promise((resolve) => {
        pending.push({ query: query, resolve: resolve });
      })
  });

  list.setParams({ classId: 'old-workspace' });
  list.setPage(2);
  const inFlight = list.load();
  list.reset();
  pending[0].resolve(envelope([{ id: 'old' }], 2, 10, 30));
  assert.equal(await inFlight, null, 'the previous workspace answer is dropped');
  assert.equal(list.page(), 1);
  assert.deepEqual(list.params(), {});
});

/* ---------------------------------------------------------- the complete read */

/*
 * `pagedList.all` is what the exports, the dropdowns and "release all" use. It
 * used to be a bounded loop that stopped at the ceiling and returned the pages
 * it managed to fetch, so a truncated export or a "release all" that covered
 * only part of the exam reported success. Every incomplete read is now an
 * error, and the error says nothing incomplete was exported or published.
 */

/** A paged endpoint over a fixed row set, with optional mid-read tampering. */
function pagedServer(rows, options) {
  const opts = options || {};
  const pageSize = opts.pageSize || 100;
  const calls = [];
  const fetch = async (query) => {
    calls.push(query);
    if (opts.failOn && query.page === opts.failOn) {
      const error = new Error('سرویس در دسترس نیست.');
      error.status = 503;
      throw error;
    }
    const page = { items: rows.slice((query.page - 1) * pageSize, query.page * pageSize), total: rows.length };
    page.totalPages = Math.max(1, Math.ceil(page.total / pageSize));
    if (opts.tamper) opts.tamper(page, query);
    const envelope = {
      items: page.items,
      total: page.total,
      page: query.page,
      pageSize: pageSize,
      totalPages: page.totalPages
    };
    if (opts.envelope) opts.envelope(envelope, query);
    return envelope;
  };
  return { calls, fetch };
}

const manyRows = (count) => Array.from({ length: count }, (_, index) => ({ id: 'row-' + index }));

test('a full read covers a list shorter than the ceiling', async () => {
  const rows = manyRows(150);
  const server = pagedServer(rows, { pageSize: 100 });
  const read = pagedList.all({ pageSize: 100, maxPages: 200, fetch: server.fetch });

  const all = await read();
  assert.equal(all.length, 150);
  assert.deepEqual(all.map((row) => row.id), rows.map((row) => row.id));
  assert.deepEqual(server.calls.map((call) => call.page), [1, 2], 'exactly the pages the list has');
});

test('a full read covers a list exactly at the ceiling', async () => {
  const server = pagedServer(manyRows(6), { pageSize: 2 });
  const read = pagedList.all({ pageSize: 2, maxPages: 3, fetch: server.fetch });

  const all = await read();
  assert.equal(all.length, 6);
  assert.equal(server.calls.length, 3, 'a list at the ceiling is complete, not truncated');
});

test('a list past the ceiling is an error, never a short list', async () => {
  const server = pagedServer(manyRows(10), { pageSize: 2 });
  const read = pagedList.all({ pageSize: 2, maxPages: 3, fetch: server.fetch });

  await assert.rejects(read(), (error) => {
    assert.match(error.message, /بیش از سقف مجاز/);
    assert.match(error.message, /ناقص/);
    return true;
  });
  assert.deepEqual(server.calls.map((call) => call.page), [1], 'the second page is never requested');
});

test('an HTTP error on a middle page rejects instead of returning what was read', async () => {
  const server = pagedServer(manyRows(6), { pageSize: 2, failOn: 2 });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), (error) => {
    assert.equal(error.status, 503, 'the caller sees the real failure');
    return true;
  });
});

test('a total that changes while the list is read is an error', async () => {
  const server = pagedServer(manyRows(6), {
    pageSize: 2,
    tamper: (page, query) => {
      if (query.page === 2) {
        page.total = 8;
        page.totalPages = 4;
      }
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), /تعداد داده‌ها هنگام خواندن تغییر کرد/);
});

test('rows that shift between pages are an error, not a duplicate', async () => {
  const server = pagedServer(manyRows(6), {
    pageSize: 2,
    tamper: (page, query) => {
      // The list shifted under the reader: the first row comes back again.
      if (query.page === 2) page.items = [{ id: 'row-0' }, { id: 'row-2' }];
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), /جابه‌جا/);
});

test('a read that does not add up to the reported total is an error', async () => {
  const server = pagedServer(manyRows(6), {
    pageSize: 2,
    tamper: (page, query) => {
      // A short page that still claims the full total: rows would be missing.
      if (query.page === 2) page.items = [];
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), /کامل نشد/);
});

test('a response without the envelope is an error, not an empty list', async () => {
  const read = pagedList.all({ pageSize: 10, fetch: async () => [{ id: 'legacy-bare-array' }] });
  await assert.rejects(read(), /پاسخ صفحه‌بندی‌شده دریافت نشد/);
});

test('an empty list is a complete read', async () => {
  const server = pagedServer([], { pageSize: 10 });
  const read = pagedList.all({ pageSize: 10, fetch: server.fetch });
  assert.deepEqual(await read(), []);
});

test('a failed read never hands the caller rows to export or release', async () => {
  const server = pagedServer(manyRows(10), { pageSize: 2, failOn: 3 });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  let rows = null;
  try {
    rows = await read();
  } catch (error) {
    assert.match(error.message, /سرویس در دسترس نیست|ناقص/);
  }
  assert.equal(rows, null, 'nothing is returned when the read did not complete');
});

/* --------------------------------------- the window must be the one requested */

/*
 * The reader counts the rows it receives against the `total` it was given, so it
 * can only be right when every answer is the exact window it asked for. The API
 * echoes `page`/`pageSize`; a clamped size or a drifted number moves every later
 * offset, and the pages read would no longer add up to the list they describe.
 */

test('an answer for a different page number than the one requested is an error', async () => {
  const server = pagedServer(manyRows(6), {
    pageSize: 2,
    envelope: (envelope, query) => {
      // The server answers page 3's window while the reader asked for page 2.
      if (query.page === 2) envelope.page = 3;
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), (error) => {
    assert.equal(error.code, 'INCOMPLETE_LIST');
    assert.match(error.message, /شماره صفحه بازگشتی/);
    assert.match(error.message, /ناقص/);
    return true;
  });
});

test('a page size the server did not honour is an error, not a shifted read', async () => {
  const server = pagedServer(manyRows(6), {
    pageSize: 2,
    envelope: (envelope) => {
      // Clamped to 1: every following offset would land on the wrong row.
      envelope.pageSize = 1;
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), (error) => {
    assert.equal(error.code, 'INCOMPLETE_LIST');
    assert.match(error.message, /اندازه صفحه بازگشتی/);
    return true;
  });
});

test('an answer with no page echo cannot prove the window and is an error', async () => {
  const server = pagedServer(manyRows(4), {
    pageSize: 2,
    envelope: (envelope) => {
      delete envelope.page;
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), /شماره صفحه بازگشتی/);
});

test('a reorder that crosses a page boundary is caught as a duplicate', async () => {
  // Page 1 = [row-0, row-1]; row-1 is then reordered in front of row-2, so the
  // next offset slice starts at row-1 again.
  const server = pagedServer(manyRows(6), {
    pageSize: 2,
    tamper: (page, query) => {
      if (query.page === 2) page.items = [{ id: 'row-1' }, { id: 'row-2' }];
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  await assert.rejects(read(), /جابه‌جا/);
});

test('a substitution that keeps the total and creates no duplicate is a documented limit', async () => {
  // LIMIT/OFFSET paging with no snapshot token and no cursor: between page 1 and
  // page 2, row-1 is deleted and row-9 inserted. The total stays 4, no id
  // repeats, and row-2 is missing — no client-side check can see it. This test
  // records the limit instead of claiming a snapshot guarantee.
  const server = pagedServer(manyRows(4), {
    pageSize: 2,
    tamper: (page, query) => {
      if (query.page === 2) page.items = [{ id: 'row-3' }, { id: 'row-9' }];
    }
  });
  const read = pagedList.all({ pageSize: 2, maxPages: 200, fetch: server.fetch });

  const rows = await read();
  assert.deepEqual(rows.map((row) => row.id), ['row-0', 'row-1', 'row-3', 'row-9']);
  assert.equal(rows.length, 4, 'the count still matches the reported total');
  assert.ok(!rows.some((row) => row.id === 'row-2'), 'the deleted row is gone and nothing can tell');

  const fs = require('node:fs');
  const path = require('node:path');
  const limitations = fs.readFileSync(path.join(__dirname, '..', 'docs', 'KNOWN-LIMITATIONS.md'), 'utf8');
  assert.match(limitations, /not a transactional snapshot/, 'the limit is documented for operators');
});

test('the teacher screens read full lists through this contract, not a capped loop', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'server-teacher.js'), 'utf8');

  assert.match(source, /CM\.pagedList\.all\(/, 'allPages delegates to the tested complete read');
  assert.doesNotMatch(source, /page <= limit/, 'the capped loop that returned a short list is gone');

  // "Release all" reads every answer sheet before it posts a single release, so
  // a failed read cannot publish even one result.
  const start = source.indexOf('async function releaseAll');
  assert.notEqual(start, -1, 'the release-all action exists');
  const release = source.slice(start, source.indexOf('async function load()', start));
  assert.ok(release.indexOf('allPages(') < release.indexOf('/release'), 'the complete read happens before the first release');
  assert.match(release, /انتشار کامل نشد/, 'a partial release is reported as one, never as success');
});
