/*
 * Server mode — super admin: Backup & Restore Center (Phase I-3).
 *
 * The panel is an operational console, not a CRUD page: it shows the latest
 * verified recovery point, the live progress of a queued/running backup or
 * restore, the integrity state of every archive, retention/schedule settings and
 * a staged restore workflow with explicit warnings.
 *
 * Nothing here is access control. Every route re-checks the platform permission
 * in the database; restore, delete and settings changes additionally require the
 * administrator password (scoped re-authentication) and a written reason. The
 * download link is single-use and expires after five minutes.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const STATUS = {
    queued: { label: 'در صف', tone: 'gray' },
    running: { label: 'در حال اجرا', tone: 'violet' },
    verifying: { label: 'در حال بررسی', tone: 'violet' },
    completed: { label: 'کامل و تأییدشده', tone: 'green' },
    failed: { label: 'ناموفق', tone: 'red' },
    corrupted: { label: 'آسیب‌دیده', tone: 'red' }
  };

  const TRIGGER = {
    manual: 'دستی',
    scheduled: 'زمان‌بندی‌شده',
    pre_restore: 'ایمنی پیش از بازیابی'
  };

  const KIND = {
    full: 'پشتیبان کامل',
    safety: 'نسخهٔ ایمنی'
  };

  const RESTORE_STATUS = {
    queued: { label: 'در صف', tone: 'gray' },
    running: { label: 'در حال اجرا', tone: 'violet' },
    validating: { label: 'در حال اعتبارسنجی', tone: 'violet' },
    completed: { label: 'بازیابی شد', tone: 'green' },
    failed: { label: 'ناموفق', tone: 'red' },
    rolled_back: { label: 'بازگردانی شد', tone: 'amber' }
  };

  const STAGE = {
    queued: 'در صف',
    snapshot: 'تهیهٔ عکس لحظه‌ای',
    'table:': 'خواندن جدول',
    verifying: 'بررسی مهر صحت',
    'verification-failed': 'بررسی ناموفق',
    completed: 'پایان',
    failed: 'خطا',
    interrupted: 'متوقف‌شده',
    safety_backup: 'تهیهٔ نسخهٔ ایمنی',
    staging: 'بازنویسی در محیط موقت',
    cutover: 'تعویض اتمی',
    rolled_back: 'بازگردانی خودکار',
    'restore:': 'بازنویسی جدول'
  };

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function restoreStatusMeta(status) {
    return RESTORE_STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return U.faNum(value) + ' بایت';
    const units = ['کیلوبایت', 'مگابایت', 'گیگابایت', 'ترابایت'];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return U.faNum(Math.round(size * 10) / 10) + ' ' + units[index];
  }

  function percent(value) {
    return U.faNum(Math.max(0, Math.min(100, Math.round(Number(value) || 0)))) + '٪';
  }

  function stageLabel(stage) {
    const value = String(stage || '');
    if (STAGE[value]) return STAGE[value];
    const prefix = value.indexOf(':') >= 0 ? value.slice(0, value.indexOf(':') + 1) : '';
    return STAGE[prefix] || value || '—';
  }

  function progressBar(value, label) {
    const fill = h('span', { style: { width: Math.max(0, Math.min(100, Number(value) || 0)) + '%' } });
    return h('div', { class: 'progress-row' },
      h('div', { class: 'progress-label' }, h('span', { text: label || 'پیشرفت' }), h('span', { text: percent(value) })),
      h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': String(Math.round(Number(value) || 0)), 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill)
    );
  }

  function keyValue(rows) {
    return h('dl', { class: 'kv-list' }, rows.map((row) =>
      h('div', { class: 'kv-row' },
        h('dt', { text: row[0] }),
        h('dd', row[2] === 'ltr' ? { dir: 'ltr', class: 'mono small', text: row[1] || '—' } : { text: row[1] == null || row[1] === '' ? '—' : String(row[1]) })
      )
    ));
  }

  function manifestTables(manifest) {
    const tables = manifest && Array.isArray(manifest.tables) ? manifest.tables : [];
    return D.dataTable({
      compact: true,
      columns: [
        { title: 'جدول', render: (row) => h('span', { dir: 'ltr', class: 'small', text: row.name }) },
        { title: 'ردیف', render: (row) => h('span', { text: U.faNum(row.rows) }) },
        { title: 'مهر صحت', render: (row) => h('span', { dir: 'ltr', class: 'mono small muted', text: String(row.checksum || '').slice(0, 16) + '…' }) }
      ],
      rows: tables
    });
  }

  function manifestAssets(manifest) {
    const assets = manifest && Array.isArray(manifest.assets) ? manifest.assets : [];
    if (!assets.length) return h('p', { class: 'small muted', text: 'دارایی باینری جداگانه‌ای ثبت نشده است.' });
    return D.dataTable({
      compact: true,
      columns: [
        { title: 'دارایی', render: (row) => h('span', { dir: 'ltr', class: 'small', text: row.table + '.' + row.column }) },
        { title: 'ردیف', render: (row) => h('span', { text: U.faNum(row.rows) }) },
        { title: 'حجم', render: (row) => h('span', { text: formatBytes(row.bytes) }) }
      ],
      rows: assets
    });
  }

  function exclusionList(manifest) {
    const excluded = manifest && Array.isArray(manifest.excluded) ? manifest.excluded : [];
    if (!excluded.length) return h('p', { class: 'small muted', text: 'موردی مستثنا نشده است.' });
    return h('ul', { class: 'small', style: { margin: '6px 18px 0 0', padding: 0 } },
      excluded.map((item) =>
        h('li', { style: { marginBottom: '6px' } },
          h('strong', { dir: 'ltr', text: item.name }),
          h('span', { text: ' — ' + item.reason })
        )
      )
    );
  }

  // --------------------------------------------------------------- secure UI

  /**
   * One dialog for a sensitive operation: a written reason, the administrator
   * password for a scoped confirmation, then the API call with its token.
   */
  function secureAction(env, options) {
    return new Promise((resolve) => {
      const reason = options.requireReason === false ? null : D.textarea({ rows: 3, placeholder: 'دلیل این عملیات (حداقل ۳ نویسه)' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      const confirm = D.button(options.confirmText || 'تأیید', {
        variant: options.danger ? 'danger' : 'primary',
        onclick: () =>
          env.withBusy(confirm, async () => {
            errorHost.textContent = '';
            const note = reason ? String(reason.value || '').trim() : '';
            if (options.requireReason !== false && note.length < 3) {
              errorHost.appendChild(env.errorBox('دلیل این عملیات را بنویسید (حداقل ۳ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(env.errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            try {
              const grant = await env.client.post('/admin/reauth', { password: password.value, scope: options.scope });
              const headers = { 'x-admin-reauth': grant && grant.token };
              const payload = Object.assign({}, typeof options.body === 'function' ? options.body(note) : options.body || {});
              if (note) payload.reason = note;
              let result;
              if (options.method === 'DELETE') result = await env.client.del(options.path, { headers: headers }, payload);
              else if (options.method === 'PUT') result = await env.client.put(options.path, payload, { headers: headers });
              else result = await env.client.post(options.path, payload, { headers: headers });
              finish(result);
              m.close();
              if (options.successMessage) D.toast(options.successMessage, 'success');
            } catch (error) {
              errorHost.appendChild(env.errorBox((error && error.message) || 'عملیات انجام نشد.'));
            }
          })()
      });
      const m = D.modal({
        title: options.title || 'تأیید عملیات حساس',
        subtitle: options.subtitle || 'این عملیات در گزارش حسابرسی ثبت می‌شود.',
        onClose: () => finish(null),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        options.message ? h('div', { class: 'notice notice-warn' }, h('span', { text: options.message })) : null,
        options.details || null,
        reason ? D.field('دلیل (الزامی)', reason) : null,
        D.field('گذرواژهٔ فعلی مدیر کل', D.passwordToggle(password)),
        errorHost
      ]);
    });
  }

  // -------------------------------------------------------------------- page

  async function render(body, options) {
    const env = S.normalizeEnv(options);
    const state = env.state || {};
    if (state.adminBackupTimer) {
      clearInterval(state.adminBackupTimer);
      state.adminBackupTimer = null;
    }

    let overview = null;
    let list = null;
    let jobs = [];
    let statusFilter = '';

    const summaryHost = h('div');
    const activeHost = h('div');
    const historyHost = h('div');
    const jobsHost = h('div');
    const settingsHost = h('div');
    const errorHost = h('div');

    const createButton = D.button('ایجاد پشتیبان کامل', { icon: 'shield', onclick: () => create() });
    const head = env.pageHead(
      'پشتیبان‌گیری و بازیابی',
      'نقطه‌های بازیابی رمزنگاری‌شده، بررسی یکپارچگی و بازیابی کنترل‌شدهٔ دادهٔ سامانه.',
      [createButton]
    );

    const filter = D.select(
      [{ value: '', label: 'همهٔ وضعیت‌ها' }].concat(Object.keys(STATUS).map((key) => ({ value: key, label: STATUS[key].label }))),
      statusFilter
    );
    filter.addEventListener('change', () => {
      statusFilter = filter.value;
      void load(false);
    });

    function listPath() {
      return '/admin/backups' + S.buildQuery({ status: statusFilter, page: 1, pageSize: 20 });
    }

    function stopPolling() {
      if (state.adminBackupTimer) clearInterval(state.adminBackupTimer);
      state.adminBackupTimer = null;
    }

    function startPolling() {
      stopPolling();
      state.adminBackupTimer = setInterval(async () => {
        try {
          const fresh = await env.client.get('/admin/backups/overview');
          overview = fresh;
          drawSummary();
          drawActive();
          if (!fresh.active && !fresh.activeRestore) {
            stopPolling();
            await load(false);
            return;
          }
          const [page, restores] = await Promise.all([
            env.client.get(listPath()),
            env.client.get('/admin/backups/restores?limit=10')
          ]);
          list = page;
          jobs = restores.items || [];
          drawHistory();
          drawJobs();
        } catch (error) {
          stopPolling();
        }
      }, 2000);
      // Node's timer keeps a test process alive; a browser timer has no unref.
      if (state.adminBackupTimer && typeof state.adminBackupTimer.unref === 'function') state.adminBackupTimer.unref();
    }

    async function load(drawSettings) {
      errorHost.textContent = '';
      try {
        const [fresh, page, restores] = await Promise.all([
          env.client.get('/admin/backups/overview'),
          env.client.get(listPath()),
          env.client.get('/admin/backups/restores?limit=10')
        ]);
        overview = fresh;
        list = page;
        jobs = restores.items || [];
        drawSummary();
        drawActive();
        drawHistory();
        drawJobs();
        if (drawSettings) drawSettingsForm();
        if (overview.active || overview.activeRestore) startPolling();
      } catch (error) {
        errorHost.textContent = '';
        errorHost.appendChild(env.errorBox((error && error.message) || 'بارگذاری مرکز پشتیبان‌گیری ممکن نشد.'));
      }
    }

    async function create() {
      D.setBusy(createButton, true);
      try {
        await env.client.post('/admin/backups', {});
        D.toast('درخواست پشتیبان‌گیری ثبت شد. پیشرفت به‌صورت زنده نمایش داده می‌شود.', 'success');
        await load(false);
        startPolling();
      } catch (error) {
        S.fail(error);
      } finally {
        D.setBusy(createButton, false);
      }
    }

    function drawSummary() {
      summaryHost.textContent = '';
      const latest = overview && overview.latest;
      const counts = (overview && overview.counts) || {};
      const settings = (overview && overview.settings) || {};
      const cards = [
        D.statCard(
          'آخرین نقطهٔ بازیابی معتبر',
          latest ? U.formatDateTime(latest.createdAt) : 'ندارد',
          latest ? formatBytes(latest.sizeBytes) + ' · نسخهٔ ' + String(latest.appVersion || '—') : 'هنوز پشتیبان تأییدشده‌ای ساخته نشده است.',
          'shield',
          latest ? 'green' : 'amber'
        ),
        D.statCard('پشتیبان‌های تأییدشده', U.faNum(counts.verified || 0), 'از ' + U.faNum(counts.total || 0) + ' پشتیبان', 'check', counts.verified ? 'green' : 'amber'),
        D.statCard('حجم ذخیره‌سازی', formatBytes(overview ? overview.storageBytes : 0), 'فایل‌های رمزنگاری‌شده', 'chart', null),
        D.statCard(
          'زمان‌بندی خودکار',
          settings.scheduleEnabled ? 'فعال' : 'غیرفعال',
          settings.scheduleEnabled
            ? 'هر ' + U.faNum(settings.scheduleIntervalHours) + ' ساعت' + (overview.nextScheduledAt ? ' · بعدی: ' + U.formatDateTime(overview.nextScheduledAt) : '')
            : 'فقط پشتیبان دستی',
          'clock',
          settings.scheduleEnabled ? 'green' : 'gray'
        )
      ];
      summaryHost.appendChild(h('div', { class: 'stat-grid' }, cards));

      if (overview && overview.keyConfigured === false) {
        summaryHost.appendChild(
          h('div', { class: 'notice notice-error', role: 'alert' },
            h('span', { text: 'کلید رمزنگاری پشتیبان روی سرور تنظیم نشده است؛ تا تنظیم BACKUP_ENCRYPTION_KEY هیچ پشتیبانی ساخته یا بررسی نمی‌شود.' })
          )
        );
      } else if (overview) {
        summaryHost.appendChild(
          h('div', { class: 'small muted', style: { margin: '10px 2px 0' } },
            h('span', { text: 'رمزنگاری: AES-256-GCM · شناسهٔ کلید: ' }),
            h('span', { dir: 'ltr', class: 'mono', text: overview.keyId || '—' }),
            h('span', { text: ' · محیط: ' + (overview.environment || '—') + ' · شِمای ' + U.faNum(overview.schemaVersion || 0) })
          )
        );
      }
    }

    function drawActive() {
      activeHost.textContent = '';
      if (!overview) return;
      const active = overview.active;
      const restore = overview.activeRestore;
      if (!active && !restore) return;
      const card = h('div', { class: 'card' });
      if (active) {
        const meta = statusMeta(active.status);
        card.appendChild(
          h('div', { class: 'card-head' },
            h('div', null,
              h('h3', { text: 'پشتیبان‌گیری در جریان' }),
              h('span', { class: 'small muted', text: 'شناسه: ' }),
              h('span', { class: 'small mono', dir: 'ltr', text: active.id })
            ),
            D.badge(meta.label, meta.tone)
          )
        );
        card.appendChild(h('div', { style: { padding: '0 16px 16px' } }, progressBar(active.progress, stageLabel(active.stage))));
      }
      if (restore) {
        const meta = restoreStatusMeta(restore.status);
        card.appendChild(
          h('div', { class: 'card-head' },
            h('div', null,
              h('h3', { text: 'بازیابی در جریان' }),
              h('span', { class: 'small muted', text: 'نسخهٔ ایمنی: ' }),
              h('span', { class: 'small mono', dir: 'ltr', text: restore.safetyBackupId || 'در حال تهیه' })
            ),
            D.badge(meta.label, meta.tone)
          )
        );
        card.appendChild(h('div', { style: { padding: '0 16px 16px' } }, progressBar(restore.progress, stageLabel(restore.stage))));
      }
      activeHost.appendChild(card);
    }

    function actions(record) {
      const buttons = [];
      buttons.push(D.button('جزئیات', { variant: 'ghost', small: true, onclick: () => openDetails(record) }));
      if (record.status === 'completed' || record.status === 'corrupted') {
        buttons.push(D.button('بررسی صحت', { variant: 'ghost', small: true, icon: 'refresh', onclick: () => verify(record) }));
      }
      if (record.status === 'completed' && record.verified) {
        buttons.push(D.button('دریافت', { variant: 'secondary', small: true, icon: 'download', onclick: () => download(record) }));
      }
      if (['queued', 'running', 'verifying'].indexOf(record.status) < 0) {
        // The server's preflight is the authority on compatibility: an archive
        // that is corrupted or unverified can still open the dialog, which then
        // lists the blockers and keeps the confirm button disabled.
        buttons.push(D.button('بازیابی', { variant: 'primary', small: true, icon: 'clock', onclick: () => openRestore(record) }));
        buttons.push(D.button('حذف', { variant: 'danger', small: true, onclick: () => remove(record) }));
      }
      return h('div', { class: 'inline', style: { gap: '4px', flexWrap: 'wrap' } }, buttons);
    }

    function drawHistory() {
      historyHost.textContent = '';
      const card = h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تاریخچهٔ پشتیبان‌ها' }),
          h('div', { class: 'inline' }, filter, D.badge(U.faNum((list && list.total) || 0) + ' مورد', 'violet'))
        )
      );
      if (!list || !list.items || !list.items.length) {
        card.appendChild(D.emptyState('پشتیبانی با این فیلتر پیدا نشد.', 'برای شروع، «ایجاد پشتیبان کامل» را بزنید.'));
      } else {
        card.appendChild(
          D.dataTable({
            columns: [
              {
                title: 'ایجاد',
                render: (row) =>
                  h('div', null,
                    h('span', { class: 'row-title', text: U.formatDateTime(row.createdAt) }),
                    h('span', { class: 'sub', text: KIND[row.kind] || row.kind })
                  )
              },
              {
                title: 'وضعیت',
                render: (row) => {
                  const meta = statusMeta(row.status);
                  return h('div', null, D.badge(meta.label, meta.tone),
                    row.status === 'running' || row.status === 'verifying'
                      ? h('span', { class: 'sub', text: stageLabel(row.stage) + ' · ' + percent(row.progress) })
                      : h('span', { class: 'sub', text: TRIGGER[row.trigger] || row.trigger })
                  );
                }
              },
              { title: 'حجم', render: (row) => h('span', { text: formatBytes(row.sizeBytes) }) },
              {
                title: 'نسخه',
                render: (row) =>
                  h('div', null,
                    h('span', { class: 'small', text: 'برنامه ' + (row.appVersion || '—') }),
                    h('span', { class: 'sub', text: 'شِما ' + U.faNum(row.schemaVersion || 0) })
                  )
              },
              {
                title: 'یکپارچگی',
                render: (row) =>
                  h('div', null,
                    D.badge(row.verified ? 'تأییدشده' : row.status === 'corrupted' ? 'آسیب‌دیده' : 'تأییدنشده', row.verified ? 'green' : 'gray'),
                    h('span', { class: 'sub', text: row.error ? row.error.message : row.verifiedAt ? U.formatDateTime(row.verifiedAt) : '—' })
                  )
              },
              { title: 'عملیات', render: (row) => actions(row) }
            ],
            rows: list.items
          })
        );
      }
      historyHost.appendChild(card);
    }

    function drawJobs() {
      jobsHost.textContent = '';
      if (!jobs.length) return;
      jobsHost.appendChild(
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'عملیات بازیابی اخیر' }), D.badge(U.faNum(jobs.length) + ' مورد', 'violet')),
          D.dataTable({
            columns: [
              { title: 'زمان', render: (row) => h('span', { class: 'small', text: U.formatDateTime(row.createdAt) }) },
              {
                title: 'وضعیت',
                render: (row) => {
                  const meta = restoreStatusMeta(row.status);
                  return h('div', null, D.badge(meta.label, meta.tone), h('span', { class: 'sub', text: stageLabel(row.stage) + ' · ' + percent(row.progress) }));
                }
              },
              {
                title: 'نسخهٔ ایمنی',
                render: (row) => h('span', { dir: 'ltr', class: 'small mono', text: row.safetyBackupId || '—' })
              },
              {
                title: 'اعتبارسنجی',
                render: (row) =>
                  row.validation && row.validation.tables
                    ? h('span', { class: 'small', text: U.faNum(row.validation.tables) + ' جدول · ' + U.faNum(row.validation.rows) + ' ردیف' })
                    : h('span', { class: 'small muted', text: '—' })
              },
              {
                title: 'خطا',
                render: (row) => (row.error ? h('span', { class: 'small', style: { color: 'var(--red)' }, text: row.error.message }) : h('span', { class: 'small muted', text: '—' }))
              }
            ],
            rows: jobs
          })
        )
      );
    }

    // ------------------------------------------------------------- settings

    function drawSettingsForm() {
      settingsHost.textContent = '';
      const settings = (overview && overview.settings) || {};
      const retention = D.input({ type: 'number', min: '1', max: '3650', value: String(settings.retentionDays || 14) });
      const keep = D.input({ type: 'number', min: '1', max: '100', value: String(settings.keepMinimum || 3) });
      const interval = D.input({ type: 'number', min: '1', max: '8760', value: String(settings.scheduleIntervalHours || 24) });
      const enabled = h('input', { type: 'checkbox', checked: settings.scheduleEnabled === true });
      const save = D.button('ذخیرهٔ تنظیمات', {
        icon: 'check',
        onclick: () =>
          secureAction(env, {
            title: 'ذخیرهٔ سیاست نگهداری و زمان‌بندی',
            message: 'این تنظیمات تعیین می‌کند چند نسخه نگه داشته شود و پشتیبان خودکار هر چند ساعت ساخته شود. حذف خودکار هرگز آخرین نسخهٔ معتبر را حذف نمی‌کند.',
            scope: 'backup.settings',
            method: 'PUT',
            path: '/admin/backups/settings',
            body: () => ({
              retentionDays: Number(retention.value) || 14,
              keepMinimum: Number(keep.value) || 3,
              scheduleEnabled: enabled.checked === true,
              scheduleIntervalHours: Number(interval.value) || 24
            }),
            successMessage: 'تنظیمات پشتیبان‌گیری ذخیره شد.'
          })
      });

      settingsHost.appendChild(
        h('div', { class: 'card' },
          h('div', { class: 'card-head' },
            h('h3', { text: 'نگهداری و زمان‌بندی' }),
            D.badge(settings.scheduleEnabled ? 'زمان‌بندی فعال' : 'زمان‌بندی غیرفعال', settings.scheduleEnabled ? 'green' : 'gray')
          ),
          h('div', { class: 'form-grid', style: { padding: '0 16px 16px' } },
            h('div', { class: 'field-row' },
              D.field('مدت نگهداری (روز)', retention, 'پشتیبان‌های قدیمی‌تر از این مدت، در صورت داشتن نسخهٔ جانشین، حذف می‌شوند.'),
              D.field('حداقل نسخهٔ معتبر', keep, 'این تعداد از جدیدترین نسخه‌های معتبر هرگز حذف نمی‌شود.')
            ),
            h('div', { class: 'field-row' },
              D.field('فاصلهٔ پشتیبان خودکار (ساعت)', interval, 'فقط وقتی زمان‌بندی فعال است اجرا می‌شود.'),
              h('label', { class: 'check' }, enabled, h('span', { text: 'ساخت خودکار پشتیبان در فاصلهٔ تعیین‌شده' }))
            ),
            h('div', { class: 'small muted' },
              h('span', { text: 'آخرین اجرای زمان‌بندی: ' + (settings.lastScheduledAt ? U.formatDateTime(settings.lastScheduledAt) : 'ثبت نشده') }),
              h('span', { text: ' · نسخه‌های ایمنی پیش از بازیابی هرگز به‌صورت خودکار حذف نمی‌شوند.' })
            ),
            h('div', { class: 'btn-row' }, save)
          )
        )
      );
    }

    // --------------------------------------------------------------- details

    function openDetails(record) {
      const manifest = record.manifest || {};
      const m = D.modal({
        wide: true,
        title: 'جزئیات پشتیبان',
        subtitle: KIND[record.kind] || record.kind,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
      });
      D.append(m.body, [
        record.error
          ? h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: record.error.message + ' (' + record.error.code + ')' }))
          : null,
        keyValue([
          ['شناسه', record.id, 'ltr'],
          ['وضعیت', statusMeta(record.status).label],
          ['نوع و محرک', (KIND[record.kind] || record.kind) + ' · ' + (TRIGGER[record.trigger] || record.trigger)],
          ['ایجاد', U.formatDateTime(record.createdAt)],
          ['پایان', record.completedAt ? U.formatDateTime(record.completedAt) : '—'],
          ['آخرین بررسی', record.verifiedAt ? U.formatDateTime(record.verifiedAt) : '—'],
          ['حجم فایل', formatBytes(record.sizeBytes)],
          ['نسخهٔ برنامه', record.appVersion],
          ['نسخهٔ شِما', U.faNum(record.schemaVersion || 0)],
          ['موتور', record.engine + ' ' + (record.engineVersion || '')],
          ['قالب', record.format + ' v' + U.faNum(record.formatVersion || 0)],
          ['رمزنگاری', record.encryption.algorithm + ' · کلید ' + record.encryption.keyId, 'ltr'],
          ['مهر فایل', record.fileChecksum || '—', 'ltr'],
          ['مهر متن اصلی', record.plaintextChecksum || '—', 'ltr'],
          ['تعداد دریافت', U.faNum(record.downloadCount || 0)]
        ]),
        h('h4', { text: 'جدول‌های موجود در پشتیبان' }),
        manifestTables(manifest),
        h('h4', { text: 'دارایی‌های باینری' }),
        manifestAssets(manifest),
        h('h4', { text: 'اطلاعات مستثنا‌شده' }),
        exclusionList(manifest),
        h('p', { class: 'small muted', text: 'فایل رمزنگاری‌شده فقط با کلید BACKUP_ENCRYPTION_KEY قابل بازگشایی است؛ کلید هرگز داخل پشتیبان ذخیره نمی‌شود.' })
      ]);
    }

    // ---------------------------------------------------------------- actions

    async function verify(record) {
      try {
        await env.client.post('/admin/backups/' + encodeURIComponent(record.id) + '/verify', {});
        D.toast('درخواست بررسی صحت ثبت شد.', 'success');
        await load(false);
        startPolling();
      } catch (error) {
        S.fail(error);
      }
    }

    async function download(record) {
      try {
        const link = await env.client.post('/admin/backups/' + encodeURIComponent(record.id) + '/download-link', {});
        const result = await env.client.download('/admin/backups/download/' + encodeURIComponent(link.token));
        const url = root.URL.createObjectURL(result.blob);
        const anchor = h('a', { href: url, download: link.filename || 'backup.xdars.enc', style: { display: 'none' } });
        root.document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => root.URL.revokeObjectURL(url), 1500);
        D.toast('فایل رمزنگاری‌شده دریافت شد. کلید رمزنگاری جداگانه نگهداری می‌شود.', 'success');
        await load(false);
      } catch (error) {
        S.fail(error);
      }
    }

    function remove(record) {
      return secureAction(env, {
        title: 'حذف پشتیبان',
        message: 'فایل رمزنگاری‌شده و رکورد آن حذف می‌شود. اگر این تنها نسخهٔ معتبر باشد، سرور حذف را رد می‌کند.',
        scope: 'backup.delete',
        method: 'DELETE',
        path: '/admin/backups/' + encodeURIComponent(record.id),
        confirmText: 'حذف کن',
        danger: true,
        successMessage: 'پشتیبان حذف شد.'
      }).then(async (result) => {
        if (result) await load(false);
      });
    }

    // ---------------------------------------------------------------- restore

    async function openRestore(record) {
      let preflight;
      try {
        preflight = await env.client.get('/admin/backups/' + encodeURIComponent(record.id) + '/restore-preflight');
      } catch (error) {
        S.fail(error);
        return;
      }

      const reason = D.textarea({ rows: 3, placeholder: 'دلیل بازیابی و تأیید اینکه این محیط هدف درست است' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const target = D.input({ placeholder: 'نام محیط را دقیقاً بنویسید', dir: 'ltr' });
      const productionConfirm = h('input', { type: 'checkbox' });
      const productionText = D.input({ placeholder: 'RESTORE', dir: 'ltr' });
      const errorHost = h('div');

      const steps = h('ol', { class: 'backup-steps' },
        h('li', { class: 'done' }, h('strong', { text: 'بررسی یکپارچگی و سازگاری' }), h('span', { text: 'پشتیبان باید تأییدشده باشد و شِمای آن با این نسخه سازگار باشد؛ نسخهٔ قدیمی‌تر پیش از تعویض به‌صورت خودکار با مهاجرت‌ها به‌روز می‌شود.' })),
        h('li', null, h('strong', { text: 'تهیهٔ نسخهٔ ایمنی' }), h('span', { text: 'پیش از هر تغییر، از وضعیت فعلی یک پشتیبان تأییدشده ساخته می‌شود.' })),
        h('li', null, h('strong', { text: 'بازنویسی در محیط موقت' }), h('span', { text: 'داده در یک تراکنش نوشته می‌شود و تا پایان اعتبارسنجی برای کاربران دیده نمی‌شود.' })),
        h('li', null, h('strong', { text: 'اعتبارسنجی' }), h('span', { text: 'تعداد ردیف‌ها، ارجاع فایل‌ها و محدودیت‌های پایگاه داده بررسی می‌شوند.' })),
        h('li', null, h('strong', { text: 'تعویض اتمی' }), h('span', { text: 'تنها پس از موفقیت اعتبارسنجی، تعویض نهایی و برگشت‌ناپذیر می‌شود؛ در غیر این صورت خودکار بازگردانی می‌شود.' }))
      );

      const confirm = D.button('آغاز بازیابی', {
        variant: 'danger',
        disabled: !preflight.compatible,
        onclick: () =>
          env.withBusy(confirm, async () => {
            errorHost.textContent = '';
            const note = String(reason.value || '').trim();
            if (note.length < 10) {
              errorHost.appendChild(env.errorBox('دلیل بازیابی را بنویسید (حداقل ۱۰ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(env.errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            if (String(target.value || '').trim() !== preflight.environment) {
              errorHost.appendChild(env.errorBox('نام محیط هدف را دقیقاً همان‌طور که نمایش داده شد بنویسید.'));
              return;
            }
            if (preflight.requiresProductionConfirmation) {
              if (productionConfirm.checked !== true || String(productionText.value || '').trim() !== 'RESTORE') {
                errorHost.appendChild(env.errorBox('برای محیط تولید، تأیید جداگانه و عبارت RESTORE الزامی است.'));
                return;
              }
            }
            try {
              const grant = await env.client.post('/admin/reauth', { password: password.value, scope: 'backup.restore' });
              await env.client.post(
                '/admin/backups/' + encodeURIComponent(record.id) + '/restore',
                {
                  reason: note,
                  target: preflight.environment,
                  confirmProduction: productionConfirm.checked === true,
                  confirmationText: String(productionText.value || '').trim()
                },
                { headers: { 'x-admin-reauth': grant && grant.token } }
              );
              m.close();
              D.toast('بازیابی آغاز شد. پیشرفت و نتیجه در همین صفحه نمایش داده می‌شود.', 'success');
              await load(false);
              startPolling();
            } catch (error) {
              errorHost.appendChild(env.errorBox((error && error.message) || 'شروع بازیابی ممکن نشد.'));
            }
          })()
      });

      const m = D.modal({
        wide: true,
        title: 'بازیابی از پشتیبان',
        subtitle: 'این عملیات دادهٔ فعلی را با محتوای پشتیبان جایگزین می‌کند.',
        onClose: () => undefined,
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });

      D.append(m.body, [
        h('div', { class: 'notice notice-warn' },
          h('span', { text: 'هشدار: بازیابی، دادهٔ فعلی را جایگزین می‌کند. همهٔ نشست‌های کاربران بسته می‌شود و پشتیبان‌های گرفته‌شده پس از این نسخه در تاریخچه باقی می‌مانند اما دادهٔ آن‌ها بازنویسی می‌شود.' })
        ),
        preflight.compatible
          ? h('div', { class: 'notice notice-info' }, h('span', { text: 'پشتیبان با نسخهٔ فعلی سازگار است و می‌تواند بازیابی شود.' }))
          : h('div', { class: 'notice notice-error', role: 'alert' },
              h('span', { text: 'این پشتیبان قابل بازیابی نیست: ' + (preflight.blockers || []).join(' ') })
            ),
        steps,
        keyValue([
          ['پشتیبان', preflight.backup.id, 'ltr'],
          ['ایجاد', U.formatDateTime(preflight.backup.createdAt)],
          ['حجم', formatBytes(preflight.backup.sizeBytes)],
          ['نسخهٔ برنامه', preflight.backup.appVersion + ' → ' + preflight.appVersion],
          ['شِمای پشتیبان', U.faNum(preflight.backup.schemaVersion || 0) + ' → ' + U.faNum(preflight.schemaVersion || 0)],
          [
            'حالت بازیابی',
            preflight.restoreMode === 'forward'
              ? 'مهاجرت رو به جلو در نسخهٔ موقت (' + U.faNum((preflight.forwardMigrations || []).length) + ' مهاجرت)'
              : 'هم‌نسخه، بدون مهاجرت'
          ],
          ['محیط هدف', preflight.environment],
          ['تعویض', 'تراکنشی (اتمیک) با نسخهٔ ایمنی اجباری']
        ]),
        h('h4', { text: 'هشدارها' }),
        h('ul', { class: 'small', style: { margin: '6px 18px 0 0', padding: 0 } },
          (preflight.warnings || []).map((warning) => h('li', { style: { marginBottom: '6px' }, text: warning }))
        ),
        h('h4', { text: 'اطلاعات مستثنا‌شده' }),
        exclusionList(preflight.backup.manifest || {}),
        D.field('دلیل بازیابی (الزامی)', reason),
        D.field('گذرواژهٔ فعلی مدیر کل', D.passwordToggle(password)),
        D.field('تأیید محیط هدف', target, 'برای جلوگیری از بازیابی در محیط نادرست، نام محیط را دقیقاً بنویسید: ' + preflight.environment),
        preflight.requiresProductionConfirmation
          ? h('div', { class: 'notice notice-error' },
              h('label', { class: 'check' }, productionConfirm, h('span', { text: 'تأیید می‌کنم این بازیابی روی محیط تولید انجام می‌شود.' })),
              D.field('عبارت تأیید تولید', productionText, 'عبارت RESTORE را بنویسید.')
            )
          : null,
        errorHost
      ]);
    }

    env.setView(body, [head, errorHost, summaryHost, activeHost, jobsHost, historyHost, settingsHost]);
    await load(true);
  }

  CM.superAdminBackup = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
