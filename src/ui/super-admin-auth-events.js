/*
 * Server mode — super admin: authentication events.
 *
 * Read-only view over `/admin/auth-events` and `/admin/auth-events/summary`.
 * Every row is a security fact the API recorded (a sign-in, a refused attempt,
 * a sign-out, an expired or revoked session); this module only formats and
 * draws it. Nothing here can edit or delete an event, and no secret is ever
 * part of a row — the API stores an internal reason code, never a password,
 * token or recovery code.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const EVENT_LABELS = {
    'login.success': 'ورود موفق',
    'login.failed': 'ورود ناموفق',
    logout: 'خروج',
    'session.expired': 'انقضای نشست',
    'session.revoked': 'ابطال نشست'
  };

  const OUTCOMES = {
    success: { label: 'موفق', tone: 'green' },
    failure: { label: 'ناموفق', tone: 'red' }
  };

  /** Internal failure codes → readable Persian. An unknown code is shown raw. */
  const REASONS = {
    invalid_credentials: 'اطلاعات ورود نادرست',
    method_disabled: 'روش ورود غیرفعال',
    rate_limited: 'محدودیت تلاش',
    account_pending: 'حساب در انتظار تأیید',
    account_rejected: 'حساب ردشده',
    account_suspended: 'حساب تعلیق‌شده',
    account_inactive: 'حساب غیرفعال',
    unknown_token: 'توکن نشست ناشناس',
    refresh_expired: 'انقضای توکن نشست',
    refresh_reuse: 'استفادهٔ مجدد از توکن نشست',
    'password.changed': 'تغییر گذرواژه',
    'password.reset': 'بازنشانی گذرواژه',
    logout_all: 'خروج از همهٔ دستگاه‌ها',
    'admin.suspended': 'تعلیق توسط مدیر',
    'admin.rejected': 'رد حساب توسط مدیر',
    'admin.deleted': 'حذف حساب توسط مدیر'
  };

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function eventLabel(type) {
    return EVENT_LABELS[type] || type;
  }

  function reasonLabel(reason) {
    return REASONS[reason] || reason || '';
  }

  /** The few metadata keys the API stores, in readable Persian. */
  const METADATA_LABELS = {
    method: 'روش ورود',
    count: 'تعداد نشست',
    scope: 'دامنهٔ ورود'
  };

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 90;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  function eventTone(type) {
    if (type === 'login.success') return 'green';
    if (type === 'login.failed' || type === 'session.expired') return 'orange';
    if (type === 'session.revoked') return 'red';
    return 'gray';
  }

  function accountCell(row) {
    if (row.user) {
      return h('div', null, h('span', { class: 'row-title', text: row.user.name || row.user.email }), h('span', { class: 'sub', text: row.user.email }));
    }
    if (row.student) {
      return h('div', null, h('span', { class: 'row-title', text: row.student.fullName }), h('span', { class: 'sub', text: 'حساب دانش‌آموزی' }));
    }
    // A refused attempt that never proved ownership of an account.
    return h('span', { class: 'small muted', text: 'شناسایی‌نشده' });
  }

  /** Non-sensitive detail only: what the API stored, nothing it did not. */
  function openDetail(row) {
    const fields = [
      ['رویداد', eventLabel(row.eventType)],
      ['نتیجه', (OUTCOMES[row.outcome] || { label: row.outcome }).label],
      ['علت', reasonLabel(row.reason) || '—'],
      ['حساب کاربری', row.user ? row.user.name + ' — ' + row.user.email : row.student ? row.student.fullName : 'شناسایی‌نشده'],
      ['زمان', U.formatDateTime(row.createdAt)],
      ['نشانی IP', row.ip || '—'],
      ['مرورگر / دستگاه', row.userAgent || '—']
    ];
    const metadataKeys = row.metadata && typeof row.metadata === 'object' ? Object.keys(row.metadata) : [];
    metadataKeys.forEach((key) => fields.push([METADATA_LABELS[key] || key, String(row.metadata[key])]));
    const m = D.modal({
      title: 'جزئیات رویداد',
      subtitle: eventLabel(row.eventType) + ' — ' + U.formatDateTime(row.createdAt),
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    D.append(m.body, [
      h('dl', { class: 'kv' }, fields.map((pair) => [
        h('dt', { text: pair[0] }),
        h('dd', { dir: pair[0] === 'نشانی IP' || pair[0] === 'مرورگر / دستگاه' ? 'ltr' : null, text: pair[1] })
      ])),
      h('p', { class: 'small muted', text: 'این رویداد فقط‌خواندنی است و گذرواژه، توکن یا کد بازیابی هرگز در آن ذخیره نمی‌شود.' })
    ]);
  }

  // ---------------------------------------------------------------- summary

  function renderSummary(host, data) {
    host.textContent = '';
    const summary = data || {};
    host.appendChild(D.statCard(
      'رویدادهای ۲۴ ساعت',
      U.faNum(summary.total || 0),
      U.faNum(summary.successes || 0) + ' موفق · ' + U.faNum(summary.failures || 0) + ' ناموفق',
      'shield',
      null
    ));
    host.appendChild(D.statCard(
      'ورودهای ناموفق',
      U.faNum(summary.failures || 0),
      'در ۲۴ ساعت گذشته',
      'warning',
      (summary.failures || 0) > 0 ? 'orange' : null
    ));
    const ips = summary.suspiciousIps || [];
    host.appendChild(D.statCard(
      'نشانی‌های مشکوک',
      U.faNum(ips.length),
      ips.length ? 'تلاش ناموفق مکرر از یک نشانی' : 'فعالیت مشکوکی دیده نشد',
      'filter',
      ips.length ? 'red' : null
    ));

    const reasons = summary.failedByReason || [];
    if (ips.length || reasons.length) {
      host.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'نشانه‌های فعالیت مشکوک' }), D.badge('۲۴ ساعت', 'violet')),
        h('div', { class: 'chip-row', style: { padding: '0 16px 16px' } },
          ips.map((item) => h('span', { class: 'chip', dir: 'ltr', text: item.ip + ' — ' + U.faNum(item.failures) + ' تلاش' })),
          reasons.map((item) => h('span', { class: 'chip', text: (reasonLabel(item.reason) || 'بدون علت') + ' — ' + U.faNum(item.count) }))
        )
      ));
    }
  }

  // ------------------------------------------------------------------- page

  async function render(body) {
    const type = D.select(
      [{ value: '', label: 'همه رویدادها' }].concat(Object.keys(EVENT_LABELS).map((key) => ({ value: key, label: EVENT_LABELS[key] }))),
      state().adminEventType || ''
    );
    const outcome = D.select(
      [{ value: '', label: 'همه نتایج' }, { value: 'success', label: 'موفق' }, { value: 'failure', label: 'ناموفق' }],
      state().adminEventOutcome || ''
    );
    const search = D.input({ placeholder: 'ایمیل یا نام حساب' });
    // Jalali pickers: the visible day is Persian, the value sent to the API
    // stays the same `YYYY-MM-DD` key the backend contract already expects.
    const from = CM.datepicker.create({ dateOnly: true, ariaLabel: 'از تاریخ', onChange: reload });
    const to = CM.datepicker.create({ dateOnly: true, ariaLabel: 'تا تاریخ', onChange: reload });
    const countBadge = D.badge('—', 'violet');
    const summaryHost = h('div', { class: 'stat-grid' });
    const host = h('div');
    let page = 1;

    async function draw() {
      state().adminEventType = type.value;
      state().adminEventOutcome = outcome.value;
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری رویدادها…' }));
      const params = new URLSearchParams();
      if (type.value) params.set('type', type.value);
      if (outcome.value) params.set('outcome', outcome.value);
      if (search.value.trim()) params.set('q', search.value.trim());
      if (from.getValue()) params.set('from', from.getValue());
      if (to.getValue()) params.set('to', to.getValue());
      params.set('page', String(page));
      params.set('pageSize', '25');
      const result = await client().get('/admin/auth-events?' + params.toString());
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' رویداد';
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('رویدادی با این فیلتر پیدا نشد.', 'با تغییر نوع رویداد، نتیجه یا بازهٔ زمانی دوباره بررسی کنید.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          { title: 'زمان', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
          {
            title: 'رویداد',
            render: (row) => h('div', null,
              h('div', { class: 'inline' }, D.badge(eventLabel(row.eventType), eventTone(row.eventType))),
              row.reason ? h('span', { class: 'sub', text: reasonLabel(row.reason) }) : null)
          },
          { title: 'حساب', render: (row) => accountCell(row) },
          {
            title: 'نتیجه',
            render: (row) => {
              const meta = OUTCOMES[row.outcome] || { label: row.outcome, tone: 'gray' };
              return D.badge(meta.label, meta.tone);
            }
          },
          { title: 'نشانی IP', render: (row) => h('span', { dir: 'ltr', text: row.ip || '—' }) },
          { title: 'دستگاه', render: (row) => h('span', { class: 'small muted', text: snippet(row.userAgent, 34) }) },
          { title: 'جزئیات', render: (row) => D.button('جزئیات', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openDetail(row) }) }
        ],
        rows
      }));
      if ((result.totalPages || 1) > 1) {
        host.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
          onChange: (next) => {
            page = next;
            draw().catch((error) => D.toast((error && error.message) || 'بارگذاری رویدادها ممکن نشد.', 'error'));
          }
        }));
      }
    }

    function reload() {
      // A half-typed range is not a query: nothing is sent until both fields
      // hold a real Jalali day, so a stale range is never shown as the result.
      if (!from.isValid() || !to.isValid()) {
        D.toast('تاریخ واردشده معتبر نیست؛ قالب درست ۱۴۰۵/۰۹/۲۷ است.', 'error');
        return;
      }
      page = 1;
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری رویدادها ممکن نشد.', 'error'));
      loadSummary();
    }

    async function loadSummary() {
      try {
        renderSummary(summaryHost, await client().get('/admin/auth-events/summary'));
      } catch (error) {
        summaryHost.textContent = '';
        summaryHost.appendChild(ctx().errorBox((error && error.message) || 'خلاصهٔ رویدادها بارگذاری نشد.'));
      }
    }

    type.addEventListener('change', reload);
    outcome.addEventListener('change', reload);
    search.addEventListener('change', reload);

    ctx().setView(body, [
      ctx().pageHead('رویدادهای امنیتی', 'ورودها، تلاش‌های ناموفق، خروج و نشست‌های باطل‌شدهٔ سامانه؛ فقط‌خواندنی و بدون هیچ دادهٔ محرمانه.', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => reload() })
      ]),
      summaryHost,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'فهرست رویدادها' }),
          countBadge,
          h('div', { class: 'inline admin-event-filters' }, type, outcome, search, from.el, to.el)
        ),
        host)
    ]);

    loadSummary();
    await draw();
  }

  CM.superAdminAuthEvents = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
