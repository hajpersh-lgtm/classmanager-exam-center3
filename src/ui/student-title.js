/*
 * The student's participation title.
 *
 * The title, the number of delivered exams and the distance to the next title
 * are all computed by the server from the student's own delivered attempts
 * (GET /student/titles). This module only draws them: it never counts, never
 * stores and never accepts a number from anywhere else, so a student cannot
 * raise their own title from the browser.
 *
 * It is a personal encouragement, not a ranking: nothing here compares one
 * student with another.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  function fa(value) {
    return value == null ? '—' : U.faNum(value);
  }

  /** The current title, shown beside the student's name. */
  function badge(data) {
    if (!data || !data.title) return null;
    return h('span', {
      class: 'student-title-badge',
      'data-testid': 'student-title-badge',
      title: 'لقب شما بر پایهٔ ' + fa(data.deliveredExams) + ' آزمون تحویل‌شده'
    },
      h('span', { class: 'student-title-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'student-title-label', text: data.title.label })
    );
  }

  /**
   * The counter card: how many exams the student has delivered, the title those
   * exams earned, and how many more unlock the next one.
   */
  function card(data) {
    if (!data || !data.title) return null;
    const tier = data.title;
    const width = tier.max == null ? null : tier.max - tier.min + 1;
    const inside = width ? Math.max(0, Math.min(width, data.deliveredExams - tier.min)) : width;
    const progress = width ? Math.round((inside / width) * 100) : 100;
    const track = h('div', {
      class: 'student-title-track',
      role: 'progressbar',
      'aria-label': 'پیشرفت تا لقب بعدی',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': String(progress)
    }, h('span', { class: 'student-title-fill', style: { width: progress + '%' } }));
    return h('section', {
      class: 'card student-title-card',
      'data-testid': 'student-title-card',
      'aria-label': 'لقب و آزمون‌های تحویل‌شده'
    },
      h('div', { class: 'student-title-main' },
        h('div', { class: 'student-title-now' },
          h('span', { class: 'student-title-caption', text: 'لقب شما' }),
          h('strong', { class: 'student-title-value', 'data-testid': 'student-title-value', text: tier.label })
        ),
        h('div', { class: 'student-title-count' },
          h('strong', { class: 'student-title-number', 'data-testid': 'student-title-count', text: fa(data.deliveredExams) }),
          h('span', { text: 'آزمون تحویل‌شده' })
        )
      ),
      track,
      data.next
        ? h('p', { class: 'student-title-next', 'data-testid': 'student-title-next' },
            h('span', { text: fa(data.next.remaining) + ' آزمون تا لقب «' + data.next.label + '»' }))
        : h('p', { class: 'student-title-next', text: 'به بالاترین لقب رسیده‌اید؛ همین مسیر را ادامه بدهید.' })
    );
  }

  CM.studentTitle = { badge: badge, card: card };
})(typeof window !== 'undefined' ? window : globalThis);
