/*
 * Server mode — super admin: operational health centre (Phase I-2).
 *
 * Read-only over `/admin/health` and `/admin/health/incidents`, plus one
 * explicit `POST /admin/health/refresh`. The report arrives already sanitised
 * by the API — component status, latency, timestamps, recent error shapes —
 * and this module only formats and draws it. Nothing here is access control:
 * the API re-checks the platform role and the health permission on every call,
 * and it never sends a secret, a connection string or a stack trace.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const STATUS = {
    healthy: { label: 'سالم', tone: 'green' },
    degraded: { label: 'کاهش کارایی', tone: 'amber' },
    unavailable: { label: 'از دسترس خارج', tone: 'red' }
  };

  const COMPONENT = {
    api: 'سرویس API',
    database: 'پایگاه داده',
    migrations: 'مهاجرت‌های پایگاه داده',
    storage: 'فضای ذخیره‌سازی موقت',
    configuration: 'پیکربندی سامانه'
  };

  const INCIDENT_STATUS = {
    open: { label: 'باز', tone: 'red' },
    resolved: { label: 'بازیابی‌شده', tone: 'green' }
  };

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function componentLabel(component) {
    return COMPONENT[component] || component || '—';
  }

  function incidentStatusMeta(status) {
    return INCIDENT_STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  /** Uptime as a short Persian phrase; a raw second count means nothing to a reader. */
  function formatUptime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days) return U.faNum(days) + ' روز و ' + U.faNum(hours) + ' ساعت';
    if (hours) return U.faNum(hours) + ' ساعت و ' + U.faNum(minutes) + ' دقیقه';
    return U.faNum(minutes) + ' دقیقه';
  }

  function latency(value) {
    return U.faNum(Math.max(0, Math.round(Number(value) || 0))) + ' میلی‌ثانیه';
  }

  function duration(seconds) {
    if (seconds === null || seconds === undefined) return '—';
    return formatUptime(seconds);
  }

  function toneFor(status) {
    if (status === 'healthy') return 'green';
    if (status === 'degraded') return 'amber';
    return 'red';
  }

  // ------------------------------------------------------------------ page

  async function render(body, options) {
    const env = S.normalizeEnv(options);
    const state = env.state;
    let page = 1;
    let report = null;

    const reportHost = h('div');
    const errorsHost = h('div');
    const incidentsHost = h('div');
    const countBadge = D.badge('—', 'violet');
    const refreshedAt = h('span', { class: 'small muted', text: '' });

    const componentFilter = D.select(
      [{ value: '', label: 'همهٔ سرویس‌ها' }].concat(Object.keys(COMPONENT).map((key) => ({ value: key, label: COMPONENT[key] }))),
      state.adminHealthComponent || ''
    );
    const statusFilter = D.select(
      [{ value: '', label: 'همهٔ وضعیت‌ها' }, { value: 'open', label: 'باز' }, { value: 'resolved', label: 'بازیابی‌شده' }],
      state.adminHealthStatus || ''
    );

    const refreshButton = D.button('بررسی دوباره', { variant: 'ghost', icon: 'refresh' });
    refreshButton.addEventListener(
      'click',
      env.withBusy(refreshButton, async () => {
        try {
          await loadReport(true);
          page = 1;
          await drawIncidents();
        } catch (error) {
          S.fail(error);
        }
      })
    );

    function drawReport() {
      reportHost.textContent = '';
      const overall = statusMeta(report.status);
      const checks = Array.isArray(report.checks) ? report.checks : [];
      const database = checks.find((check) => check.component === 'database') || {};
      const degraded = checks.filter((check) => check.status !== 'healthy').length;

      reportHost.appendChild(
        h('div', { class: 'stat-grid' },
          D.statCard(
            'وضعیت کلی سامانه',
            overall.label,
            (report.cached ? 'از آخرین بررسی — ' : 'بررسی تازه — ') + U.formatDateTime(report.checkedAt),
            'shield',
            toneFor(report.status)
          ),
          D.statCard('مدت فعالیت سرویس', formatUptime(report.uptimeSeconds), 'نسخهٔ ' + String(report.version || '—'), 'clock', null),
          D.statCard(
            'تأخیر پایگاه داده',
            database.latencyMs === undefined ? '—' : latency(database.latencyMs),
            database.status ? statusMeta(database.status).label : 'بدون داده',
            'reports',
            database.status ? toneFor(database.status) : null
          ),
          D.statCard(
            'سرویس‌های نیازمند توجه',
            U.faNum(degraded),
            report.openIncidents === null || report.openIncidents === undefined
              ? 'رخدادهای باز در دسترس نیست'
              : U.faNum(report.openIncidents) + ' رخداد باز',
            'warning',
            degraded ? 'amber' : 'green'
          )
        )
      );

      reportHost.appendChild(
        h('div', { class: 'card' },
          h('div', { class: 'card-head' },
            h('h3', { text: 'وضعیت سرویس‌ها' }),
            D.badge(overall.label, overall.tone)
          ),
          checks.length
            ? D.dataTable({
                columns: [
                  {
                    title: 'سرویس',
                    render: (row) =>
                      h('div', null,
                        h('span', { class: 'row-title', text: row.label || componentLabel(row.component) }),
                        h('span', { class: 'sub', dir: 'ltr', text: row.component }))
                  },
                  {
                    title: 'وضعیت',
                    render: (row) => D.badge(statusMeta(row.status).label, statusMeta(row.status).tone)
                  },
                  { title: 'تأخیر', render: (row) => h('span', { text: latency(row.latencyMs) }) },
                  {
                    title: 'آخرین موفقیت',
                    render: (row) =>
                      h('span', { class: 'small muted', text: row.lastSuccessAt ? U.formatDateTime(row.lastSuccessAt) : 'ثبت نشده' })
                  },
                  { title: 'توضیح', render: (row) => h('span', { class: 'small', text: row.detail || '—' }) }
                ],
                rows: checks
              })
            : D.emptyState('وضعیتی گزارش نشده است.', 'بررسی دوباره را بزنید تا سرویس‌ها سنجیده شوند.')
        )
      );
    }

    function drawErrors() {
      errorsHost.textContent = '';
      const errors = Array.isArray(report.recentErrors) ? report.recentErrors : [];
      const card = h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'خطاهای عملیاتی تازه' }),
          D.badge(U.faNum(errors.length) + ' مورد', errors.length ? 'red' : 'gray')
        )
      );
      if (!errors.length) {
        card.appendChild(D.emptyState('خطای عملیاتی تازه‌ای ثبت نشده است.', 'خطاهای سمت سرور به‌صورت کوتاه و بدون دادهٔ محرمانه اینجا فهرست می‌شوند.'));
      } else {
        card.appendChild(
          D.dataTable({
            columns: [
              { title: 'زمان', render: (row) => h('span', { class: 'small', text: U.formatDateTime(row.lastAt || row.at) }) },
              { title: 'مسیر', render: (row) => h('span', { class: 'small', dir: 'ltr', text: row.method + ' ' + row.path }) },
              { title: 'کد', render: (row) => D.badge(String(row.status), row.status >= 500 ? 'red' : 'amber') },
              { title: 'کد خطا', render: (row) => h('span', { class: 'small muted', dir: 'ltr', text: row.code }) },
              { title: 'تکرار', render: (row) => h('span', { text: U.faNum(row.count || 1) }) }
            ],
            rows: errors
          })
        );
      }
      errorsHost.appendChild(card);
    }

    async function drawIncidents() {
      state.adminHealthComponent = componentFilter.value;
      state.adminHealthStatus = statusFilter.value;
      incidentsHost.textContent = '';
      incidentsHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری رخدادها…' }));
      let result;
      try {
        result = await env.client.get(
          '/admin/health/incidents' +
            S.buildQuery({
              component: componentFilter.value,
              status: statusFilter.value,
              page: page,
              pageSize: 10
            })
        );
      } catch (error) {
        incidentsHost.textContent = '';
        incidentsHost.appendChild(
          h('div', { class: 'notice notice-error', role: 'alert' },
            h('span', { text: (error && error.message) || 'بارگذاری رخدادها ممکن نشد.' }),
            D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => drawIncidents().catch(S.fail) }))
        );
        return;
      }
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return drawIncidents();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' رخداد';
      incidentsHost.textContent = '';
      if (!rows.length) {
        incidentsHost.appendChild(
          D.emptyState('رخدادی با این فیلتر پیدا نشد.', 'کاهش کارایی و بازیابی سرویس‌ها به‌صورت خودکار اینجا ثبت می‌شود.')
        );
        return;
      }
      incidentsHost.appendChild(
        D.dataTable({
          columns: [
            {
              title: 'سرویس',
              render: (row) =>
                h('div', null,
                  h('span', { class: 'row-title', text: row.componentLabel || componentLabel(row.component) }),
                  h('span', { class: 'sub', text: row.detail || '—' }))
            },
            {
              title: 'شدت',
              render: (row) => D.badge(statusMeta(row.severity).label, statusMeta(row.severity).tone)
            },
            {
              title: 'وضعیت',
              render: (row) =>
                D.badge(incidentStatusMeta(row.status).label, incidentStatusMeta(row.status).tone)
            },
            { title: 'تکرار', render: (row) => h('span', { text: U.faNum(row.occurrences || 1) }) },
            { title: 'شروع', render: (row) => h('span', { class: 'small', text: row.startedAt ? U.formatDateTime(row.startedAt) : '—' }) },
            {
              title: 'آخرین مشاهده',
              render: (row) => h('span', { class: 'small muted', text: row.lastSeenAt ? U.formatDateTime(row.lastSeenAt) : '—' })
            },
            { title: 'مدت', render: (row) => h('span', { class: 'small', text: duration(row.durationSeconds) }) }
          ],
          rows: rows
        })
      );
      if ((result.totalPages || 1) > 1) {
        incidentsHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              drawIncidents().catch(S.fail);
            }
          })
        );
      }
    }

    async function loadReport(force) {
      reportHost.textContent = '';
      reportHost.appendChild(h('div', { class: 'loading', text: 'در حال بررسی وضعیت سرویس‌ها…' }));
      try {
        report = force ? await env.client.post('/admin/health/refresh', {}) : await env.client.get('/admin/health');
      } catch (error) {
        reportHost.textContent = '';
        reportHost.appendChild(
          h('div', { class: 'notice notice-error', role: 'alert' },
            h('span', { text: (error && error.message) || 'دریافت وضعیت سلامت ممکن نشد.' }),
            D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => loadReport(false).catch(S.fail) }))
        );
        errorsHost.textContent = '';
        return;
      }
      refreshedAt.textContent = 'آخرین بررسی: ' + U.formatDateTime(report.checkedAt);
      drawReport();
      drawErrors();
    }

    componentFilter.addEventListener('change', () => {
      page = 1;
      drawIncidents().catch(S.fail);
    });
    statusFilter.addEventListener('change', () => {
      page = 1;
      drawIncidents().catch(S.fail);
    });

    env.setView(body, [
      env.pageHead(
        'مرکز سلامت',
        'وضعیت سرویس‌های داخلی، تأخیر پاسخ، رخدادهای عملیاتی و خطاهای تازه؛ این بخش فقط برای مدیر کل سامانه است.',
        [refreshedAt, refreshButton]
      ),
      reportHost,
      errorsHost,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تاریخچهٔ رخدادها' }),
          countBadge,
          h('div', { class: 'inline' }, componentFilter, statusFilter)
        ),
        incidentsHost)
    ]);

    await loadReport(false);
    await drawIncidents();
  }

  CM.superAdminHealth = {
    render,
    statusMeta,
    incidentStatusMeta,
    componentLabel,
    formatUptime,
    STATUS,
    COMPONENT,
    INCIDENT_STATUS
  };
})(typeof window !== 'undefined' ? window : globalThis);
