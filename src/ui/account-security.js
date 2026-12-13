/*
 * Account security — the signed-in account's own authentication history.
 *
 * One module serves the teacher workspace and the student portal: both read the
 * same session-scoped endpoint (`GET /auth/events`) and render the same list.
 * The identity is never part of the request — the API takes it from the session,
 * so a client cannot ask for another account's rows and this module never sends
 * an id it could.
 *
 * The API row carries only an event type, an outcome, an internal reason code,
 * the address, the user agent and the timestamp. Nothing here can edit or delete
 * an event, and no password, token, recovery code or national code exists in the
 * response to display in the first place.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  /** Server-side paging; the API caps pageSize at 50 and defaults to 20. */
  const PAGE_SIZE = 10;
  const ENDPOINT = '/auth/events';

  const EVENT_LABELS = {
    'login.success': 'ورود موفق',
    'login.failed': 'ورود ناموفق',
    logout: 'خروج',
    'session.expired': 'انقضای نشست',
    'session.revoked': 'ابطال نشست'
  };

  /** Each event type has its own glyph and tone, so the list reads at a glance. */
  const EVENT_STYLES = {
    'login.success': { icon: 'check', tone: 'green' },
    'login.failed': { icon: 'warning', tone: 'red' },
    logout: { icon: 'logout', tone: 'gray' },
    'session.expired': { icon: 'clock', tone: 'orange' },
    'session.revoked': { icon: 'lock', tone: 'red' }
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

  /*
   * A user agent string is long and mostly noise. The list shows a short label
   * ("Chrome · Windows") and the detail view keeps the full string. Order
   * matters: Edge and Opera also announce Chrome, and Chrome also announces
   * Safari.
   */
  const BROWSERS = [
    [/Edg\//i, 'Edge'],
    [/OPR\/|Opera/i, 'Opera'],
    [/Firefox\//i, 'Firefox'],
    [/Chrome\/|CriOS/i, 'Chrome'],
    [/Safari\//i, 'Safari']
  ];
  const SYSTEMS = [
    [/Windows/i, 'Windows'],
    [/Android/i, 'Android'],
    [/iPhone|iPad|iPod/i, 'iOS'],
    [/Mac OS X|Macintosh/i, 'macOS'],
    [/Linux/i, 'Linux']
  ];

  function eventLabel(type) {
    return EVENT_LABELS[type] || String(type || '');
  }

  function reasonLabel(reason) {
    return REASONS[reason] || reason || '';
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 40;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
  }

  /** "Chrome · Windows" when the user agent is recognised, a snippet otherwise. */
  function describeAgent(userAgent) {
    const ua = String(userAgent || '');
    if (!ua) return '';
    const browser = BROWSERS.find((entry) => entry[0].test(ua));
    const system = SYSTEMS.find((entry) => entry[0].test(ua));
    const parts = [browser && browser[1], system && system[1]].filter(Boolean);
    return parts.length ? parts.join(' · ') : snippet(ua, 40);
  }

  function eventTime(value) {
    return value ? U.formatDateTime(value) : '—';
  }

  /** Non-sensitive detail only: what the API returned, nothing it did not. */
  function openDetail(row) {
    const outcome = OUTCOMES[row.outcome] || { label: row.outcome || '' };
    const fields = [
      ['رویداد', eventLabel(row.eventType)],
      ['نتیجه', outcome.label]
    ];
    if (reasonLabel(row.reason)) fields.push(['علت', reasonLabel(row.reason)]);
    fields.push(['زمان', eventTime(row.createdAt)]);
    fields.push(['نشانی IP', row.ip || '—']);
    fields.push(['مرورگر / دستگاه', row.userAgent || '—']);
    const m = D.modal({
      title: 'جزئیات رویداد',
      subtitle: eventLabel(row.eventType) + ' — ' + eventTime(row.createdAt),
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

  /** One timeline row. The whole row is the button that opens its details. */
  function eventRow(row) {
    const style = EVENT_STYLES[row.eventType] || { icon: 'info', tone: 'gray' };
    const outcome = OUTCOMES[row.outcome] || { label: row.outcome || '', tone: 'gray' };
    const reason = reasonLabel(row.reason);
    const device = describeAgent(row.userAgent);
    return h('li', { class: 'security-event' },
      h('button', {
        type: 'button',
        class: 'security-event-btn',
        onclick: () => openDetail(row)
      },
        h('span', { class: 'security-dot tone-' + style.tone }, D.icon(style.icon, 17)),
        h('span', { class: 'security-body' },
          h('span', { class: 'security-title' },
            h('b', { text: eventLabel(row.eventType) }),
            D.badge(outcome.label, outcome.tone),
            h('span', { class: 'sr-only', text: '؛ نمایش جزئیات رویداد' })
          ),
          h('span', { class: 'security-meta' },
            h('span', { text: eventTime(row.createdAt) }),
            row.ip ? h('span', { dir: 'ltr', text: row.ip }) : null,
            device ? h('span', { text: device }) : null
          ),
          reason ? h('span', { class: 'security-reason', text: 'علت: ' + reason }) : null
        )
      )
    );
  }

  /**
   * Draws the page into `host`. `scope` only changes the wording ("حساب معلم"
   * vs "حساب دانش‌آموزی"); the request and the list are identical.
   */
  function render(options) {
    const opts = options || {};
    const host = opts.host;
    const client = opts.client;
    const scope = opts.scope === 'student' ? 'student' : 'teacher';
    let page = 1;

    const listHost = h('div');
    const countBadge = D.badge('—', 'violet');
    const refreshButton = D.button('به‌روزرسانی', {
      variant: 'ghost',
      icon: 'refresh',
      onclick: () => draw()
    });

    host.textContent = '';
    host.appendChild(D.pageHead(
      'امنیت حساب',
      (scope === 'student' ? 'ورودها، تلاش‌های ناموفق و پایان نشست‌های حساب دانش‌آموزی شما' : 'ورودها، تلاش‌های ناموفق و پایان نشست‌های حساب معلم شما') + ' — فقط‌خواندنی.',
      [refreshButton]
    ));
    host.appendChild(h('div', { class: 'notice' },
      D.icon('shield', 16),
      h('span', { text: 'این تاریخچه فقط برای حساب شما نمایش داده می‌شود و قابل ویرایش یا حذف نیست. گذرواژه، توکن نشست و کد بازیابی هرگز در آن ثبت نمی‌شود.' })
    ));
    host.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'تاریخچهٔ رویدادهای امنیتی' }), countBadge),
      listHost
    ));
    // The student's own controls; the teacher workspace has its own «امنیت حساب»
    // card on its settings screen (src/ui/server-teacher.js).
    if (scope === 'student') host.appendChild(studentControls(client));

    function showError(message) {
      countBadge.textContent = '—';
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: message })));
      listHost.appendChild(h('div', { class: 'btn-row' },
        D.button('تلاش دوباره', { variant: 'secondary', icon: 'refresh', onclick: () => draw() })
      ));
    }

    async function draw() {
      D.setBusy(refreshButton, true);
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری رویدادهای امنیتی…' }));
      let result;
      try {
        // The identity comes from the session cookie: no account id is sent.
        result = await client.get(ENDPOINT + '?page=' + page + '&pageSize=' + PAGE_SIZE);
      } catch (error) {
        showError((error && error.message) || 'دریافت تاریخچهٔ امنیتی ممکن نشد. دوباره تلاش کنید.');
        return;
      } finally {
        D.setBusy(refreshButton, false);
      }

      const items = (result && Array.isArray(result.items)) ? result.items : [];
      const totalPages = Math.max(1, Number(result && result.totalPages) || 1);
      if (page > totalPages) {
        page = totalPages;
        return draw();
      }
      countBadge.textContent = U.faNum(Number(result && result.total) || 0) + ' رویداد';
      listHost.textContent = '';
      if (!items.length) {
        listHost.appendChild(D.emptyState(
          'هنوز رویدادی برای این حساب ثبت نشده است.',
          'پس از نخستین ورود، خروج یا تلاش ناموفق، رویداد در همین صفحه نمایش داده می‌شود.'
        ));
        return;
      }
      const list = h('ol', { class: 'security-timeline' });
      items.forEach((row) => list.appendChild(eventRow(row)));
      listHost.appendChild(list);
      if (totalPages > 1) {
        listHost.appendChild(D.pager({
          page: Number(result.page) || page,
          totalPages,
          onChange: (next) => {
            page = next;
            draw();
          }
        }));
      }
    }

    return draw();
  }

  /**
   * A student's own account controls. Both endpoints read the identity from the
   * session, so nothing here decides who may change which password or session.
   */
  function studentControls(client) {
    const current = D.input({ type: 'password', autocomplete: 'current-password', dir: 'ltr', placeholder: 'گذرواژه فعلی' });
    const next = D.input({ type: 'password', autocomplete: 'new-password', dir: 'ltr', placeholder: 'گذرواژه جدید' });
    const errorHost = h('div');
    const save = D.button('تغییر گذرواژه', {
      icon: 'shield',
      onclick: async () => {
        errorHost.textContent = '';
        if (!current.value || !next.value) {
          errorHost.appendChild(D.notice('گذرواژه فعلی و گذرواژه جدید را وارد کنید.', 'error'));
          return;
        }
        if (next.value.length < 8) {
          errorHost.appendChild(D.notice('گذرواژه جدید باید حداقل ۸ نویسه باشد.', 'error'));
          return;
        }
        D.setBusy(save, true);
        try {
          await client.post('/auth/student/password', { currentPassword: current.value, newPassword: next.value });
          current.value = '';
          next.value = '';
          D.toast('گذرواژه تغییر کرد و نشست‌های دیگر بسته شدند.', 'success');
        } catch (error) {
          errorHost.appendChild(D.notice((error && error.message) || 'تغییر گذرواژه ممکن نشد.', 'error'));
        } finally {
          D.setBusy(save, false);
        }
      }
    });
    const endAll = D.button('خروج از همهٔ دستگاه‌ها', {
      variant: 'ghost',
      icon: 'logout',
      onclick: async () => {
        if (!root.confirm('همهٔ نشست‌های این حساب، از جمله همین دستگاه، بسته می‌شوند. ادامه می‌دهید؟')) return;
        D.setBusy(endAll, true);
        try {
          await client.post('/auth/logout-all');
          D.toast('همهٔ نشست‌ها بسته شد.', 'success');
          if (CM.serverCtx && CM.serverCtx.renderAuth) CM.serverCtx.renderAuth('student-login');
        } catch (error) {
          D.setBusy(endAll, false);
          D.toast((error && error.message) || 'خروج از همهٔ دستگاه‌ها ممکن نشد.', 'error');
        }
      }
    });
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'کنترل حساب' })),
      h('p', { class: 'muted', text: 'گذرواژهٔ خود را تغییر دهید یا همهٔ نشست‌ها را ببندید. با تغییر گذرواژه، نشست‌های دیگر بسته می‌شوند و همین دستگاه باز می‌ماند.' }),
      D.field('گذرواژه فعلی', current),
      D.field('گذرواژه جدید', next, 'حداقل ۸ نویسه.'),
      errorHost,
      h('div', { class: 'btn-row' }, save, endAll)
    );
  }

  CM.accountSecurity = {
    render: render,
    describeAgent: describeAgent,
    eventLabel: eventLabel,
    reasonLabel: reasonLabel
  };
})(typeof window !== 'undefined' ? window : globalThis);
