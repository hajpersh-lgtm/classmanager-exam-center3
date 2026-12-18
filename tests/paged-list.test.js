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
