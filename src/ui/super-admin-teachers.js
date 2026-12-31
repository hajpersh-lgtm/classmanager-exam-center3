/*
 * Server mode — super admin teacher directory.
 *
 * One module owns the whole teacher-management surface:
 *
 *  - the directory: server-side search, status filter, sorting and pagination,
 *    with real status counts from the API;
 *  - the profile: real content counts, school and teaching information, a
 *    security summary and the account's administrative history;
 *  - the restricted profile edit and the lifecycle actions (approve, reject,
 *    suspend, reactivate, safe delete, password recovery).
 *
 * Every operation calls a real endpoint. This module only decides what the
 * interface shows and when to ask for the scoped re-authentication the API
 * requires; the server re-checks the role, the permission and the confirmation.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const STATUS = {
    pending: { label: 'در انتظار تأیید', tone: 'orange' },
    active: { label: 'فعال', tone: 'green' },
    suspended: { label: 'تعلیق‌شده', tone: 'red' },
    rejected: { label: 'ردشده', tone: 'red' },
    deleted: { label: 'حذف‌شده', tone: 'gray' }
  };

  const SORTS = [
    { value: 'createdAt:desc', label: 'تازه‌ترین ثبت‌نام' },
    { value: 'createdAt:asc', label: 'قدیمی‌ترین ثبت‌نام' },
    { value: 'name:asc', label: 'نام (الفبا)' },
    { value: 'status:asc', label: 'وضعیت' },
    { value: 'lastLoginAt:desc', label: 'آخرین ورود' }
  ];

  const HISTORY_CATEGORIES = [
    { value: 'all', label: 'همه رویدادها' },
    { value: 'lifecycle', label: 'چرخهٔ حساب' },
    { value: 'profile', label: 'تغییرات پروفایل' },
    { value: 'security', label: 'امنیت و گذرواژه' }
  ];

  /** The fields a super admin may edit. Mirrors the server allowlist. */
  const EDITABLE_FIELDS = ['name', 'email', 'displayName', 'schoolName', 'province', 'city', 'jobTitle'];

  const HISTORY_TONES = {
    'admin.teacher.approved': 'green',
    'admin.teacher.reactivated': 'green',
    'admin.teacher.rejected': 'red',
    'admin.teacher.suspended': 'red',
    'admin.teacher.deleted': 'red',
    'admin.teacher.recovery.failed': 'red',
    'auth.teacher.registered': 'gray',
    'admin.teacher.profile_updated': 'orange',
    'admin.teacher.class_allowance': 'orange'
  };

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function historyTone(row) {
    return HISTORY_TONES[row.action] || (row.category === 'security' ? 'orange' : 'gray');
  }

  /** Normalises the environment so the module can also run under a test shim. */
  function normalize(options) {
    const opts = options || {};
    return {
      client: opts.client,
      state: opts.state || {},
      setView: opts.setView || function (host, children) {
        host.textContent = '';
        (Array.isArray(children) ? children : [children]).forEach((child) => child && host.appendChild(child));
      },
      pageHead: opts.pageHead || D.pageHead,
      errorBox: opts.errorBox || function (message) {
        return h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: message }));
      },
      infoBox: opts.infoBox || function (message) {
        return h('div', { class: 'notice notice-info' }, h('span', { text: message }));
      },
      withBusy: opts.withBusy || function (button, fn) {
        return async (event) => {
          if (event && event.preventDefault) event.preventDefault();
          return fn();
        };
      }
    };
  }

  function fail(error) {
    const message = (error && error.message) || 'عملیات انجام نشد.';
    if (D.toast) D.toast(message, 'error');
  }

  function act(env, button, fn) {
    return env.withBusy(button, async () => {
      try {
        await fn();
      } catch (error) {
        fail(error);
      }
    });
  }

  function loading(text) {
    return h('div', { class: 'loading', text: text });
  }

  function errorState(env, error, retry) {
    return h('div', null,
      env.errorBox((error && error.message) || 'دریافت اطلاعات ممکن نشد.'),
      h('div', { class: 'btn-row' }, D.button('تلاش دوباره', { variant: 'secondary', icon: 'refresh', onclick: retry }))
    );
  }

  // ------------------------------------------------------------------ reauth

  /**
   * Asks for the current super-admin password and exchanges it for a
   * short-lived, operation-scoped confirmation token.
   */
  function askReauth(env, scope, title) {
    return new Promise((resolve) => {
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(token) {
        if (settled) return;
        settled = true;
        resolve(token || null);
      }
      const m = D.modal({
        title: title || 'تأیید هویت مدیر کل',
        subtitle: 'این عملیات حساس است و تأیید دوبارهٔ گذرواژه می‌خواهد.',
        onClose: () => finish(null),
        footer: [
          D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
          D.button('تأیید', {
            onclick: act(env, null, async () => {
              errorHost.textContent = '';
              if (!password.value) {
                errorHost.appendChild(env.errorBox('گذرواژه را وارد کنید.'));
                return;
              }
              try {
                const grant = await env.client.post('/admin/reauth', { password: password.value, scope: scope });
                const token = grant && grant.token;
                // Resolve before closing: close() fires onClose, which would
                // otherwise settle the promise with null and skip the action.
                finish(token);
                m.close();
              } catch (error) {
                errorHost.appendChild(env.errorBox((error && error.message) || 'تأیید هویت انجام نشد.'));
              }
            })
          })
        ]
      });
      D.append(m.body, [
        env.infoBox('تأیید فقط برای همین عملیات و چند دقیقه معتبر است و در گزارش مدیریتی ثبت می‌شود.'),
        D.field('گذرواژه فعلی مدیر کل', password),
        errorHost
      ]);
    });
  }

  async function withReauth(env, scope, title, run) {
    const token = await askReauth(env, scope, title);
    if (!token) return;
    try {
      await run(token);
    } catch (error) {
      if (error && error.code === 'REAUTH_REQUIRED') {
        if (D.toast) D.toast('تأیید هویت منقضی شده است؛ دوباره تلاش کنید.', 'error');
      } else {
        fail(error);
      }
    }
  }

  // ------------------------------------------------------------------- csv

  async function downloadCsv(env, path, filename) {
    const result = await env.client.download(path);
    const url = root.URL.createObjectURL(result.blob);
    const link = h('a', { href: url, download: result.filename || filename || 'export.csv', style: { display: 'none' } });
    root.document.body.appendChild(link);
    link.click();
    root.document.body.removeChild(link);
    setTimeout(() => root.URL.revokeObjectURL(url), 1000);
  }

  // -------------------------------------------------------------- directory

  /**
   * Renders the teacher directory into `host`. Filter, sort and search text are
   * remembered on the shared state so returning from a profile restores them.
   */
  function render(host, options) {
    const env = normalize(options);
    const state = env.state;
    let page = 1;

    const search = D.input({
      placeholder: 'نام، نام کاربری، ایمیل یا مدرسه',
      value: state.adminTeacherSearch || '',
      'aria-label': 'جست‌وجوی معلمان'
    });
    const filter = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(STATUS).map((key) => ({ value: key, label: STATUS[key].label }))),
      state.adminTeacherFilter || ''
    );
    const sort = D.select(SORTS, state.adminTeacherSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row teacher-status-chips' });
    const listHost = h('div');
    const refreshButton = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function setFilter(value) {
      filter.value = value || '';
      page = 1;
      draw().catch(fail);
    }

    function renderChips(counts) {
      chips.textContent = '';
      const entries = [['', 'همه', counts.all]].concat(
        Object.keys(STATUS).map((key) => [key, STATUS[key].label, counts[key] || 0])
      );
      entries.forEach((entry) => {
        const value = entry[0];
        const active = (filter.value || '') === value;
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip-btn' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          onclick: () => setFilter(value)
        }, h('span', { text: entry[1] }), h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })));
      });
    }

    async function draw() {
      state.adminTeacherFilter = filter.value;
      state.adminTeacherSort = sort.value;
      state.adminTeacherSearch = search.value.trim();
      D.setBusy(refreshButton, true);
      listHost.textContent = '';
      listHost.appendChild(loading('در حال بارگذاری معلمان…'));
      const params = new URLSearchParams();
      if (state.adminTeacherFilter) params.set('status', state.adminTeacherFilter);
      if (state.adminTeacherSearch) params.set('q', state.adminTeacherSearch);
      const parts = sort.value.split(':');
      params.set('sort', parts[0]);
      params.set('order', parts[1]);
      params.set('page', String(page));
      params.set('pageSize', '20');
      let result;
      try {
        result = await env.client.get('/admin/teachers?' + params.toString());
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(errorState(env, error, () => draw()));
        return;
      } finally {
        D.setBusy(refreshButton, false);
      }
      const rows = (result && result.items) || [];
      const totalPages = Math.max(1, Number(result && result.totalPages) || 1);
      if (page > totalPages) {
        page = totalPages;
        return draw();
      }
      renderChips((result && result.counts) || {});
      countBadge.textContent = U.faNum(Number(result && result.total) || 0) + ' معلم';
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState(
          'معلمی با این مشخصات پیدا نشد.',
          'جست‌وجو را تغییر دهید یا فیلتر وضعیت را بردارید. درخواست‌های ثبت‌نام جدید در همین فهرست نمایش داده می‌شوند.'
        ));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'معلم',
            render: (row) => h('div', null,
              h('button', {
                type: 'button',
                class: 'link-button row-title',
                onclick: () => openProfile(env, host, row.id)
              }, h('span', { text: row.name })),
              h('span', { class: 'sub', text: row.email }),
              row.username ? h('span', { class: 'sub mono', dir: 'ltr', text: '@' + row.username }) : null)
          },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = statusMeta(row.status);
              return h('div', { class: 'inline' },
                D.badge(meta.label, meta.tone),
                row.status === 'rejected' && row.rejectionReason
                  ? h('span', { class: 'small muted', text: row.rejectionReason })
                  : null
              );
            }
          },
          {
            title: 'مدرسه / فضای کاری',
            render: (row) => row.schoolName || row.workspace
              ? h('div', null,
                  h('span', { text: row.schoolName || (row.workspace ? row.workspace.name : '') }),
                  row.workspace ? h('span', { class: 'sub', text: row.workspace.name }) : null)
              : '—'
          },
          {
            title: 'کلاس / دانش‌آموز',
            render: (row) => row.counts
              ? h('span', { class: 'mono', text: U.faNum(row.counts.classes) + ' / ' + U.faNum(row.counts.students) })
              : '—'
          },
          { title: 'آخرین ورود', render: (row) => (row.lastLoginAt ? U.formatDateTime(row.lastLoginAt) : '—') },
          {
            title: 'عملیات',
            render: (row) => h('div', { class: 'inline' },
              D.button('پروفایل', {
                variant: 'ghost',
                small: true,
                icon: 'eye',
                onclick: () => openProfile(env, host, row.id)
              })
            )
          }
        ],
        rows
      }));
      if (totalPages > 1) {
        listHost.appendChild(D.pager({
          page: Number(result.page) || page,
          totalPages,
          onChange: (next) => {
            page = next;
            draw().catch(fail);
          }
        }));
      }
    }

    search.addEventListener('change', () => {
      page = 1;
      draw().catch(fail);
    });
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      page = 1;
      draw().catch(fail);
    });
    filter.addEventListener('change', () => {
      page = 1;
      draw().catch(fail);
    });
    sort.addEventListener('change', () => {
      page = 1;
      draw().catch(fail);
    });

    const exportButton = D.button('خروجی CSV', {
      variant: 'ghost',
      icon: 'download',
      onclick: act(env, null, async () => {
        const params = new URLSearchParams();
        if (filter.value) params.set('status', filter.value);
        if (search.value.trim()) params.set('q', search.value.trim());
        const suffix = params.toString() ? '?' + params.toString() : '';
        await downloadCsv(env, '/admin/export/teachers.csv' + suffix, 'teachers.csv');
      })
    });

    env.setView(host, [
      env.pageHead('معلمان', 'جست‌وجو، بررسی پرونده، ویرایش اطلاعات و مدیریت وضعیت حساب معلمان.', [exportButton, refreshButton]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست معلمان' }), countBadge, filter, sort),
        h('div', { class: 'toolbar teacher-search-row' },
          search,
          D.button('جست‌وجو', { variant: 'secondary', icon: 'search', onclick: () => { page = 1; draw().catch(fail); } })
        ),
        chips,
        listHost)
    ]);
    return draw();
  }

  // ---------------------------------------------------------------- profile

  /** Loads and draws one teacher profile into the same host as the directory. */
  async function openProfile(env, host, teacherId) {
    env.setView(host, [loading('در حال بارگذاری پروندهٔ معلم…')]);
    let detail;
    try {
      detail = await env.client.get('/admin/teachers/' + encodeURIComponent(teacherId));
    } catch (error) {
      env.setView(host, [
        D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: () => render(host, env) }),
        errorState(env, error, () => openProfile(env, host, teacherId))
      ]);
      return;
    }
    renderProfile(env, host, detail);
  }

  function renderProfile(env, host, detail) {
    const reload = () => openProfile(env, host, detail.id);
    const back = () => render(host, env);
    const meta = statusMeta(detail.status);
    const profile = detail.profile || {};
    const counts = detail.counts || {};
    const security = detail.security || {};

    const historyHost = h('div');
    const category = D.select(HISTORY_CATEGORIES, 'all');
    let historyPage = 1;
    let historyRows = [];

    async function drawHistory() {
      historyHost.textContent = '';
      historyHost.appendChild(loading('در حال بارگذاری تاریخچهٔ مدیریتی…'));
      let result;
      try {
        const params = new URLSearchParams();
        if (category.value && category.value !== 'all') params.set('category', category.value);
        params.set('page', String(historyPage));
        params.set('pageSize', '10');
        result = await env.client.get('/admin/teachers/' + encodeURIComponent(detail.id) + '/history?' + params.toString());
      } catch (error) {
        historyHost.textContent = '';
        historyHost.appendChild(errorState(env, error, () => drawHistory()));
        return;
      }
      const items = (result && result.items) || [];
      const totalPages = Math.max(1, Number(result && result.totalPages) || 1);
      if (historyPage > totalPages) {
        historyPage = totalPages;
        return drawHistory();
      }
      historyRows = items;
      historyHost.textContent = '';
      if (!items.length) {
        historyHost.appendChild(D.emptyState('رویدادی در این دسته ثبت نشده است.', 'با تغییر دسته یا برداشتن فیلتر، رویدادهای دیگر همین حساب را ببینید.'));
        return;
      }
      const list = h('ol', { class: 'admin-history' });
      items.forEach((row) => list.appendChild(historyRow(row)));
      historyHost.appendChild(list);
      if (totalPages > 1) {
        historyHost.appendChild(D.pager({
          page: Number(result.page) || historyPage,
          totalPages,
          onChange: (next) => {
            historyPage = next;
            drawHistory();
          }
        }));
      }
    }

    category.addEventListener('change', () => {
      historyPage = 1;
      drawHistory();
    });

    const actions = D.button('ویرایش اطلاعات', {
      variant: 'secondary',
      icon: 'lock',
      onclick: () => openEdit(env, detail, reload)
    });

    env.setView(host, [
      h('div', { class: 'toolbar' },
        D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: back }),
        D.badge(meta.label, meta.tone)
      ),
      env.pageHead(
        detail.name,
        (detail.username ? '@' + detail.username + ' — ' : '') + detail.email,
        [actions, D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: reload })]
      ),
      detail.rejectionReason
        ? h('div', { class: 'notice notice-warn' }, D.icon('warning', 16), h('span', { text: 'دلیل رد درخواست: ' + detail.rejectionReason }))
        : null,
      detail.status === 'deleted'
        ? h('div', { class: 'notice notice-warn' }, D.icon('warning', 16), h('span', { text: 'این حساب حذف نرم شده است؛ سوابق آموزشی آن حفظ شده و قابل حذف نیست.' }))
        : null,
      h('div', { class: 'stat-grid' },
        D.statCard('کلاس‌ها', U.faNum(counts.classes || 0), '', 'archive', 'violet'),
        D.statCard('دانش‌آموزان', U.faNum(counts.students || 0), 'عضویت فعال', 'shield', 'green'),
        D.statCard('سؤال‌ها', U.faNum(counts.questions || 0), U.faNum(counts.sharedQuestions || 0) + ' اشتراکی', 'chart', 'violet'),
        D.statCard('آزمون‌ها', U.faNum(counts.exams || 0), U.faNum(counts.publishedExams || 0) + ' منتشرشده', 'calendar', 'orange'),
        D.statCard('بازی‌ها', U.faNum(counts.games || 0), U.faNum(counts.publishedGames || 0) + ' منتشرشده', 'star', 'green'),
        D.statCard('بانک آزمون اشتراکی', U.faNum(counts.sharedExams || 0), 'انتشار یافته', 'publish', 'violet')
      ),
      h('div', { class: 'teacher-detail-grid' },
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'اطلاعات حساب' })),
          h('dl', { class: 'kv' },
            kv('نام و نام خانوادگی', [profile.firstName, profile.lastName].filter(Boolean).join(' ') || detail.name),
            kv('نام نمایشی', profile.displayName || '—'),
            kv('نام کاربری', profile.username ? '@' + profile.username : '—', true),
            kv('مدرسه', profile.schoolName || '—'),
            kv('استان / شهر', [profile.province, profile.city].filter(Boolean).join(' / ') || '—'),
            kv('عنوان شغلی', profile.jobTitle || '—'),
            kv('پایهٔ تدریس', profile.grade || '—'),
            kv('پایه‌های تدریس', (profile.teachingGrades || []).join('، ') || '—'),
            kv('درس‌ها', (profile.teachingSubjects || []).join('، ') || '—'),
            kv('کد ملی', profile.nationalCodeMasked || 'ثبت‌نشده', true)
          )
        ),
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'وضعیت و امنیت' })),
          h('dl', { class: 'kv' },
            kv('وضعیت حساب', meta.label),
            kv('تاریخ ثبت‌نام', detail.createdAt ? U.formatDateTime(detail.createdAt) : '—'),
            kv('تاریخ تأیید', detail.approvedAt ? U.formatDateTime(detail.approvedAt) : '—'),
            kv('آخرین ورود', detail.lastLoginAt ? U.formatDateTime(detail.lastLoginAt) : 'هرگز'),
            kv('نشست‌های فعال', U.faNum(security.activeSessions || 0)),
            kv('کد بازیابی معتبر', security.pendingRecovery ? 'بله' : 'خیر'),
            kv('تغییر گذرواژه اجباری', security.mustChangePassword ? 'در انتظار' : 'خیر'),
            kv('فضای کاری', detail.workspace ? detail.workspace.name : '—')
          )
        )
      ),
      classAllowanceCard(env, detail, reload),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تاریخچهٔ مدیریتی' }),
          h('span', { class: 'small muted', text: 'فقط رویدادهای همین حساب؛ بدون اطلاعات حساب‌های دیگر' }),
          category),
        historyHost),
      lifecycleActions(env, detail, reload)
    ]);
    drawHistory();
  }

  /**
   * The class-count permission for one teacher account.
   *
   * The platform's policy is one active class per teacher; this card is the
   * only place it is lifted. The switch reports the server's stored state — the
   * card is redrawn from the API after every change, never from the click — and
   * turning it off leaves every existing class, its students and its exams
   * untouched: only the next class creation is refused.
   */
  function classAllowanceCard(env, detail, reload) {
    const allowance = detail.classAllowance || {};
    const allowed = allowance.allowMultipleClasses === true;
    const activeClasses = Number(allowance.activeClasses) || 0;
    const legacy = allowance.legacyMultiClass === true;
    const errorHost = h('div');
    const box = h('input', {
      type: 'checkbox',
      id: 'class-allowance-' + detail.id,
      checked: allowed,
      'aria-label': 'اجازهٔ داشتن چند کلاس'
    });
    box.addEventListener('change', async () => {
      const next = box.checked === true;
      box.disabled = true;
      errorHost.textContent = '';
      try {
        await env.client.patch('/admin/teachers/' + detail.id + '/class-allowance', { allowMultipleClasses: next });
        if (D.toast) {
          D.toast(next ? 'مجوز چند کلاسه برای این معلم فعال شد.' : 'مجوز چند کلاسه برای این معلم خاموش شد.', 'success');
        }
        await reload();
      } catch (error) {
        // The stored value did not change, so the switch goes back to it.
        box.checked = allowed;
        box.disabled = false;
        errorHost.appendChild(env.errorBox((error && error.message) || 'تغییر مجوز انجام نشد.'));
      }
    });
    return h('div', { class: 'card class-allowance-card' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'مجوز تعداد کلاس' }),
        D.badge(allowed ? 'چند کلاسه' : 'یک کلاس', allowed ? 'violet' : 'gray')
      ),
      h('div', { class: 'class-allowance-body' },
        h('label', { class: 'check class-allowance-switch', for: box.id },
          box,
          h('span', null,
            h('b', { text: 'اجازهٔ داشتن چند کلاس' }),
            h('span', {
              class: 'sub',
              text: allowed
                ? 'این معلم می‌تواند کلاس تازه بسازد.'
                : 'این معلم فقط یک کلاس فعال می‌تواند داشته باشد.'
            })
          )
        ),
        h('dl', { class: 'kv' },
          kv('کلاس‌های فعال', U.faNum(activeClasses)),
          kv('وضعیت فعلی', allowed ? 'مجاز به چند کلاس' : 'محدود به یک کلاس')
        ),
        legacy && !allowed
          ? h('div', { class: 'notice notice-warn' },
              D.icon('warning', 16),
              h('span', { text: 'این حساب از قبل چند کلاس دارد؛ همهٔ کلاس‌ها، دانش‌آموزان و آزمون‌هایش حفظ می‌شوند و فقط ایجاد کلاس تازه محدود است.' })
            )
          : null,
        legacy && allowed
          ? h('p', { class: 'small muted', text: 'حساب قدیمی چندکلاسه است؛ خاموش کردن مجوز هیچ کلاسی را حذف نمی‌کند.' })
          : null,
        errorHost
      )
    );
  }

  /** One `<dt>/<dd>` pair; `.kv` is the grid that lays the pairs out. */
  function kv(label, value, ltr) {
    return [
      h('dt', { text: label }),
      h('dd', ltr ? { dir: 'ltr', text: value } : { text: value })
    ];
  }

  function historyRow(row) {
    const tone = historyTone(row);
    return h('li', { class: 'admin-history-row' },
      h('span', { class: 'security-dot tone-' + tone }, D.icon('clock', 16)),
      h('span', { class: 'admin-history-body' },
        h('span', { class: 'security-title' },
          h('b', { text: row.label || row.action }),
          D.badge(categoryLabel(row.category), tone === 'gray' ? 'gray' : tone)
        ),
        h('span', { class: 'admin-history-meta' },
          h('span', { text: row.createdAt ? U.formatDateTime(row.createdAt) : '—' }),
          row.actor && row.actor.name ? h('span', { text: 'توسط ' + row.actor.name }) : null
        ),
        row.metadata && row.metadata.reason
          ? h('span', { class: 'admin-history-reason', text: 'دلیل: ' + row.metadata.reason })
          : null,
        row.metadata && row.metadata.fields && row.metadata.fields.length
          ? h('span', { class: 'admin-history-reason', text: 'فیلدهای تغییر‌یافته: ' + row.metadata.fields.join('، ') })
          : null
      )
    );
  }

  function categoryLabel(category) {
    if (category === 'profile') return 'پروفایل';
    if (category === 'security') return 'امنیت';
    return 'چرخهٔ حساب';
  }

  // --------------------------------------------------------------- actions

  function lifecycleActions(env, detail, reload) {
    const row = detail;
    const wrap = h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'عملیات حساب' })),
      h('div', { class: 'btn-row' }, actionButtons(env, row, reload))
    );
    return wrap;
  }

  function actionButtons(env, row, reload) {
    const out = [];
    if (row.status === 'pending') {
      out.push(D.button('تأیید حساب', {
        variant: 'secondary',
        icon: 'check',
        onclick: act(env, null, async () => {
          await env.client.post('/admin/teachers/' + row.id + '/approve');
          if (D.toast) D.toast('حساب معلم تأیید شد.', 'success');
          await reload();
        })
      }));
      out.push(D.button('رد درخواست', { variant: 'ghost', icon: 'x', onclick: () => openReasonAction(env, row, reload, 'reject') }));
    }
    if (row.status === 'active') {
      out.push(D.button('تعلیق حساب', { variant: 'ghost', icon: 'lock', onclick: () => openReasonAction(env, row, reload, 'suspend') }));
    }
    if (row.status === 'active' || row.status === 'suspended') {
      out.push(D.button('کد بازیابی گذرواژه', { variant: 'ghost', icon: 'shield', onclick: () => recoverTeacher(env, row, reload) }));
    }
    if (row.status === 'suspended' || row.status === 'rejected') {
      out.push(D.button('فعال‌سازی مجدد', {
        variant: 'secondary',
        icon: 'check',
        onclick: act(env, null, async () => {
          await env.client.post('/admin/teachers/' + row.id + '/reactivate', {});
          if (D.toast) D.toast('حساب معلم فعال شد.', 'success');
          await reload();
        })
      }));
    }
    if (row.status !== 'deleted') {
      out.push(D.button('حذف نرم', { variant: 'ghost', icon: 'x', onclick: () => removeTeacher(env, row, reload) }));
    }
    return out;
  }

  /** A reason is mandatory for reject, suspend and delete. */
  function openReasonAction(env, row, reload, kind) {
    const config = {
      reject: {
        title: 'رد درخواست معلم',
        label: 'دلیل رد (برای معلم نمایش داده می‌شود)',
        hint: 'رد درخواست دسترسی معلم را می‌بندد و نشست‌های بازش را باطل می‌کند. سوابق آموزشی پاک نمی‌شوند.',
        confirm: 'رد درخواست'
      },
      suspend: {
        title: 'تعلیق حساب معلم',
        label: 'دلیل تعلیق (در گزارش مدیریتی ثبت می‌شود)',
        hint: 'تعلیق، دسترسی معلم را فوراً قطع و همهٔ نشست‌های فعالش را باطل می‌کند.',
        confirm: 'تعلیق حساب'
      }
    }[kind];
    const reason = D.textarea({ rows: 3, placeholder: 'دلیل این تصمیم را بنویسید (حداقل ۳ نویسه)' });
    const errorHost = h('div');
    const m = D.modal({
      title: config.title,
      subtitle: row.name + ' — ' + row.email,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(config.confirm, {
          onclick: async () => {
            errorHost.textContent = '';
            const value = reason.value.trim();
            if (value.length < 3) {
              errorHost.appendChild(env.errorBox('ثبت دلیل این عملیات الزامی است.'));
              return;
            }
            if (kind === 'reject') {
              try {
                await env.client.post('/admin/teachers/' + row.id + '/reject', { reason: value });
                m.close();
                if (D.toast) D.toast('درخواست معلم رد شد.', 'success');
                await reload();
              } catch (error) {
                errorHost.appendChild(env.errorBox((error && error.message) || 'رد درخواست انجام نشد.'));
              }
              return;
            }
            m.close();
            await withReauth(env, 'teacher.suspend', 'تأیید تعلیق معلم', async (token) => {
              await env.client.post('/admin/teachers/' + row.id + '/suspend', { reason: value }, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('حساب معلم تعلیق شد و نشست‌هایش بسته شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [env.infoBox(config.hint), D.field(config.label, reason), errorHost]);
  }

  async function removeTeacher(env, row, reload) {
    const reason = D.textarea({ rows: 3, placeholder: 'دلیل حذف نرم حساب (حداقل ۳ نویسه)' });
    const errorHost = h('div');
    const m = D.modal({
      title: 'حذف نرم حساب معلم',
      subtitle: row.name + ' — ' + row.email,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ادامه و تأیید هویت', {
          variant: 'danger',
          onclick: async () => {
            errorHost.textContent = '';
            const value = reason.value.trim();
            if (value.length < 3) {
              errorHost.appendChild(env.errorBox('ثبت دلیل حذف الزامی است.'));
              return;
            }
            m.close();
            await withReauth(env, 'teacher.delete', 'تأیید حذف نرم معلم', async (token) => {
              await env.client.del('/admin/teachers/' + row.id, { headers: { 'x-admin-reauth': token } }, { reason: value });
              if (D.toast) D.toast('حساب معلم حذف شد؛ داده آموزشی حفظ شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [
      h('div', { class: 'notice notice-warn' },
        D.icon('warning', 16),
        h('span', { text: 'حساب غیرفعال و فضای کاریش بایگانی می‌شود، اما کلاس‌ها، دانش‌آموزان، آزمون‌ها، پاسخ‌برگ‌ها، نمرات و بازی‌ها حفظ می‌شوند.' })),
      D.field('دلیل حذف (در گزارش مدیریتی ثبت می‌شود)', reason),
      errorHost
    ]);
  }

  // ------------------------------------------------------------ edit modal

  /** Builds the PATCH payload from the form values. Pure, so it is unit-tested. */
  function buildProfilePatch(detail, values) {
    const profile = (detail && detail.profile) || {};
    const current = {
      name: detail ? detail.name || '' : '',
      email: detail ? detail.email || '' : '',
      displayName: profile.displayName || '',
      schoolName: profile.schoolName || '',
      province: profile.province || '',
      city: profile.city || '',
      jobTitle: profile.jobTitle || ''
    };
    const payload = {};
    const errors = [];
    EDITABLE_FIELDS.forEach((field) => {
      // A field the caller did not provide is left alone, never cleared.
      if (!values || !Object.prototype.hasOwnProperty.call(values, field)) return;
      const next = String(values[field] == null ? '' : values[field]).trim();
      if (next === String(current[field])) return;
      if (field === 'name' && (next.length < 2 || next.length > 160)) {
        errors.push('نام معلم باید بین ۲ تا ۱۶۰ نویسه باشد.');
        return;
      }
      if (field === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(next)) {
        errors.push('ایمیل معتبر نیست.');
        return;
      }
      payload[field] = next;
    });
    if (!errors.length && !Object.keys(payload).length) errors.push('تغییری برای ذخیره وجود ندارد.');
    return { payload: payload, errors: errors };
  }

  function openEdit(env, detail, reload) {
    const profile = detail.profile || {};
    const fields = {
      name: D.input({ value: detail.name || '' }),
      email: D.input({ type: 'email', dir: 'ltr', value: detail.email || '' }),
      displayName: D.input({ value: profile.displayName || '' }),
      schoolName: D.input({ value: profile.schoolName || '' }),
      province: D.input({ value: profile.province || '' }),
      city: D.input({ value: profile.city || '' }),
      jobTitle: D.input({ value: profile.jobTitle || '' })
    };
    const errorHost = h('div');
    const m = D.modal({
      title: 'ویرایش اطلاعات معلم',
      subtitle: 'فقط اطلاعات غیرامنیتی قابل ویرایش است؛ نقش و وضعیت حساب از این‌جا تغییر نمی‌کند.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ذخیره تغییرات', {
          variant: 'secondary',
          onclick: async () => {
            errorHost.textContent = '';
            const values = {};
            Object.keys(fields).forEach((key) => { values[key] = fields[key].value; });
            const built = buildProfilePatch(detail, values);
            if (built.errors.length) {
              built.errors.forEach((message) => errorHost.appendChild(env.errorBox(message)));
              return;
            }
            m.close();
            await withReauth(env, 'teacher.profile', 'تأیید ویرایش اطلاعات معلم', async (token) => {
              await env.client.patch('/admin/teachers/' + detail.id, built.payload, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('اطلاعات معلم به‌روزرسانی شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [
      env.infoBox('تغییرات با مقدار قبلی و جدید در گزارش مدیریتی ثبت می‌شود.'),
      h('div', { class: 'form-grid' },
        D.field('نام کامل', fields.name),
        D.field('ایمیل', fields.email),
        D.field('نام نمایشی', fields.displayName),
        D.field('مدرسه', fields.schoolName),
        D.field('استان', fields.province),
        D.field('شهر', fields.city),
        D.field('عنوان شغلی', fields.jobTitle)
      ),
      errorHost
    ]);
  }

  // ------------------------------------------------------- teacher recovery

  function copyText(text, done) {
    if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
      root.navigator.clipboard.writeText(text).then(done, () => {
        if (D.toast) D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error');
      });
      return;
    }
    if (D.toast) D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error');
  }

  async function recoverTeacher(env, row, reload) {
    const ok = await D.confirmDialog({
      title: 'ساخت کد بازیابی گذرواژه',
      message: 'برای «' + row.name + '» یک کد بازیابی یکبارمصرف ساخته شود؟',
      detail:
        'کد تا ۳۰ دقیقه اعتبار دارد و فقط یکبار قابل استفاده است. معلم با آن گذرواژه تازه انتخاب می‌کند و همهٔ نشست‌های بازش بسته می‌شود.',
      confirmText: 'ساخت کد بازیابی'
    });
    if (!ok) return;
    await withReauth(env, 'teacher.recovery', 'تأیید ساخت کد بازیابی', async (token) => {
      const result = await env.client.post('/admin/teachers/' + row.id + '/recovery', {}, { headers: { 'x-admin-reauth': token } });
      showRecoveryToken(row, result);
      await reload();
    });
  }

  /**
   * Shows the plaintext token exactly once. It lives only in this dialog's
   * closure and is wiped when the dialog closes — never in page state.
   */
  function showRecoveryToken(row, result) {
    const code = String((result && result.token) || '');
    // The token goes in the URL fragment: a fragment is never sent to a server,
    // never appears in a Referer header and never reaches an access log.
    const link = root.location.origin + '/reset#token=' + encodeURIComponent(code);
    const codeField = D.input({ value: code, readonly: true, dir: 'ltr', spellcheck: 'false', class: 'input recovery-code' });
    const linkField = D.input({ value: link, readonly: true, dir: 'ltr', spellcheck: 'false', class: 'input recovery-code' });
    const m = D.modal({
      title: 'کد بازیابی گذرواژه',
      subtitle: row.name + ' — ' + row.email,
      onClose: () => {
        codeField.value = '';
        linkField.value = '';
      },
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    D.append(m.body, [
      h('div', { class: 'notice notice-warn' },
        D.icon('warning', 16),
        h('span', { text: 'این کد فقط همین یک‌بار نمایش داده می‌شود. آن را در جای امنی نگه دارید و از مسیری امن به معلم برسانید.' })),
      D.field('کد بازیابی', h('div', { class: 'inline' },
        codeField,
        D.button('کپی', { variant: 'ghost', small: true, icon: 'copy', onclick: () => copyText(code, () => D.toast && D.toast('کد بازیابی کپی شد.', 'success')) })
      ), 'یکبارمصرف و تا ۳۰ دقیقه معتبر است.'),
      D.field('نشانی صفحه بازیابی', h('div', { class: 'inline' },
        linkField,
        D.button('کپی', { variant: 'ghost', small: true, icon: 'copy', onclick: () => copyText(link, () => D.toast && D.toast('نشانی بازیابی کپی شد.', 'success')) })
      ), 'معلم با این نشانی صفحهٔ ساخت گذرواژهٔ تازه را باز می‌کند.'),
      result && result.expiresAt
        ? h('p', { class: 'small muted', text: 'اعتبار تا ' + U.formatDateTime(result.expiresAt) })
        : null
    ]);
  }

  CM.superAdminTeachers = {
    render: render,
    openProfile: openProfile,
    classAllowanceCard: classAllowanceCard,
    buildProfilePatch: buildProfilePatch,
    statusMeta: statusMeta,
    historyTone: historyTone,
    STATUS: STATUS,
    SORTS: SORTS,
    HISTORY_CATEGORIES: HISTORY_CATEGORIES,
    EDITABLE_FIELDS: EDITABLE_FIELDS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.superAdminTeachers;
})(typeof window !== 'undefined' ? window : globalThis);
