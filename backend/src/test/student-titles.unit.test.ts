import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PARTICIPATION_TITLES,
  participationTitleState,
  titleForCount
} from '../modules/titles/participation-titles';

/*
 * The approved participation-title ladder, without a database.
 *
 * The integration suite proves the counter; this suite pins the ladder itself:
 * the approved labels, the exact boundary at every tenth exam, the last title
 * from 80 upward, the remaining-exam distance and a count that cannot break it.
 */

test('student titles: the approved ladder, boundary by boundary', () => {
  const expected: Array<[number, string]> = [
    [0, 'تازه‌وارد'],
    [1, 'تازه‌وارد'],
    [9, 'تازه‌وارد'],
    [10, 'جوینده'],
    [19, 'جوینده'],
    [20, 'کاشف'],
    [29, 'کاشف'],
    [30, 'ماجراجو'],
    [39, 'ماجراجو'],
    [40, 'راه‌بلد'],
    [49, 'راه‌بلد'],
    [50, 'فاتح'],
    [59, 'فاتح'],
    [60, 'قهرمان'],
    [69, 'قهرمان'],
    [70, 'افسانه‌ای'],
    [79, 'افسانه‌ای'],
    [80, 'جاودانه'],
    [81, 'جاودانه'],
    [240, 'جاودانه']
  ];
  for (const [count, label] of expected) {
    assert.equal(titleForCount(count).label, label, `title at ${count} delivered exams`);
  }
});

test('student titles: the ladder has nine approved titles and no gap', () => {
  assert.deepEqual(
    PARTICIPATION_TITLES.map((tier) => tier.label),
    ['تازه‌وارد', 'جوینده', 'کاشف', 'ماجراجو', 'راه‌بلد', 'فاتح', 'قهرمان', 'افسانه‌ای', 'جاودانه']
  );
  assert.equal(PARTICIPATION_TITLES[0].min, 0);
  for (let i = 1; i < PARTICIPATION_TITLES.length; i += 1) {
    assert.equal(PARTICIPATION_TITLES[i].min, (PARTICIPATION_TITLES[i - 1].max as number) + 1);
    assert.equal(PARTICIPATION_TITLES[i].min % 10, 0, 'a title turns over every ten exams');
  }
  assert.equal(PARTICIPATION_TITLES[PARTICIPATION_TITLES.length - 1].max, null, 'the last title is open-ended');
});

test('student titles: the next title and the remaining exams', () => {
  assert.deepEqual(participationTitleState(0).next, { label: 'جوینده', at: 10, remaining: 10 });
  assert.deepEqual(participationTitleState(7).next, { label: 'جوینده', at: 10, remaining: 3 });
  assert.deepEqual(participationTitleState(9).next, { label: 'جوینده', at: 10, remaining: 1 });
  assert.deepEqual(participationTitleState(10).next, { label: 'کاشف', at: 20, remaining: 10 });
  assert.deepEqual(participationTitleState(23).next, { label: 'ماجراجو', at: 30, remaining: 7 });
  assert.deepEqual(participationTitleState(79).next, { label: 'جاودانه', at: 80, remaining: 1 });
  assert.equal(participationTitleState(80).next, null);
  assert.equal(participationTitleState(150).next, null);
});

test('student titles: a broken count is read as zero', () => {
  assert.equal(participationTitleState(-5).deliveredExams, 0);
  assert.equal(participationTitleState(-5).title.label, 'تازه‌وارد');
  assert.equal(participationTitleState(Number.NaN).deliveredExams, 0);
  assert.equal(titleForCount(Number.NaN).label, 'تازه‌وارد');
  // A count that is not a real number is never read as the highest title.
  assert.equal(titleForCount(Number.POSITIVE_INFINITY).label, 'تازه‌وارد');
  assert.equal(titleForCount(1_000_000).label, 'جاودانه');
});
