/*
 * Server mode — super admin operational dashboard.
 *
 * The overview tab is built from the read-only `/admin/dashboard` and
 * `/admin/activity` endpoints. Every number is a server aggregate; this module
 * only formats and draws it. Charts are plain inline SVG so the dashboard
 * needs no charting dependency and stays readable in RTL.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const TONES = {
    green: { line: '#0f9d74', fill: 'rgba(15, 157, 116, .14)' },
    violet: { line: '#6d3bf5', fill: 'rgba(109, 59, 245, .14)' },
    orange: { line: '#c07a0b', fill: 'rgba(192, 122, 11, .16)' }
  };
  const RANGES = [
    { value: 'day', label: 'روزانه' },
    { value: 'week', label: 'هفتگی' },
    { value: 'month', label: 'ماهانه' }
  ];

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function metric(value) {
    return value === null || value === undefined ? 'در دسترس نیست' : U.faNum(value);
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 90;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  // ------------------------------------------------------------------- svg

  function svgEl(tag, attrs, children) {
    const el = root.document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach((key) => {
      if (attrs[key] === undefined || attrs[key] === null) return;
      el.setAttribute(key, String(attrs[key]));
    });
    (children || []).forEach((child) => child && el.appendChild(child));
    return el;
  }

  function svgText(x, y, value, attrs) {
    const node = svgEl('text', Object.assign({ x: x, y: y, 'font-size': 10, fill: 'var(--muted)' }, attrs || {}));
    node.textContent = String(value);
    return node;
  }

  /** One compact line/area chart for a single series. */
  function lineChart(buckets, key, title, tone) {
    const palette = TONES[tone] || TONES.violet;
    const width = 340;
    const height = 150;
    const pad = { top: 16, bottom: 26, left: 28, right: 10 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const values = buckets.map((bucket) => Number(bucket[key]) || 0);
    const max = Math.max(1, ...values);
    const step = buckets.length > 1 ? plotWidth / (buckets.length - 1) : 0;
    const point = (value, index) => [
      pad.left + step * index,
      pad.top + plotHeight - (value / max) * plotHeight
    ];
    const points = values.map(point);
    const line = points.map((p, index) => (index ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
    const area = line + ' L ' + (pad.left + plotWidth).toFixed(1) + ' ' + (pad.top + plotHeight) + ' L ' + pad.left + ' ' + (pad.top + plotHeight) + ' Z';

    const svg = svgEl('svg', {
      viewBox: '0 0 ' + width + ' ' + height,
      class: 'chart-svg',
      role: 'img',
      'aria-label': title,
      dir: 'ltr'
    });

    [0, 0.5, 1].forEach((ratio) => {
      const y = pad.top + plotHeight - plotHeight * ratio;
      svg.appendChild(svgEl('line', {
        x1: pad.left,
        x2: width - pad.right,
        y1: y,
        y2: y,
        stroke: 'var(--line)',
        'stroke-dasharray': ratio === 0 ? '' : '3 4'
      }));
      svg.appendChild(svgText(pad.left - 5, y + 3, U.faNum(Math.round(max * ratio)), { 'text-anchor': 'end', 'font-size': 9 }));
    });

    svg.appendChild(svgEl('path', { d: area, fill: palette.fill, stroke: 'none' }));
    svg.appendChild(svgEl('path', { d: line, fill: 'none', stroke: palette.line, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));

    // A dot on every point is only legible while there are few buckets.
    if (points.length <= 14) {
      points.forEach((p, index) => {
        if (!values[index]) return;
        svg.appendChild(svgEl('circle', { cx: p[0], cy: p[1], r: 2.6, fill: palette.line }));
      });
    }

    const last = points[points.length - 1];
    if (last) {
      svg.appendChild(svgText(last[0], Math.max(pad.top + 8, last[1] - 7), U.faNum(values[values.length - 1]), {
        'text-anchor': 'end',
        'font-size': 10,
        'font-weight': 700,
        fill: 'var(--ink)'
      }));
    }

    const labelIndexes = buckets.length > 1 ? [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1] : [0];
    labelIndexes.forEach((index) => {
      const anchor = index === 0 ? 'start' : index === buckets.length - 1 ? 'end' : 'middle';
      svg.appendChild(svgText(points[index] ? points[index][0] : pad.left, height - 8, U.formatDate(buckets[index].label), {
        'text-anchor': anchor,
        'font-size': 8.5
      }));
    });

    return svg;
  }

  function chartCard(title, note, buckets, key, tone, total) {
    return h('div', { class: 'card dash-chart' },
      h('div', { class: 'card-head' },
        h('h3', { text: title }),
        h('span', { class: 'muted small', text: note })
      ),
      total === 0
        ? D.emptyState('در این بازه فعالیتی ثبت نشده است.', 'نمودار از timestampهای واقعی ساخته می‌شود؛ بازهٔ بدون رویداد خالی می‌ماند.')
        : lineChart(buckets, key, title, tone),
      h('div', { class: 'dash-chart-total' },
        h('span', { class: 'muted small', text: 'مجموع بازه' }),
        h('strong', { text: U.faNum(total) })
      )
    );
  }

  // ---------------------------------------------------------------- pieces

  function stat(label, value, hint, iconName, tone, onClick) {
    const el = D.statCard(label, value, hint, iconName, tone);
    if (typeof onClick === 'function') {
      el.classList.add('stat-clickable');
      el.setAttribute('role', 'button');
      el.tabIndex = 0;
      el.setAttribute('title', 'برای مشاهدهٔ فهرست کلیک کنید');
      el.addEventListener('click', onClick);
      el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onClick();
        }
      });
    }
    return el;
  }

  function alertIcon(key) {
    if (key === 'pending-teachers') return 'clock';
    if (key === 'open-reports') return 'reports';
    if (key === 'ai-errors') return 'warning';
    if (key === 'duplicates') return 'copy';
    return 'info';
  }

  function alertsSection(alerts, handlers) {
    if (!alerts.length) {
      return h('div', { class: 'dash-alert-empty' },
        D.icon('check', 16),
        h('span', { text: 'هشدار عملیاتی فعالی نیست؛ همهٔ صف‌های مدیریتی خالی‌اند.' })
      );
    }
    return h('div', { class: 'dash-alerts' }, alerts.map((alert) => {
      const clickable = alert.target === 'teachers:pending' || alert.target === 'moderation';
      const row = h('div', {
        class: 'dash-alert tone-' + alert.tone + (clickable ? ' clickable' : ''),
        role: clickable ? 'button' : null,
        tabindex: clickable ? 0 : null,
        onclick: clickable ? () => handlers.alert(alert) : null,
        onkeydown: clickable
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                handlers.alert(alert);
              }
            }
          : null
      },
        h('span', { class: 'dash-alert-icon' }, D.icon(alertIcon(alert.key), 18)),
        h('div', { class: 'dash-alert-body' },
          h('strong', { text: alert.title }),
          h('span', { class: 'muted small', text: alert.description })
        ),
        D.badge(U.faNum(alert.count), alert.tone),
        clickable ? h('span', { class: 'dash-alert-go', text: 'مشاهده' }) : null
      );
      return row;
    }));
  }

  function activityTone(action) {
    if (/(deleted|suspended|failed)/.test(action)) return 'red';
    if (/(rejected)/.test(action)) return 'orange';
    if (/(approved|reactivated|granted|published)/.test(action)) return 'green';
    if (/(export|quota)/.test(action)) return 'violet';
    return 'gray';
  }

  function activityFeed(items) {
    if (!items.length) {
      return D.emptyState('فعالیت مدیریتی تازه‌ای ثبت نشده است.', 'رویدادهای مجاز مدیران به‌ترتیب زمان اینجا نمایش داده می‌شوند.');
    }
    return h('ul', { class: 'activity-feed' }, items.map((item) => h('li', { class: 'activity-item' },
      h('span', { class: 'activity-dot tone-' + activityTone(item.action) }),
      h('div', { class: 'activity-body' },
        h('strong', { text: item.label }),
        h('span', { class: 'activity-meta', text: [item.actorName || 'سامانه', item.actorEmail].filter(Boolean).join(' · ') })
      ),
      h('time', { class: 'activity-time', text: item.createdAt ? U.formatDateTime(item.createdAt) : '—' })
    )));
  }

  function identityCard(overview) {
    const user = overview.user || (state().session || {}).user || {};
    const permissions = overview.permissions || [];
    const labels = overview.permissionLabels || CM.admin.PERMISSION_LABELS || {};
    return h('div', { class: 'card dash-identity' },
      h('div', { class: 'card-head' }, h('h3', { text: 'هویت و دسترسی' }), D.badge('مدیر کل سامانه', 'violet')),
      h('div', { class: 'admin-identity' },
        h('div', null,
          h('strong', { text: user.name || 'مدیر کل' }),
          h('div', { class: 'muted small', text: user.email || '' })
        ),
        D.badge(user.status === 'active' ? 'حساب فعال' : user.status || '—', user.status === 'active' ? 'green' : 'red')
      ),
      h('details', { class: 'dash-permissions' },
        h('summary', { text: 'مجوزهای مدیریتی (' + U.faNum(permissions.length) + ')' }),
        h('ul', { class: 'admin-permissions' }, permissions.map((permission) =>
          h('li', null, D.icon('check', 15), h('span', { text: labels[permission] || permission }))
        ))
      ),
      h('p', { class: 'muted small', text: 'نقش و مجوزها از حساب ذخیره‌شده در سرور خوانده می‌شوند؛ تغییر مقدارهای مرورگر اثری ندارد.' })
    );
  }

  // ------------------------------------------------------------- moderation

  /**
   * The legacy report queue settles through the same scoped confirmation the
   * moderation centre uses: the server refuses a decision without a fresh
   * password and a written reason, so the dialog collects both.
   */
  function moderationEnv() {
    return CM.superAdminContent.normalizeEnv({
      client: client(),
      withBusy: ctx().withBusy,
      errorBox: ctx().errorBox,
      infoBox: ctx().infoBox,
      setView: ctx().setView
    });
  }

  function moderate(report, action, reload) {
    const reject = action === 'reject';
    return CM.superAdminContent.runModeration(moderationEnv(), {
      scope: 'question.moderate',
      path: '/questions/' + encodeURIComponent(report.questionId) + '/moderate',
      action: action,
      destructive: reject,
      danger: reject,
      title: reject ? 'رد سؤال گزارش‌شده' : 'بازگرداندن سؤال به بانک',
      message: reject
        ? 'سؤال از بانک اشتراکی خارج می‌شود و گزارش‌های باز آن بسته می‌شوند.'
        : 'سؤال دوباره در بانک اشتراکی منتشر می‌شود و گزارش‌های باز آن بسته می‌شوند.',
      confirmText: reject ? 'رد سؤال' : 'بازگرداندن',
      successMessage: reject ? 'سؤال از بانک اشتراکی خارج شد.' : 'سؤال تأیید و منتشر شد.',
      onDone: reload
    });
  }

  function reportCard(report, reload) {
    const question = report.question || {};
    return h('article', { class: 'admin-report' },
      h('div', { class: 'admin-report-head' },
        h('strong', { text: snippet(question.text || 'سؤال حذف‌شده', 160) }),
        report.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : D.badge('منتشرشده', 'green')
      ),
      h('div', { class: 'chip-row' },
        D.badge('دلیل: ' + (report.reason || '—'), 'orange'),
        question.subject ? h('span', { class: 'chip', text: question.subject }) : null,
        question.grade ? h('span', { class: 'chip', text: 'پایه ' + question.grade }) : null
      ),
      report.note ? h('p', { class: 'muted small', text: report.note }) : null,
      h('div', { class: 'btn-row' },
        D.button('رد سؤال', {
          variant: 'ghost',
          small: true,
          icon: 'x',
          onclick: () => moderate(report, 'reject', reload)
        }),
        D.button('بازگرداندن', {
          variant: 'secondary',
          small: true,
          icon: 'check',
          onclick: () => moderate(report, 'restore', reload)
        })
      )
    );
  }

  async function loadModeration(host) {
    try {
      const reports = await client().get('/questions/reports');
      if (!reports.length) {
        ctx().setView(host, [
          h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' }), D.badge('مدیر کل', 'violet')),
          D.emptyState('گزارشی در انتظار بازبینی نیست.', 'گزارش‌های جدید معلمان اینجا نمایش داده می‌شوند.')
        ]);
        return;
      }
      const list = h('div', { class: 'admin-report-list' });
      reports.forEach((report) => list.appendChild(reportCard(report, () => loadModeration(host))));
      ctx().setView(host, [
        h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' }), D.badge(U.faNum(reports.length) + ' گزارش', 'orange')),
        list
      ]);
    } catch (error) {
      ctx().setView(host, [
        h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' })),
        ctx().errorBox((error && error.message) || 'بارگذاری گزارش‌ها ممکن نشد.')
      ]);
    }
  }

  // ------------------------------------------------------------------ page

  async function render(host, options) {
    const opts = options || {};
    const range = state().adminRange || 'day';
    const openTab = typeof opts.openTab === 'function' ? opts.openTab : () => {};
    const moderationHost = h('div', { class: 'card', id: 'admin-moderation' },
      h('div', { class: 'loading', text: 'در حال بارگذاری گزارش‌ها…' })
    );

    ctx().setView(host, [
      ctx().pageHead(
        'داشبورد عملیاتی',
        'آمار زندهٔ سامانه، روند فعالیت و صف‌های مدیریتی؛ همه از دادهٔ واقعی پایگاه داده.',
        [D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => render(host, opts).catch(() => undefined) })]
      ),
      h('div', { class: 'loading', text: 'در حال دریافت آمار سامانه…' })
    ]);

    let dashboard;
    let activity;
    let overview;
    try {
      const results = await Promise.all([
        client().get('/admin/dashboard?range=' + range),
        client().get('/admin/activity?limit=12'),
        client().get('/admin/overview').catch(() => null)
      ]);
      dashboard = results[0];
      activity = results[1] || { items: [] };
      overview = results[2] || {};
    } catch (error) {
      ctx().setView(host, [
        ctx().pageHead('داشبورد عملیاتی', 'آمار زندهٔ سامانه، روند فعالیت و صف‌های مدیریتی.'),
        ctx().errorBox((error && error.message) || 'بارگذاری داشبورد ممکن نشد.')
      ]);
      return;
    }

    const users = dashboard.users || {};
    const teachers = users.teachers || {};
    const students = users.students || {};
    const content = dashboard.content || {};
    const questions = content.questions || {};
    const exams = content.exams || {};
    const games = content.games || {};
    const attempts = dashboard.attempts || {};
    const ai = dashboard.ai || {};
    const duplicates = dashboard.duplicates || {};
    const reports = dashboard.reports || {};
    const answerSheets = dashboard.answerSheets || {};
    const trends = dashboard.trends || { buckets: [], totals: {} };
    const buckets = trends.buckets || [];
    const totals = trends.totals || {};

    const handlers = {
      alert: (alert) => {
        if (alert.target === 'teachers:pending') openTab('teachers', 'pending');
        else if (alert.target === 'moderation') {
          const target = root.document.getElementById('admin-moderation');
          if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    };

    const rangeTabs = h('div', { class: 'analytics-tabs dash-range' }, RANGES.map((item) =>
      h('button', {
        type: 'button',
        class: 'analytics-tab' + (range === item.value ? ' active' : ''),
        onclick: () => {
          state().adminRange = item.value;
          render(host, opts).catch(() => undefined);
        }
      }, item.label)
    ));

    ctx().setView(host, [
      ctx().pageHead(
        'داشبورد عملیاتی',
        'آمار زندهٔ سامانه، روند فعالیت و صف‌های مدیریتی؛ همه از دادهٔ واقعی پایگاه داده.',
        [D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => render(host, opts).catch(() => undefined) })]
      ),
      alertsSection(dashboard.alerts || [], handlers),
      h('div', { class: 'stat-grid' },
        stat('معلمان', metric(teachers.total), 'کل حساب‌های معلم', 'users', null, () => openTab('teachers')),
        stat('در انتظار تأیید', metric(teachers.pending), 'نیازمند تصمیم مدیر', 'clock', 'orange', () => openTab('teachers', 'pending')),
        stat('دانش‌آموزان', metric(students.total), U.faNum(students.active || 0) + ' فعال', 'student', null, () => openTab('students')),
        stat('فضاهای کاری', metric((users.workspaces || {}).total), 'مدارس و فضای معلمان', 'school', 'violet'),
        stat('کلاس‌ها', metric((users.classes || {}).total), 'کلاس‌های ثبت‌شده', 'school'),
        stat('سؤال منتشرشده', metric(questions.published), U.faNum(questions.active || 0) + ' سؤال فعال', 'bank', null, () => openTab('questions')),
        stat('آزمون منتشرشده', metric(exams.published), 'آزمون‌های آمادهٔ اجرا', 'exam'),
        stat('بازی منتشرشده', metric(games.published), U.faNum(games.shared || 0) + ' نسخهٔ اشتراکی', 'games'),
        stat('تلاش‌های آزمون', metric(attempts.total), U.faNum(attempts.inProgress || 0) + ' در جریان', 'assignment'),
        stat('پاسخ‌برگ منتشرشده', metric(answerSheets.released), 'بدون برگشت‌خورده', 'reports'),
        stat('گزارش باز', metric(reports.open), 'در انتظار بازبینی', 'warning', 'orange', () => handlers.alert({ target: 'moderation' })),
        stat('خطای AI (۲۴ ساعت)', metric(ai.errors24h), 'از ' + U.faNum(ai.requests24h || 0) + ' درخواست', 'warning'),
        stat('محتوای تکراری', metric(duplicates.pending), 'در انتظار بررسی', 'copy')
      ),
      h('div', { class: 'dash-section-head' },
        h('h2', { text: 'روند فعالیت' }),
        rangeTabs
      ),
      h('div', { class: 'dash-chart-grid' },
        chartCard('ثبت‌نام کاربران', 'حساب‌های معلم ساخته‌شده', buckets, 'signups', 'green', totals.signups || 0),
        chartCard('فعالیت آزمون‌ها', 'تلاش‌های آغازشده', buckets, 'attempts', 'violet', totals.attempts || 0),
        chartCard('سؤال‌های تازه', 'سؤال‌های ایجادشده', buckets, 'questions', 'orange', totals.questions || 0)
      ),
      h('div', { class: 'dash-grid' },
        h('div', { class: 'dash-stack' },
          h('div', { class: 'card' },
            h('div', { class: 'card-head' },
              h('h3', { text: 'آخرین فعالیت‌ها' }),
              D.badge('Audit', 'violet')
            ),
            activityFeed((activity && activity.items) || [])
          ),
          moderationHost
        ),
        identityCard(overview)
      ),
      h('p', { class: 'muted small dash-footnote', text: 'این داشبورد فقط‌خواندنی است؛ هیچ آمار یا رویدادی در آن نوشته، حذف یا ویرایش نمی‌شود. اطلاعات هویتی دانش‌آموزان در این صفحه نمایش داده نمی‌شود.' })
    ]);

    loadModeration(moderationHost).catch(() => undefined);
  }

  CM.superAdminDashboard = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
