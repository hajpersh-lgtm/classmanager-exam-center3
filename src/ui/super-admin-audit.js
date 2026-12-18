/*
 * Server mode — super admin: platform-wide audit explorer.
 *
 * Read-only view over `/admin/audit-events`. Every row is a permanent
 * administrative fact: the API cannot update or delete one, and the database
 * itself refuses it. This module only filters, formats and draws rows.
 *
 * Nothing here is a control over data: filters and paging are query strings,
 * and the detail view renders the API's already-redacted metadata.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const CATEGORY_LABELS = {
    authentication: 'احراز هویت',
    account: 'مدیریت حساب',
    content: 'مدیریت محتوا',
    settings: 'تنظیمات سامانه',
    other: 'سایر'
  };

  const CATEGORY_TONES = {
    authentication: 'violet',
    account: 'green',
    content: 'orange',
    settings: 'gray',
    other: 'gray'
  };

  /** Known action codes → readable Persian. An unknown code is shown raw. */
  const ACTION_LABELS = {
    'admin.bootstrap.created': 'ایجاد حساب مدیر کل',
    'admin.reauth.granted': 'تأیید هویت مدیر کل',
    'admin.reauth.failed': 'تأیید هویت ناموفق مدیر کل',
    'admin.teacher.approved': 'تأیید حساب معلم',
    'admin.teacher.rejected': 'رد حساب معلم',
    'admin.teacher.suspended': 'تعلیق حساب معلم',
    'admin.teacher.reactivated': 'فعال‌سازی مجدد معلم',
    'admin.teacher.deleted': 'حذف حساب معلم',
    'admin.teacher.profile_updated': 'ویرایش پروفایل معلم',
    'admin.teacher.recovery.issued': 'صدور کد بازیابی معلم',
    'admin.teacher.recovery.reset': 'بازنشانی گذرواژهٔ معلم',
    'admin.teacher.recovery.failed': 'تلاش ناموفق بازیابی معلم',
    'admin.student.suspended': 'تعلیق حساب دانش‌آموز',
    'admin.student.reactivated': 'فعال‌سازی مجدد دانش‌آموز',
    'admin.student.profile_updated': 'ویرایش پروفایل دانش‌آموز',
    'admin.student.national_code_changed': 'اصلاح کد ملی دانش‌آموز',
    'admin.student.photo_viewed': 'مشاهدهٔ عکس دانش‌آموز',
    'admin.student.relationship.approved': 'تأیید عضویت دانش‌آموز',
    'admin.student.relationship.rejected': 'رد عضویت دانش‌آموز',
    'admin.student.relationship.revoked': 'لغو عضویت دانش‌آموز',
    'admin.student.relationship.restored': 'بازگردانی عضویت دانش‌آموز',
    'admin.student.relationship.moved': 'جابه‌جایی دانش‌آموز',
    'admin.class.status_changed': 'تغییر وضعیت کلاس',
    'admin.report.content_action': 'اقدام روی محتوای گزارش‌شده',
    'admin.session.revoked': 'ابطال یک نشست توسط مدیر',
    'admin.session.revoked_all': 'ابطال همهٔ نشست‌های یک حساب',
    'admin.ai_quota.updated': 'به‌روزرسانی سهمیهٔ هوش مصنوعی',
    'auth.password.changed': 'تغییر گذرواژهٔ مدیر',
    'auth.student.password.changed': 'تغییر گذرواژهٔ دانش‌آموز',
    'auth.teacher.login': 'ورود معلم',
    'auth.student.login': 'ورود دانش‌آموز',
    'auth.teacher.registered': 'ثبت‌نام معلم',
    'auth.teacher.password.reset': 'بازنشانی گذرواژهٔ معلم',
    'auth.sessions.revoked': 'ابطال نشست‌ها',
    'auth.events.purged': 'پاکسازی رویدادهای احراز هویت',
    'exam.published': 'انتشار آزمون',
    'exam.created': 'ایجاد آزمون',
    'exam.deleted': 'حذف آزمون',
    'game.published': 'انتشار بازی',
    'question.published_by_admin': 'انتشار سؤال توسط مدیر',
    'question.unpublished_by_admin': 'لغو انتشار سؤال توسط مدیر',
    'question.archived_by_admin': 'بایگانی سؤال توسط مدیر',
    'question.owner_changed_by_admin': 'تغییر مالک سؤال',
    'workspace.exported': 'خروجی گرفتن از فضای کاری',
    'workspace.imported': 'بازیابی فضای کاری'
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

  function actionLabel(action) {
    return ACTION_LABELS[action] || action || '—';
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 90;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  function actorText(actor) {
    if (!actor) return 'سامانه / ناشناس';
    if (actor.kind === 'student') return actor.name || 'دانش‌آموز';
    return [actor.name, actor.email].filter(Boolean).join(' — ') || 'مدیر';
  }

  /**
   * One metadata value as text. A real ISO-8601 instant — or a calendar day in
   * a field named like one — is shown in Jalali; identifiers, codes, IPs,
   * tokens and ordinary text stay byte-for-byte as the API returned them. The
   * stored record is never touched: only this rendering changes.
   */
  function formatMeta(value, key) {
    return U.formatMetaValue(value, key);
  }

  function kv(label, value) {
    return h('div', { class: 'audit-kv' },
      h('span', { class: 'audit-kv-label', text: label }),
      typeof value === 'string' ? h('span', { class: 'audit-kv-value', text: value }) : value);
  }

  function metadataBlock(metadata) {
    const keys = Object.keys(metadata || {});
    if (!keys.length) return h('p', { class: 'small muted', text: 'فرادادهٔ اضافه‌ای برای این رویداد ثبت نشده است.' });
    return h('div', { class: 'audit-meta' }, keys.map((key) => {
      const raw = metadata[key];
      // A converted value keeps its stored instant in the tooltip, so the
      // Jalali rendering never hides what the audit record actually holds.
      const converted = U.isIsoTimestamp(raw) ||
        (U.isDateKey(key) && U.isDateOnly(raw) && !!U.parseDateOnly(raw));
      return h('div', { class: 'audit-meta-row' },
        h('span', { class: 'audit-meta-key', dir: 'ltr', text: key }),
        h('span', {
          class: 'audit-meta-value',
          text: formatMeta(raw, key),
          title: converted ? String(raw) : null
        })
      );
    }));
  }

  // ---------------------------------------------------------------- detail

  async function openDetail(row) {
    const m = D.modal({
      title: 'جزئیات رویداد حسابرسی',
      subtitle: 'این رکورد فقط‌خواندنی و تغییرناپذیر است.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    m.body.textContent = '';
    m.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' }));
    try {
      const event = await client().get('/admin/audit-events/' + encodeURIComponent(row.id));
      m.body.textContent = '';
      D.append(m.body, [
        h('div', { class: 'audit-detail-grid' },
          kv('زمان', event.createdAt ? U.formatDateTime(event.createdAt) : '—'),
          kv('دسته', D.badge(CATEGORY_LABELS[event.category] || event.category, CATEGORY_TONES[event.category])),
          kv('اقدام', h('span', null,
            h('strong', { text: actionLabel(event.action) }),
            h('div', { class: 'small muted', dir: 'ltr', text: event.action || '—' }))),
          kv('کاربر عامل', actorText(event.actor)),
          kv('هدف', h('span', null,
            h('strong', { text: event.entity || '—' }),
            event.entityId ? h('div', { class: 'small muted', dir: 'ltr', text: event.entityId }) : null)),
          kv('نشانی IP', h('span', { class: 'mono', dir: 'ltr', text: event.ip || '—' })),
          kv('فضای کاری', h('span', { class: 'mono', dir: 'ltr', text: event.workspaceId || '—' })),
          kv('دلیل ثبت‌شده', event.reason || '—')
        ),
        h('h3', { class: 'audit-meta-title', text: 'فرادادهٔ امن' }),
        metadataBlock(event.metadata),
        h('div', { class: 'notice notice-info' },
          h('span', { text: 'رمزها، توکن‌ها و کدهای ملی در این نمایش پوشانده شده‌اند؛ رکورد اصلی در پایگاه داده تغییرناپذیر است.' }))
      ]);
    } catch (error) {
      m.body.textContent = '';
      m.body.appendChild(ctx().errorBox((error && error.message) || 'دریافت جزئیات رویداد ممکن نشد.'));
    }
  }

  // ------------------------------------------------------------------ page

  async function render(body) {
    const search = D.input({ class: 'input search-input', placeholder: 'جست‌وجوی اقدام، هدف یا کاربر' });
    const category = D.select(
      [{ value: '', label: 'همهٔ دسته‌ها' }].concat(Object.keys(CATEGORY_LABELS).map((key) => ({
        value: key,
        label: CATEGORY_LABELS[key]
      }))),
      ''
    );
    const action = D.select([{ value: '', label: 'همهٔ اقدام‌ها' }], '');
    const entity = D.select([{ value: '', label: 'همهٔ انواع هدف' }], '');
    // Jalali pickers: the control shows a Persian calendar day and hands the
    // API the same `YYYY-MM-DD` key the backend contract already expects.
    const from = CM.datepicker.create({ dateOnly: true, ariaLabel: 'از تاریخ', onChange: reload });
    const to = CM.datepicker.create({ dateOnly: true, ariaLabel: 'تا تاریخ', onChange: reload });
    const countBadge = D.badge('—', 'violet');
    const host = h('div');
    let page = 1;

    async function loadFacets() {
      try {
        const facets = await client().get('/admin/audit-events/facets');
        (facets.actions || []).forEach((item) => {
          const option = root.document.createElement('option');
          option.value = item.value;
          option.textContent = actionLabel(item.value) + ' (' + U.faNum(item.count) + ')';
          action.appendChild(option);
        });
        (facets.entities || []).forEach((item) => {
          const option = root.document.createElement('option');
          option.value = item.value;
          option.textContent = item.value + ' (' + U.faNum(item.count) + ')';
          entity.appendChild(option);
        });
      } catch (error) {
        // Filters still work without the facet lists; only the dropdowns are
        // shorter. The list itself reports its own failure.
      }
    }

    async function draw() {
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری گزارش حسابرسی…' }));
      const params = new URLSearchParams();
      if (search.value.trim()) params.set('q', search.value.trim());
      if (category.value) params.set('category', category.value);
      if (action.value) params.set('action', action.value);
      if (entity.value) params.set('entity', entity.value);
      if (from.getValue()) params.set('from', from.getValue());
      if (to.getValue()) params.set('to', to.getValue());
      params.set('page', String(page));
      params.set('pageSize', '25');
      const result = await client().get('/admin/audit-events?' + params.toString());
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' رویداد';
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('رویدادی با این فیلتر پیدا نشد.', 'بازهٔ زمانی یا دسته را تغییر دهید.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          { title: 'زمان', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
          { title: 'دسته', render: (row) => D.badge(CATEGORY_LABELS[row.category] || row.category, CATEGORY_TONES[row.category]) },
          {
            title: 'اقدام',
            render: (row) => h('div', null,
              h('div', { text: actionLabel(row.action) }),
              h('span', { class: 'small muted', dir: 'ltr', text: row.action || '' }))
          },
          {
            title: 'هدف',
            render: (row) => (row.entity
              ? h('div', null,
                  h('div', { text: row.entity }),
                  row.entityId ? h('span', { class: 'small muted', dir: 'ltr', text: snippet(row.entityId, 26) }) : null)
              : '—')
          },
          { title: 'کاربر عامل', render: (row) => h('span', { class: 'small', text: snippet(actorText(row.actor), 40) }) },
          { title: 'IP', render: (row) => h('span', { class: 'mono small', dir: 'ltr', text: row.ip || '—' }) },
          {
            title: 'جزئیات',
            render: (row) => D.button('جزئیات', {
              variant: 'ghost',
              small: true,
              icon: 'eye',
              onclick: () => openDetail(row)
            })
          }
        ],
        rows
      }));
      if ((result.totalPages || 1) > 1) {
        host.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
          onChange: (next) => {
            page = next;
            draw().catch((error) => D.toast((error && error.message) || 'بارگذاری گزارش ممکن نشد.', 'error'));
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
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری گزارش ممکن نشد.', 'error'));
    }

    [category, action, entity].forEach((control) => control.addEventListener('change', reload));
    search.addEventListener('change', reload);

    ctx().setView(body, [
      ctx().pageHead(
        'گزارش حسابرسی',
        'همهٔ رویدادهای مدیریتی سامانه؛ جست‌وجو و فیلتر، بدون امکان ویرایش یا حذف.',
        [D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => reload() })]
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'رویدادهای سامانه' }), countBadge),
        h('div', { class: 'filters' }, search, category, action, entity, from.el, to.el),
        host)
    ]);

    await loadFacets();
    await draw();
  }

  CM.superAdminAudit = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
