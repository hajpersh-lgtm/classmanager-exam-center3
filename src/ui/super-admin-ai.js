/*
 * Server mode — super admin: central AI operations.
 *
 * Two views over the same real ledger:
 *  - مصرف: aggregated usage by feature/provider/day, the raw request table and
 *    a refund control for failed requests;
 *  - سهمیه‌ها: each teacher's effective daily limit and today's consumption,
 *    with a limit change and a controlled grant/charge.
 *
 * Every write asks for the current password and a written reason; the server
 * re-checks the permission, the scoped confirmation and the reason, and writes
 * an audit row. Cost is shown only when the ledger actually stored one.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const REAUTH_SCOPE = 'ai.quota';
  const STATUS_LABELS = { succeeded: 'موفق', failed: 'ناموفق', rejected: 'ردشده' };
  const STATUS_TONES = { succeeded: 'green', failed: 'red', rejected: 'orange' };

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function fa(value) {
    return U.faNum(Number(value) || 0);
  }

  function costText(value, currency) {
    if (value == null) return '—';
    return Number(value).toFixed(6) + (currency ? ' ' + currency : '');
  }

  // ----------------------------------------------------------------- status

  const STATE_TONES = {
    not_configured: 'gray',
    disabled: 'orange',
    unverified: 'violet',
    healthy: 'green',
    failing: 'red',
    unknown: 'gray'
  };

  function timestamp(value) {
    return value ? U.formatDateTime(value) : '—';
  }

  /**
   * Read-only provider diagnostics. The panel only formats the API's safe
   * status: provider, model, timeout, the two server-side gates and aggregate
   * ledger timestamps. It never receives or shows a credential, a header or a
   * provider payload, and a refresh makes no provider call.
   */
  async function renderStatus(host, options) {
    const env = S.normalizeEnv(options);
    const refresh = D.button('به‌روزرسانی وضعیت', { variant: 'ghost', icon: 'refresh' });
    refresh.addEventListener('click', env.withBusy(refresh, async () => {
      await draw();
    }));

    async function draw() {
      env.setView(host, [h('div', { class: 'card' }, h('div', { class: 'loading', text: 'در حال خواندن وضعیت ارائه‌دهنده…' }))]);
      let data;
      try {
        data = await env.client.get('/admin/ai/status');
      } catch (error) {
        env.setView(host, [h('div', { class: 'card' }, env.errorBox((error && error.message) || 'خواندن وضعیت هوش مصنوعی ممکن نشد.'))]);
        return;
      }
      const tone = STATE_TONES[data.state] || 'gray';
      const enabled = data.enabled || {};
      env.setView(host, [
        h('div', { class: 'card' },
          h('div', { class: 'card-head' },
            h('h3', { text: 'وضعیت ارائه‌دهندهٔ هوش مصنوعی' }),
            D.badge(data.stateLabel || 'نامشخص', tone),
            refresh
          ),
          h('div', { class: 'stats-grid' },
            D.statCard('ارائه‌دهنده', data.provider || '—', data.configured ? 'پیکربندی‌شده' : 'پیکربندی نشده', 'settings', data.configured ? 'blue' : 'gray'),
            D.statCard('مدل', data.model || '—', 'مدل تنظیم‌شده', 'dashboard', 'gray'),
            D.statCard('مهلت پاسخ', U.faNum(data.timeoutMs) + ' میلی‌ثانیه', 'مهلت هر درخواست', 'clock', 'gray'),
            D.statCard('دسترسی سرور', enabled.effective ? 'فعال' : 'غیرفعال', enabled.platform ? 'تنظیم پلتفرم روشن' : 'تنظیم پلتفرم خاموش', 'check', enabled.effective ? 'green' : 'orange'),
            D.statCard('آخرین موفقیت', timestamp(data.lastSuccessAt), 'از دفتر مصرف', 'up', data.lastSuccessAt ? 'green' : 'gray'),
            D.statCard('آخرین خطا', timestamp(data.lastFailureAt), data.lastError ? data.lastError.label : 'خطای ثبت‌شده‌ای نیست', 'warning', data.lastFailureAt ? 'red' : 'gray')
          ),
          D.notice(data.stateDetail || '', tone === 'red' ? 'warn' : 'info'),
          h('p', { class: 'small muted', text: 'این وضعیت فقط از پیکربندی سرور و دفتر مصرف خوانده می‌شود؛ برای نمایش آن هیچ درخواستی به ارائه‌دهنده فرستاده نمی‌شود و هیچ کلید یا مقدار محرمانه‌ای نمایش داده نمی‌شود.' }),
          data.telemetry && data.telemetry.available === false
            ? h('p', { class: 'small muted', text: 'دفتر مصرف در دسترس نبود؛ وضعیت عملیاتی نامشخص است.' })
            : null
        )
      ]);
    }

    await draw();
  }

  /**
   * One dialog for a sensitive AI operation: a required reason, the current
   * password, and the request itself. Resolves with the API result, or null.
   */
  function secureAction(options) {
    return new Promise((resolve) => {
      const reason = D.textarea({ placeholder: 'دلیل این تغییر (در گزارش حسابرسی ثبت می‌شود)' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      const confirm = D.button(options.confirmText || 'ثبت', {
        variant: options.variant || 'primary',
        onclick: () =>
          ctx().withBusy(confirm, async () => {
            errorHost.textContent = '';
            const note = reason.value.trim();
            if (note.length < 3) {
              errorHost.appendChild(ctx().errorBox('دلیل این عملیات را بنویسید (حداقل ۳ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(ctx().errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            try {
              const grant = await client().post('/admin/reauth', { password: password.value, scope: REAUTH_SCOPE });
              const payload = typeof options.body === 'function' ? options.body() : options.body || {};
              const result = await client()[options.method || 'post'](options.path, { ...payload, reason: note }, {
                headers: { 'x-admin-reauth': grant && grant.token }
              });
              finish(result);
              m.close();
              D.toast(options.successMessage || 'تغییر ثبت شد.', 'success');
            } catch (error) {
              errorHost.appendChild(ctx().errorBox((error && error.message) || 'عملیات انجام نشد.'));
            }
          })
      });
      const m = D.modal({
        title: options.title || 'تأیید عملیات حساس',
        subtitle: 'این تغییر در سرور اعمال و در گزارش حسابرسی ثبت می‌شود.',
        onClose: () => finish(null),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        options.message ? h('div', { class: 'notice notice-warn' }, h('span', { text: options.message })) : null,
        options.controls || null,
        D.field('دلیل (الزامی)', reason),
        D.field('گذرواژهٔ فعلی مدیر کل', password),
        errorHost
      ]);
    });
  }

  // ------------------------------------------------------------------- usage

  function barChart(byDay) {
    const max = byDay.reduce((peak, row) => Math.max(peak, Number(row.requests) || 0), 0) || 1;
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'روند روزانه' }), D.badge('UTC', 'gray')),
      h('div', { style: { padding: '0 16px 16px', display: 'grid', gap: '6px' } },
        byDay.length
          ? byDay.map((row) =>
              h('div', { style: { display: 'grid', gridTemplateColumns: '110px 1fr 64px', gap: '8px', alignItems: 'center' } },
                h('span', { class: 'small muted', text: U.formatDate(row.date) }),
                h('div', { style: { background: 'var(--surface-2, #eef2f7)', borderRadius: '6px', height: '10px', overflow: 'hidden' } },
                  h('div', {
                    style: {
                      width: Math.max(4, Math.round((Number(row.requests) / max) * 100)) + '%',
                      height: '100%',
                      background: 'var(--accent, #4f46e5)'
                    }
                  })
                ),
                h('span', { class: 'small', text: fa(row.requests) + ' درخواست' })
              )
            )
          : h('div', { class: 'muted small', text: 'در این بازه درخواستی ثبت نشده است.' })
      )
    );
  }

  function breakdownTable(title, rows, keyLabel, key) {
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: title })),
      D.dataTable({
        columns: [
          { title: keyLabel, render: (row) => h('span', { dir: 'ltr', text: row[key] || '—' }) },
          { title: 'درخواست', render: (row) => fa(row.requests) },
          { title: 'موفق', render: (row) => fa(row.succeeded) },
          { title: 'ناموفق', render: (row) => fa(row.failed) },
          { title: 'توکن', render: (row) => fa(row.tokens) },
          { title: 'هزینه', render: (row) => h('span', { dir: 'ltr', text: costText(row.cost, row.costCurrency) }) }
        ],
        rows
      })
    );
  }

  function renderUsage(host) {
    const feature = D.select([{ value: '', label: 'همهٔ قابلیت‌ها' }], '');
    const provider = D.select([{ value: '', label: 'همهٔ ارائه‌دهنده‌ها' }], '');
    const status = D.select(
      [{ value: '', label: 'همهٔ وضعیت‌ها' }].concat(Object.keys(STATUS_LABELS).map((key) => ({ value: key, label: STATUS_LABELS[key] }))),
      ''
    );
    const search = D.input({ placeholder: 'نام یا ایمیل معلم' });
    // Jalali pickers: the visible day is Persian, the value sent to the API
    // stays the same `YYYY-MM-DD` key the backend contract already expects.
    const from = CM.datepicker.create({ dateOnly: true, ariaLabel: 'از تاریخ', onChange: reload });
    const to = CM.datepicker.create({ dateOnly: true, ariaLabel: 'تا تاریخ', onChange: reload });
    const summaryHost = h('div');
    const tableHost = h('div');
    const countBadge = D.badge('—', 'violet');
    let page = 1;

    function query(pageNumber) {
      const params = new URLSearchParams();
      if (feature.value) params.set('feature', feature.value);
      if (provider.value) params.set('provider', provider.value);
      if (status.value) params.set('status', status.value);
      if (search.value.trim()) params.set('q', search.value.trim());
      if (from.getValue()) params.set('from', from.getValue());
      if (to.getValue()) params.set('to', to.getValue());
      params.set('page', String(pageNumber));
      params.set('pageSize', '25');
      return params.toString();
    }

    async function refund(row) {
      const result = await secureAction({
        title: 'بازپرداخت سهمیهٔ یک درخواست ناموفق',
        message: 'این درخواست ناموفق بازپرداخت می‌شود و یک واحد به سهمیهٔ همان روز افزوده می‌شود. بازپرداخت دوباره ممکن نیست.',
        path: '/admin/ai/usage/' + encodeURIComponent(row.id) + '/refund',
        confirmText: 'بازپرداخت',
        successMessage: 'سهمیه بازپرداخت شد.'
      });
      if (result) draw();
    }

    async function draw() {
      tableHost.textContent = '';
      tableHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری مصرف…' }));
      const result = await client().get('/admin/ai/usage?' + query(page));
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = fa(result.total) + ' درخواست';
      tableHost.textContent = '';
      if (!result.items.length) {
        tableHost.appendChild(D.emptyState('درخواستی با این فیلتر پیدا نشد.', 'بازه یا فیلترها را تغییر دهید.'));
        return;
      }
      tableHost.appendChild(
        D.dataTable({
          columns: [
            { title: 'زمان', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
            {
              title: 'معلم',
              render: (row) =>
                h('div', null,
                  h('div', { text: row.teacherName || '—' }),
                  row.teacherEmail ? h('span', { class: 'small muted', dir: 'ltr', text: row.teacherEmail }) : null)
            },
            { title: 'قابلیت', render: (row) => h('span', { dir: 'ltr', text: row.feature }) },
            { title: 'ارائه‌دهنده', render: (row) => h('span', { dir: 'ltr', text: (row.provider || '') + (row.model ? ' · ' + row.model : '') }) },
            { title: 'وضعیت', render: (row) => D.badge(STATUS_LABELS[row.status] || row.status, STATUS_TONES[row.status] || 'gray') },
            { title: 'توکن', render: (row) => (row.totalTokens == null ? '—' : fa(row.totalTokens)) },
            { title: 'تأخیر', render: (row) => fa(row.latencyMs) + ' ms' },
            { title: 'هزینه', render: (row) => h('span', { dir: 'ltr', text: costText(row.cost, row.costCurrency) }) },
            {
              title: 'اقدام',
              render: (row) => {
                if (row.status !== 'failed' || row.refundedAt) return h('span', { class: 'muted small', text: row.refundedAt ? 'بازپرداخت‌شده' : '—' });
                return D.button('بازپرداخت', { variant: 'ghost', small: true, icon: 'refresh', onclick: () => refund(row) });
              }
            }
          ],
          rows: result.items
        })
      );
      if ((result.totalPages || 1) > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              draw().catch((error) => D.toast((error && error.message) || 'بارگذاری مصرف ممکن نشد.', 'error'));
            }
          })
        );
      }
    }

    async function loadSummary() {
      summaryHost.textContent = '';
      summaryHost.appendChild(h('div', { class: 'loading', text: 'در حال محاسبهٔ خلاصه…' }));
      const summary = await client().get('/admin/ai/usage/summary?' + query(1));
      summaryHost.textContent = '';
      summaryHost.appendChild(
        h('div', { class: 'stat-grid' },
          D.statCard('درخواست‌ها', fa(summary.totals.requests), 'در بازهٔ انتخاب‌شده', 'chart', 'violet'),
          D.statCard('موفق', fa(summary.totals.succeeded), 'پاسخ قابل استفاده', 'check', 'green'),
          D.statCard('ناموفق', fa(summary.totals.failed), 'خطای ارائه‌دهنده', 'warning', summary.totals.failed ? 'red' : 'gray'),
          D.statCard('توکن', fa(summary.totals.tokens), 'مجموع توکن ثبت‌شده', 'dashboard', 'gray'),
          D.statCard(
            'هزینهٔ ثبت‌شده',
            summary.cost.available ? costText(summary.cost.total, summary.cost.currency) : 'نامشخص',
            summary.cost.available ? fa(summary.cost.events) + ' رویداد دارای قیمت' : 'قیمت ارائه‌دهنده ثبت نشده است',
            'star',
            summary.cost.available ? 'orange' : 'gray'
          )
        )
      );
      summaryHost.appendChild(
        h('div', { class: 'grid-2' }, barChart(summary.byDay), breakdownTable('بر اساس قابلیت', summary.byFeature, 'قابلیت', 'feature'))
      );
      summaryHost.appendChild(breakdownTable('بر اساس ارائه‌دهنده', summary.byProvider, 'ارائه‌دهنده', 'provider'));
    }

    function reload() {
      // A half-typed range is not a query: nothing is sent until both fields
      // hold a real Jalali day, so a stale range is never shown as the result.
      if (!from.isValid() || !to.isValid()) {
        D.toast('تاریخ واردشده معتبر نیست؛ قالب درست ۱۴۰۵/۰۹/۲۷ است.', 'error');
        return;
      }
      page = 1;
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری مصرف ممکن نشد.', 'error'));
      loadSummary().catch((error) => {
        summaryHost.textContent = '';
        summaryHost.appendChild(ctx().errorBox((error && error.message) || 'خلاصهٔ مصرف بارگذاری نشد.'));
      });
    }

    [feature, provider, status, search].forEach((control) => control.addEventListener('change', reload));

    client()
      .get('/admin/ai/usage/facets')
      .then((facets) => {
        (facets.features || []).forEach((item) => feature.appendChild(h('option', { value: item.value, text: item.value })));
        (facets.providers || []).forEach((item) => provider.appendChild(h('option', { value: item.value, text: item.value })));
      })
      .catch(() => {});

    ctx().setView(host, [
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'فیلترها' }),
          countBadge,
          h('div', { class: 'inline' }, feature, provider, status, search, from.el, to.el,
            D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => reload() }))
        )
      ),
      summaryHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'درخواست‌ها' })), tableHost)
    ]);
    loadSummary().catch((error) => {
      summaryHost.textContent = '';
      summaryHost.appendChild(ctx().errorBox((error && error.message) || 'خلاصهٔ مصرف بارگذاری نشد.'));
    });
    draw().catch((error) => {
      tableHost.textContent = '';
      tableHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری مصرف ممکن نشد.'));
    });
  }

  // ------------------------------------------------------------------ quotas

  function renderQuotas(host) {
    const search = D.input({ placeholder: 'نام یا ایمیل معلم' });
    const tableHost = h('div');
    const countBadge = D.badge('—', 'violet');
    let page = 1;

    function setLimit(row) {
      const input = D.input({ type: 'number', min: '0', max: '100000', dir: 'ltr', value: row.hasOverride ? String(row.limit) : '' });
      return secureAction({
        title: 'تنظیم سهمیهٔ روزانهٔ ' + (row.name || 'معلم'),
        message: 'خالی‌گذاشتن مقدار، سهمیهٔ پیش‌فرض سامانه را بازمی‌گرداند.',
        path: '/admin/ai/quotas/' + encodeURIComponent(row.userId) + '/limit',
        method: 'put',
        body: () => ({ dailyLimit: input.value.trim() === '' ? null : Number(input.value) }),
        confirmText: 'ذخیرهٔ سهمیه',
        successMessage: 'سهمیه به‌روزرسانی شد.',
        controls: D.field('سهمیهٔ روزانه (خالی = پیش‌فرض)', input)
      }).then((result) => {
        if (result) draw();
      });
    }

    function adjust(row) {
      const direction = D.select(
        [{ value: 'grant', label: 'اعطای سهمیه (کاهش مصرف امروز)' }, { value: 'charge', label: 'کسر سهمیه (افزایش مصرف امروز)' }],
        'grant'
      );
      const amount = D.input({ type: 'number', min: '1', max: '100000', dir: 'ltr', value: '1' });
      return secureAction({
        title: 'تغییر کنترل‌شدهٔ سهمیهٔ ' + (row.name || 'معلم'),
        message: 'این تغییر روی مصرف امروز اثر می‌گذارد و در دفتر تغییرات سهمیه ثبت می‌شود.',
        path: '/admin/ai/quotas/' + encodeURIComponent(row.userId) + '/adjust',
        confirmText: 'اعمال تغییر',
        successMessage: 'سهمیه تغییر کرد.',
        controls: h('div', { class: 'grid-2' }, D.field('نوع تغییر', direction), D.field('تعداد', amount)),
        body: () => {
          const size = Math.abs(Math.floor(Number(amount.value) || 0));
          return { delta: direction.value === 'charge' ? size : -size };
        }
      }).then((result) => {
        if (result) draw();
      });
    }

    async function draw() {
      tableHost.textContent = '';
      tableHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری سهمیه‌ها…' }));
      const params = new URLSearchParams();
      if (search.value.trim()) params.set('q', search.value.trim());
      params.set('page', String(page));
      params.set('pageSize', '25');
      const result = await client().get('/admin/ai/quotas?' + params.toString());
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = fa(result.total) + ' معلم';
      tableHost.textContent = '';
      if (!result.items.length) {
        tableHost.appendChild(D.emptyState('معلمی با این جست‌وجو پیدا نشد.', ''));
        return;
      }
      tableHost.appendChild(
        D.dataTable({
          columns: [
            {
              title: 'معلم',
              render: (row) =>
                h('div', null,
                  h('div', { text: row.name || '—' }),
                  h('span', { class: 'small muted', dir: 'ltr', text: row.email || '' }))
            },
            { title: 'سهمیهٔ روزانه', render: (row) => h('span', { class: 'inline' }, fa(row.limit), row.hasOverride ? D.badge('اختصاصی', 'violet') : D.badge('پیش‌فرض', 'gray')) },
            { title: 'مصرف امروز', render: (row) => fa(row.used) },
            { title: 'باقی‌مانده', render: (row) => D.badge(fa(row.remaining), row.remaining > 0 ? 'green' : 'red') },
            {
              title: 'اقدام',
              render: (row) =>
                h('div', { class: 'inline' },
                  D.button('تنظیم سهمیه', { variant: 'ghost', small: true, icon: 'settings', onclick: () => setLimit(row) }),
                  D.button('اعطا / کسر', { variant: 'ghost', small: true, icon: 'edit', onclick: () => adjust(row) }))
            }
          ],
          rows: result.items
        })
      );
      if ((result.totalPages || 1) > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              draw().catch((error) => D.toast((error && error.message) || 'بارگذاری سهمیه‌ها ممکن نشد.', 'error'));
            }
          })
        );
      }
    }

    search.addEventListener('change', () => {
      page = 1;
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری سهمیه‌ها ممکن نشد.', 'error'));
    });

    ctx().setView(host, [
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'سهمیهٔ معلمان' }),
          countBadge,
          h('div', { class: 'inline' }, search, D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() }))
        ),
        h('div', { class: 'small muted', style: { padding: '0 16px 12px' }, text: 'هر تغییر سهمیه نیازمند گذرواژهٔ مدیر و دلیل است و در گزارش حسابرسی ثبت می‌شود.' }),
        tableHost
      )
    ]);
    draw().catch((error) => {
      tableHost.textContent = '';
      tableHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری سهمیه‌ها ممکن نشد.'));
    });
  }

  // ------------------------------------------------------------------- page

  async function render(body) {
    const host = h('div');
    const statusHost = h('div');
    const usageButton = D.button('مصرف و هزینه', { variant: 'secondary', icon: 'chart', onclick: () => show('usage') });
    const quotaButton = D.button('سهمیه‌ها', { variant: 'ghost', icon: 'users', onclick: () => show('quotas') });
    let view = 'usage';

    function show(next) {
      view = next;
      usageButton.className = 'btn ' + (view === 'usage' ? 'btn-secondary' : 'btn-ghost');
      quotaButton.className = 'btn ' + (view === 'quotas' ? 'btn-secondary' : 'btn-ghost');
      host.textContent = '';
      if (view === 'usage') renderUsage(host);
      else renderQuotas(host);
    }

    ctx().setView(body, [
      ctx().pageHead('عملیات هوش مصنوعی', 'وضعیت ارائه‌دهنده، مصرف واقعی ثبت‌شده، هزینهٔ در دسترس و مدیریت کنترل‌شدهٔ سهمیهٔ معلمان.', [
        usageButton,
        quotaButton
      ]),
      statusHost,
      host
    ]);
    renderStatus(statusHost, { client: client(), state: state() }).catch(() => {});
    show('usage');
  }

  CM.superAdminAi = { render: render, renderStatus: renderStatus };
})(typeof window !== 'undefined' ? window : globalThis);
