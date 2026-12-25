/*
 * Shared teacher dashboard.
 *
 * One view renders the dashboard for both the offline workspace and the
 * server-backed workspace. Each caller builds a model from its own real data
 * source; this module only lays it out, so nothing here invents a metric.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  function statusBadge(status) {
    if (status === 'published') return D.badge('منتشرشده', 'green');
    if (status === 'draft') return D.badge('پیش‌نویس', 'orange');
    return D.badge('بایگانی', 'gray');
  }

  function hero(model) {
    const actions = h('div', { class: 'hero-actions' });
    if (model.primary) {
      actions.appendChild(D.button(model.primary.label, { icon: model.primary.icon || 'plus', onclick: model.primary.onclick }));
    }
    if (model.secondary) {
      actions.appendChild(D.button(model.secondary.label, { variant: 'secondary', icon: model.secondary.icon || 'assignment', onclick: model.secondary.onclick }));
    }
    return h('section', { class: 'hero' },
      h('div', { class: 'hero-main' },
        h('span', { class: 'hero-eyebrow' }, D.icon('star', 13), model.eyebrow || 'فضای کاری من'),
        h('h1', { text: model.greeting }),
        h('p', { text: model.meta }),
        actions
      ),
      h('div', { class: 'hero-art' }, D.mark('hero-logo', 94))
    );
  }

  function statGrid(stats) {
    return h('div', { class: 'stats-grid' },
      (stats || []).map((stat) => D.statCard(stat.label, stat.value, stat.hint, stat.icon, stat.tone))
    );
  }

  // h2, not h3: the hero is the page's only h1, so a card title is the next
  // level. The size stays the shared card-head size (see app.css).
  function cardHead(title, action) {
    return h('div', { class: 'card-head' },
      h('h2', { text: title }),
      action ? D.button(action.label, { variant: 'ghost', small: true, onclick: action.onclick }) : null
    );
  }

  function recentExamsCard(model) {
    const card = h('div', { class: 'card' }, cardHead('آزمون‌های اخیر', model.examsAction));
    if (!model.recentExams.length) {
      card.appendChild(D.emptyState(model.emptyExams.title, model.emptyExams.text));
      return card;
    }
    model.recentExams.forEach((exam) => {
      card.appendChild(h('button', {
        type: 'button',
        class: 'activity-row is-button',
        onclick: exam.onclick
      },
        h('span', { class: 'list-icon' }, D.icon('exam', 17)),
        h('span', { class: 'grow' },
          h('b', { text: exam.title }),
          h('small', { text: exam.meta })
        ),
        statusBadge(exam.status)
      ));
    });
    return card;
  }

  function recentSubmissionsCard(model) {
    const card = h('div', { class: 'card' }, cardHead('آخرین پاسخ‌برگ‌ها', model.submissionsAction));
    if (!model.recentSubmissions.length) {
      card.appendChild(D.emptyState(model.emptySubmissions.title, model.emptySubmissions.text));
      return card;
    }
    model.recentSubmissions.forEach((submission) => {
      card.appendChild(h('div', { class: 'activity-row' },
        h('span', { class: 'list-icon' }, D.icon('reports', 17)),
        h('span', { class: 'grow' },
          h('b', { text: submission.title }),
          h('small', { text: submission.meta })
        ),
        D.badge(submission.badge.text, submission.badge.tone)
      ));
    });
    return card;
  }

  function pendingCard(pending) {
    return h('div', { class: 'focus-card' },
      h('span', { class: 'hero-eyebrow', style: { background: 'rgba(255,255,255,.16)', borderColor: 'rgba(255,255,255,.3)', color: '#fff' } },
        D.icon('reports', 13), 'کار در انتظار شما'),
      h('span', { class: 'focus-count', text: U.faNum(pending.count) }),
      h('h2', { text: pending.title }),
      h('p', { text: pending.text }),
      D.button(pending.action.label, { icon: 'arrowLeft', onclick: pending.action.onclick })
    );
  }

  function quickCard(model) {
    const card = h('div', { class: 'card' }, cardHead('دسترسی سریع'));
    const quick = h('div', { class: 'quick-grid' });
    model.quick.forEach((item) => {
      quick.appendChild(h('button', { type: 'button', class: 'quick-tile', onclick: item.onclick },
        h('span', { class: 'quick-ico' }, D.icon(item.icon, 20)),
        h('b', { text: item.label }),
        h('small', { text: item.hint })
      ));
    });
    card.appendChild(quick);
    return card;
  }

  function modeCard(mode) {
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', { text: mode.title }), D.badge(mode.badge.text, mode.badge.tone)),
      // A real definition list: dt/dd are only valid inside <dl>. The grid
      // layout lives on .kv, which a <dl> keeps unchanged.
      h('dl', { class: 'kv' }, mode.rows.map((row) => [h('dt', { text: row[0] }), h('dd', { text: row[1] })])),
      mode.notice ? D.notice(mode.notice.text, mode.notice.tone || 'info') : null
    );
  }

  function render(container, model) {
    container.appendChild(hero(model));
    container.appendChild(statGrid(model.stats));
    container.appendChild(h('div', { class: 'dash-grid' },
      h('div', { class: 'dash-stack' },
        recentExamsCard(model),
        recentSubmissionsCard(model)
      ),
      h('div', { class: 'dash-stack' },
        model.pending && model.pending.count > 0 ? pendingCard(model.pending) : null,
        quickCard(model),
        modeCard(model.mode)
      )
    ));
  }

  CM.dashboardView = { render: render, renderHero: hero, statusBadge: statusBadge };
})(typeof window !== 'undefined' ? window : globalThis);
