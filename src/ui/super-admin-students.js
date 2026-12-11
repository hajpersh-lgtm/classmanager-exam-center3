/*
 * Server mode — super admin global student management.
 *
 * One module owns the whole student surface:
 *
 *  - the directory: server-side search (name or full national code), status
 *    chips with real counts, grade/school filters, sorting and pagination;
 *  - the profile: identity (masked national code with an explicit reveal),
 *    every teacher relationship with its provenance, class memberships,
 *    educational overview, duplicate/inconsistency signals and the audit trail;
 *  - the actions: relationship approve/reject/revoke/restore/move, account
 *    suspend/reactivate, display-name edit and national-code correction. Each
 *    sensitive action asks for the scoped re-authentication the API requires;
 *    a destructive one also asks for a written reason.
 *
 * This module only decides what the interface shows. The server re-checks the
 * role, the permission, the scoped confirmation and the reason on every call.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const STATUS = {
    active: { label: 'فعال', tone: 'green' },
    inactive: { label: 'غیرفعال', tone: 'gray' }
  };

  const RELATIONSHIP_STATUS = {
    active: { label: 'عضو فعال', tone: 'green' },
    pending: { label: 'در انتظار تأیید', tone: 'orange' },
    inactive: { label: 'عضو غیرفعال', tone: 'gray' },
    rejected: { label: 'ردشده', tone: 'red' },
    removed: { label: 'لغوشده', tone: 'gray' }
  };

  const SORTS = [
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'fullName:asc', label: 'نام (الفبا)' },
    { value: 'lastLoginAt:desc', label: 'آخرین ورود' },
    { value: 'status:asc', label: 'وضعیت' }
  ];

  const HISTORY_CATEGORIES = [
    { value: 'all', label: 'همه رویدادها' },
    { value: 'relationship', label: 'عضویت و ارتباط' },
    { value: 'account', label: 'چرخهٔ حساب' },
    { value: 'identity', label: 'هویت و کد ملی' },
    { value: 'security', label: 'امنیت' }
  ];

  const HISTORY_TONES = {
    'admin.student.suspended': 'red',
    'admin.student.relationship.revoked': 'red',
    'admin.student.relationship.rejected': 'red',
    'admin.student.reactivated': 'green',
    'admin.student.relationship.approved': 'green',
    'admin.student.relationship.restored': 'green',
    'admin.student.national_code_changed': 'orange',
    'admin.student.photo_viewed': 'orange'
  };

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function relationshipMeta(status) {
    return RELATIONSHIP_STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function historyTone(row) {
    return HISTORY_TONES[row.action] || (row.category === 'security' ? 'orange' : 'gray');
  }

  function gradeOptions() {
    const grades = (CM.schema && CM.schema.GRADES) || [];
    return [{ value: '', label: 'همه پایه‌ها' }].concat(grades.map((grade) => ({ value: grade, label: grade })));
  }

  /** Normalises the environment so the module also runs under a test shim. */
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
    if (D.toast) D.toast((error && error.message) || 'عملیات انجام نشد.', 'error');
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

  // --------------------------------------------------------- pure builders

  /**
   * The directory request the API receives. Pure, so the parameters are pinned
   * by a test: a filter must never be silently dropped from the query.
   */
  function buildDirectoryParams(values) {
    const source = values || {};
    const params = {};
    const search = String(source.search == null ? '' : source.search).trim();
    if (search) params.q = search;
    if (source.status) params.status = source.status;
    if (source.grade) params.grade = source.grade;
    const school = String(source.school == null ? '' : source.school).trim();
    if (school) params.school = school;
    if (source.teacherId) params.teacherId = source.teacherId;
    if (source.classId) params.classId = source.classId;
    const sort = String(source.sort || 'createdAt:desc').split(':');
    params.sort = sort[0] || 'createdAt';
    params.order = sort[1] === 'asc' ? 'asc' : 'desc';
    params.page = String(source.page || 1);
    params.pageSize = String(source.pageSize || 20);
    return params;
  }

  /**
   * Validates and builds the body of a relationship action before any request
   * is sent. `reason` is mandatory for reject and revoke; `classId` is mandatory
   * when a membership is moved.
   */
  function buildRelationshipPayload(kind, values) {
    const source = values || {};
    const body = {};
    const errors = [];
    if (kind === 'reject' || kind === 'revoke') {
      const reason = String(source.reason == null ? '' : source.reason).trim();
      if (reason.length < 3) errors.push('ثبت دلیل این عملیات الزامی است.');
      else body.reason = reason;
    }
    if (kind === 'move') {
      const classId = String(source.classId == null ? '' : source.classId).trim();
      if (!classId) errors.push('کلاس مقصد را انتخاب کنید.');
      else body.classId = classId;
    }
    if (kind === 'approve' || kind === 'restore') {
      const classId = String(source.classId == null ? '' : source.classId).trim();
      if (classId) body.classId = classId;
    }
    return { ok: errors.length === 0, body: body, errors: errors };
  }

  /** The display-name patch, restricted to the one field the server allows. */
  function buildNamePatch(detail, value) {
    const next = String(value == null ? '' : value).trim();
    const current = String((detail && detail.fullName) || '');
    if (next === current) return { payload: {}, errors: ['تغییری برای ذخیره وجود ندارد.'] };
    if (next.length < 2 || next.length > 160) return { payload: {}, errors: ['نام دانش‌آموز باید بین ۲ تا ۱۶۰ نویسه باشد.'] };
    return { payload: { fullName: next }, errors: [] };
  }

  /**
   * Reactivating an account is the other direction of the suspension scope, and
   * it needs a written reason just like the suspension itself.
   */
  const REACTIVATION_SCOPE = 'student.suspend';

  function buildReactivationRequest(detail, values) {
    const source = values || {};
    const reason = String(source.reason == null ? '' : source.reason).trim();
    const path = '/admin/students/' + encodeURIComponent((detail && detail.id) || '') + '/reactivate';
    if (reason.length < 3) {
      return { ok: false, scope: REACTIVATION_SCOPE, path: path, body: {}, errors: ['ثبت دلیل فعال‌سازی الزامی است.'] };
    }
    return { ok: true, scope: REACTIVATION_SCOPE, path: path, body: { reason: reason }, errors: [] };
  }

  // ------------------------------------------------------------------ reauth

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
                finish(grant && grant.token);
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

  function render(host, options) {
    const env = normalize(options);
    const state = env.state;
    let page = 1;

    const search = D.input({
      placeholder: 'نام یا کد ملی ۱۰ رقمی',
      value: state.adminStudentSearch || '',
      'aria-label': 'جست‌وجوی دانش‌آموزان'
    });
    const school = D.input({
      placeholder: 'نام مدرسه / فضای کاری',
      value: state.adminStudentSchool || '',
      'aria-label': 'فیلتر مدرسه'
    });
    const grade = D.select(gradeOptions(), state.adminStudentGrade || '');
    const sort = D.select(SORTS, state.adminStudentSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row student-status-chips' });
    const listHost = h('div');
    const refreshButton = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function currentStatus() {
      return state.adminStudentStatus || '';
    }

    function setFilter(value) {
      state.adminStudentStatus = value || '';
      page = 1;
      draw().catch(fail);
    }

    function renderChips(counts) {
      chips.textContent = '';
      const entries = [['', 'همه', counts.all]].concat(
        Object.keys(STATUS).map((key) => [key, STATUS[key].label, counts[key] || 0])
      );
      entries.forEach((entry) => {
        const active = currentStatus() === entry[0];
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip-btn' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          onclick: () => setFilter(entry[0])
        }, h('span', { text: entry[1] }), h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })));
      });
    }

    function params() {
      return buildDirectoryParams({
        search: search.value,
        school: school.value,
        grade: grade.value,
        status: currentStatus(),
        sort: sort.value,
        page: page,
        pageSize: 20
      });
    }

    async function draw() {
      state.adminStudentSearch = search.value.trim();
      state.adminStudentSchool = school.value.trim();
      state.adminStudentGrade = grade.value;
      state.adminStudentSort = sort.value;
      D.setBusy(refreshButton, true);
      listHost.textContent = '';
      listHost.appendChild(loading('در حال بارگذاری دانش‌آموزان…'));
      const query = params();
      const searchParams = new URLSearchParams();
      Object.keys(query).forEach((key) => searchParams.set(key, query[key]));
      let result;
      try {
        result = await env.client.get('/admin/students?' + searchParams.toString());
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
      countBadge.textContent = U.faNum(Number(result && result.total) || 0) + ' دانش‌آموز';
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState(
          'دانش‌آموزی با این مشخصات پیدا نشد.',
          'جست‌وجو با نام یا کد ملی انجام می‌شود؛ فیلتر مدرسه و پایه را هم بررسی کنید.'
        ));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'دانش‌آموز',
            render: (row) => h('div', null,
              h('button', {
                type: 'button',
                class: 'link-button row-title',
                onclick: () => openProfile(env, host, row.id)
              }, h('span', { text: row.fullName })),
              h('span', { class: 'sub mono', dir: 'ltr', text: row.nationalCodeMasked || 'کد ملی ثبت‌نشده' }))
          },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = statusMeta(row.status);
              return h('div', { class: 'inline' },
                D.badge(meta.label, meta.tone),
                row.profileCompleted ? null : D.badge('پروفایل ناقص', 'orange'));
            }
          },
          {
            title: 'پایه / مدرسه',
            render: (row) => row.grade || row.school
              ? h('div', null,
                  h('span', { text: row.grade || 'بدون پایه' }),
                  row.school ? h('span', { class: 'sub', text: row.school }) : null)
              : '—'
          },
          {
            title: 'معلم / کلاس',
            render: (row) => h('span', { class: 'mono', text: U.faNum(row.teacherCount || 0) + ' / ' + U.faNum(row.classCount || 0) })
          },
          {
            title: 'تصویر',
            render: (row) => (row.hasPhoto ? D.badge('دارد', 'green') : D.badge('ندارد', 'gray'))
          },
          { title: 'آخرین ورود', render: (row) => (row.lastLoginAt ? U.formatDateTime(row.lastLoginAt) : '—') },
          {
            title: 'عملیات',
            render: (row) => D.button('پرونده', {
              variant: 'ghost',
              small: true,
              icon: 'eye',
              onclick: () => openProfile(env, host, row.id)
            })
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

    function resetAndDraw() {
      page = 1;
      draw().catch(fail);
    }

    search.addEventListener('change', resetAndDraw);
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      resetAndDraw();
    });
    school.addEventListener('change', resetAndDraw);
    grade.addEventListener('change', resetAndDraw);
    sort.addEventListener('change', resetAndDraw);

    const exportButton = D.button('خروجی CSV', {
      variant: 'ghost',
      icon: 'download',
      onclick: act(env, null, async () => {
        const query = buildDirectoryParams({
          search: search.value,
          school: school.value,
          grade: grade.value,
          status: currentStatus(),
          sort: sort.value
        });
        const searchParams = new URLSearchParams();
        ['q', 'status', 'grade', 'school'].forEach((key) => {
          if (query[key]) searchParams.set(key, query[key]);
        });
        const suffix = searchParams.toString() ? '?' + searchParams.toString() : '';
        await downloadCsv(env, '/admin/export/students.csv' + suffix, 'students.csv');
      })
    });

    env.setView(host, [
      env.pageHead('دانش‌آموزان', 'هویت سراسری دانش‌آموزان، عضویت‌ها و ارتباط با معلمان. کد ملی همیشه ماسک‌شده است.', [exportButton, refreshButton]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' }), countBadge, grade, sort),
        h('div', { class: 'toolbar student-search-row' },
          search,
          school,
          D.button('جست‌وجو', { variant: 'secondary', icon: 'search', onclick: resetAndDraw })
        ),
        chips,
        listHost)
    ]);
    return draw();
  }

  // ---------------------------------------------------------------- profile

  async function openProfile(env, host, studentId) {
    env.setView(host, [loading('در حال بارگذاری پروندهٔ دانش‌آموز…')]);
    let detail;
    try {
      detail = await env.client.get('/admin/students/' + encodeURIComponent(studentId));
    } catch (error) {
      env.setView(host, [
        D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: () => render(host, env) }),
        errorState(env, error, () => openProfile(env, host, studentId))
      ]);
      return;
    }
    renderProfile(env, host, detail);
  }

  function renderProfile(env, host, detail) {
    const reload = () => openProfile(env, host, detail.id);
    const back = () => render(host, env);
    const meta = statusMeta(detail.status);
    const security = detail.security || {};
    const educational = detail.educational || {};
    const suspicious = detail.suspicious || { duplicateNames: [], enrollmentIssues: [] };
    let revealed = false;

    const codeValue = h('span', { class: 'mono', dir: 'ltr', text: '••••••' });
    const revealButton = D.button('نمایش', {
      variant: 'ghost',
      small: true,
      icon: 'eye',
      onclick: () => {
        revealed = !revealed;
        codeValue.textContent = revealed ? (detail.nationalCodeMasked || 'ثبت‌نشده') : '••••••';
        revealButton.textContent = revealed ? 'پنهان' : 'نمایش';
      }
    });

    const photoButton = detail.photo && detail.photo.hasPhoto
      ? D.button('مشاهدهٔ تصویر', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openPhoto(env, detail) })
      : null;

    // ------------------------------------------------------------- history
    const historyHost = h('div');
    const category = D.select(HISTORY_CATEGORIES, 'all');
    let historyPage = 1;

    async function drawHistory() {
      historyHost.textContent = '';
      historyHost.appendChild(loading('در حال بارگذاری تاریخچهٔ مدیریتی…'));
      let result;
      try {
        const params = new URLSearchParams();
        if (category.value && category.value !== 'all') params.set('category', category.value);
        params.set('page', String(historyPage));
        params.set('pageSize', '10');
        result = await env.client.get('/admin/students/' + encodeURIComponent(detail.id) + '/history?' + params.toString());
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
      historyHost.textContent = '';
      if (!items.length) {
        historyHost.appendChild(D.emptyState('رویدادی در این دسته ثبت نشده است.', 'با تغییر دسته، رویدادهای دیگر همین حساب را ببینید.'));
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

    const headerActions = [
      D.button('ویرایش نام', { variant: 'secondary', icon: 'edit', onclick: () => openNameEdit(env, detail, reload) }),
      D.button('اصلاح کد ملی', { variant: 'ghost', icon: 'lock', onclick: () => openNationalCode(env, detail, reload) })
    ];
    if (detail.status === 'active') {
      headerActions.push(D.button('تعلیق حساب', { variant: 'ghost', icon: 'lock', onclick: () => openSuspend(env, detail, reload) }));
    } else {
      headerActions.push(D.button('فعال‌سازی حساب', { variant: 'secondary', icon: 'check', onclick: () => openReactivate(env, detail, reload) }));
    }

    env.setView(host, [
      h('div', { class: 'toolbar' },
        D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: back }),
        D.badge(meta.label, meta.tone),
        detail.profileCompleted ? D.badge('پروفایل کامل', 'green') : D.badge('پروفایل ناقص', 'orange')
      ),
      env.pageHead(detail.fullName, 'شناسهٔ سراسری دانش‌آموز — همهٔ عضویت‌ها در یک نگاه', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: reload })
      ].concat(headerActions)),
      detail.status === 'inactive' && security.suspensionReason
        ? h('div', { class: 'notice notice-warn' }, D.icon('warning', 16),
            h('span', { text: 'دلیل تعلیق: ' + security.suspensionReason }))
        : null,
      h('div', { class: 'stat-grid' },
        D.statCard('عضویت فعال', U.faNum((detail.memberships.current || []).filter((row) => row.status === 'active').length), 'فضای کاری', 'shield', 'green'),
        D.statCard('کل عضویت‌ها', U.faNum((detail.relationships || []).length), 'شامل سوابق', 'archive', 'violet'),
        D.statCard('آزمون‌های سپرده‌شده', U.faNum(educational.examAssignments || 0), U.faNum(educational.examAttempts || 0) + ' تلاش', 'calendar', 'orange'),
        D.statCard('پاسخ‌های ثبت‌شده', U.faNum(educational.examAnswers || 0), 'در همهٔ فضاهای کاری', 'chart', 'violet'),
        D.statCard('بازی‌های سپرده‌شده', U.faNum(educational.gameAssignments || 0), U.faNum(educational.gameAttempts || 0) + ' بازی', 'star', 'green')
      ),
      h('div', { class: 'teacher-detail-grid' },
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'هویت و حساب' })),
          h('dl', { class: 'kv' },
            kv('نام کامل', detail.fullName),
            h('dt', { text: 'کد ملی' }),
            h('dd', null, h('span', { class: 'inline' }, codeValue, revealButton)),
            kv('وضعیت حساب', meta.label),
            kv('تاریخ ثبت‌نام', detail.createdAt ? U.formatDateTime(detail.createdAt) : '—'),
            kv('آخرین ورود', detail.lastLoginAt ? U.formatDateTime(detail.lastLoginAt) : 'هرگز'),
            kv('تصویر', detail.photo && detail.photo.hasPhoto
              ? 'ثبت شده — ' + U.formatDateTime(detail.photo.updatedAt)
              : 'ثبت نشده'),
            kv('اعتبارنامهٔ ورود', security.hasCredential ? 'تعریف شده' : 'ندارد'),
            kv('نشست‌های فعال', U.faNum(security.activeSessions || 0))
          ),
          photoButton ? h('div', { class: 'btn-row' }, photoButton) : null
        ),
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'هشدارها و بررسی هویت' })),
          (suspicious.duplicateNames || []).length
            ? h('div', null,
                h('p', { class: 'small muted', text: 'دانش‌آموزان دیگری با همین نام ثبت شده‌اند (هویت‌های متفاوت):' }),
                h('ul', { class: 'plain-list' }, (suspicious.duplicateNames || []).map((row) =>
                  h('li', null,
                    h('span', { text: row.fullName + ' — ' + (row.nationalCodeMasked || 'بدون کد') + ' — ' + statusMeta(row.status).label })))))
            : h('p', { class: 'small muted', text: 'دانش‌آموز دیگری با همین نام ثبت نشده است.' }),
          (suspicious.enrollmentIssues || []).length
            ? h('div', null,
                h('p', { class: 'small muted', text: 'ناسازگاری وضعیت عضویت‌ها:' }),
                h('ul', { class: 'plain-list' }, (suspicious.enrollmentIssues || []).map((issue) =>
                  h('li', null, h('span', { text: issue.message })))))
            : null
        )
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'ارتباط با معلمان' }),
          h('span', { class: 'small muted', text: 'هر ردیف یک عضویت مستقل؛ تغییر یکی به بقیه آسیب نمی‌زند.' })),
        relationshipsTable(env, detail, reload)),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'عضویت‌های فعلی و سوابق' })),
        membershipsView(detail)),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تاریخچهٔ مدیریتی' }),
          h('span', { class: 'small muted', text: 'فقط رویدادهای همین دانش‌آموز' }),
          category),
        historyHost)
    ]);
    drawHistory();
  }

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
          D.badge(categoryLabel(row.category), tone === 'gray' ? 'gray' : tone)),
        h('span', { class: 'admin-history-meta' },
          h('span', { text: row.createdAt ? U.formatDateTime(row.createdAt) : '—' }),
          row.actor && row.actor.name ? h('span', { text: 'توسط ' + row.actor.name }) : null),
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
    if (category === 'relationship') return 'عضویت';
    if (category === 'identity') return 'هویت';
    if (category === 'security') return 'امنیت';
    return 'حساب';
  }

  function relationshipsTable(env, detail, reload) {
    const rows = detail.relationships || [];
    if (!rows.length) {
      return D.emptyState('هنوز عضویتی برای این دانش‌آموز ثبت نشده است.', 'عضویت از طریق کد دعوت معلم و با حساب خود دانش‌آموز ساخته می‌شود.');
    }
    return D.dataTable({
      columns: [
        {
          title: 'فضای کاری / معلم',
          render: (row) => h('div', null,
            h('span', { class: 'row-title', text: row.workspace.name }),
            row.teacher ? h('span', { class: 'sub', text: row.teacher.name }) : null,
            row.workspace.status !== 'active' ? h('span', { class: 'sub', text: 'وضعیت فضا: ' + row.workspace.status }) : null)
        },
        {
          title: 'کلاس',
          render: (row) => row.class
            ? h('div', null, h('span', { text: row.class.name }), h('span', { class: 'sub', text: row.class.grade || '' }))
            : '—'
        },
        {
          title: 'وضعیت',
          render: (row) => {
            const meta = relationshipMeta(row.status);
            return D.badge(meta.label, meta.tone);
          }
        },
        {
          title: 'تاریخ‌ها',
          render: (row) => h('div', null,
            row.createdAt ? h('span', { class: 'sub', text: 'ایجاد: ' + U.formatDateTime(row.createdAt) }) : null,
            row.decision && row.decision.at ? h('span', { class: 'sub', text: 'تصمیم: ' + U.formatDateTime(row.decision.at) }) : null,
            row.revocation && row.revocation.at ? h('span', { class: 'sub', text: 'لغو: ' + U.formatDateTime(row.revocation.at) }) : null)
        },
        {
          title: 'ردپا',
          render: (row) => {
            const parts = [];
            if (row.decision && row.decision.reason) parts.push('دلیل تصمیم: ' + row.decision.reason);
            if (row.revocation && row.revocation.reason) parts.push('دلیل لغو: ' + row.revocation.reason);
            if (row.revocation && row.revocation.scope) parts.push('مرجع لغو: ' + row.revocation.scope);
            return parts.length ? h('span', { class: 'small muted', text: parts.join(' · ') }) : '—';
          }
        },
        { title: 'عملیات', render: (row) => relationshipActions(env, detail, row, reload) }
      ],
      rows
    });
  }

  function relationshipActions(env, detail, row, reload) {
    const wrap = h('div', { class: 'inline' });
    const path = '/admin/students/' + encodeURIComponent(detail.id) + '/relationships/' + encodeURIComponent(row.id);
    if (row.status === 'pending') {
      wrap.appendChild(D.button('تأیید', {
        variant: 'secondary',
        small: true,
        icon: 'check',
        onclick: () => approveRelationship(env, detail, row, path, reload)
      }));
      wrap.appendChild(D.button('رد', {
        variant: 'ghost',
        small: true,
        icon: 'x',
        onclick: () => reasonAction(env, detail, row, path + '/reject', 'reject', reload)
      }));
    }
    if (row.status === 'active' || row.status === 'inactive') {
      wrap.appendChild(D.button('لغو عضویت', {
        variant: 'ghost',
        small: true,
        icon: 'x',
        onclick: () => reasonAction(env, detail, row, path + '/revoke', 'revoke', reload)
      }));
      wrap.appendChild(D.button('انتقال کلاس', {
        variant: 'ghost',
        small: true,
        icon: 'arrowLeft',
        onclick: () => moveClass(env, detail, row, path + '/class', reload)
      }));
    }
    if (row.status === 'removed') {
      wrap.appendChild(D.button('بازگردانی', {
        variant: 'secondary',
        small: true,
        icon: 'check',
        onclick: () => restoreRelationship(env, detail, row, path + '/restore', reload)
      }));
    }
    return wrap;
  }

  function membershipsView(detail) {
    const current = (detail.memberships && detail.memberships.current) || [];
    const historical = (detail.memberships && detail.memberships.historical) || [];
    return h('div', { class: 'membership-columns' },
      h('div', null,
        h('h4', { text: 'عضویت‌های فعلی' }),
        current.length
          ? h('ul', { class: 'plain-list' }, current.map((row) =>
              h('li', null,
                h('b', { text: row.workspace.name }),
                h('span', { class: 'sub', text: ' — ' + (row.class ? row.class.name : 'بدون کلاس') + ' — ' + relationshipMeta(row.status).label }))))
          : h('p', { class: 'small muted', text: 'عضویت فعلی ندارد.' })),
      h('div', null,
        h('h4', { text: 'سوابق' }),
        historical.length
          ? h('ul', { class: 'plain-list' }, historical.map((row) =>
              h('li', null,
                h('b', { text: row.workspace.name }),
                h('span', { class: 'sub', text: ' — ' + relationshipMeta(row.status).label + (row.revocation && row.revocation.reason ? ' — ' + row.revocation.reason : '') }))))
          : h('p', { class: 'small muted', text: 'سابقهٔ لغو یا ردی ثبت نشده است.' }))
    );
  }

  // --------------------------------------------------------------- actions

  async function openPhoto(env, detail) {
    try {
      const result = await env.client.download('/admin/students/' + encodeURIComponent(detail.id) + '/photo');
      const url = root.URL.createObjectURL(result.blob);
      root.open(url, '_blank', 'noopener');
      setTimeout(() => root.URL.revokeObjectURL(url), 60 * 1000);
    } catch (error) {
      fail(error);
    }
  }

  async function approveRelationship(env, detail, row, path, reload) {
    const classId = await askClass(env, row, 'تأیید عضویت');
    if (classId === false) return;
    const built = buildRelationshipPayload('approve', { classId: classId });
    await withReauth(env, 'student.relationship', 'تأیید عضویت دانش‌آموز', async (token) => {
      await env.client.post(path + '/approve', built.body, { headers: { 'x-admin-reauth': token } });
      if (D.toast) D.toast('عضویت دانش‌آموز تأیید شد.', 'success');
      await reload();
    });
  }

  async function restoreRelationship(env, detail, row, path, reload) {
    const classId = await askClass(env, row, 'بازگردانی عضویت');
    if (classId === false) return;
    const built = buildRelationshipPayload('restore', { classId: classId });
    await withReauth(env, 'student.relationship', 'تأیید بازگردانی عضویت', async (token) => {
      await env.client.post(path, built.body, { headers: { 'x-admin-reauth': token } });
      if (D.toast) D.toast('عضویت دانش‌آموز بازگردانده شد.', 'success');
      await reload();
    });
  }

  /**
   * A class is required for an approved membership. When the enrollment already
   * carries one, nothing is asked; otherwise the workspace's classes are listed
   * and the administrator must pick (or accept the single active class).
   */
  function askClass(env, row, title) {
    // `false` = cancelled, `''` = the enrollment already has a class, a string
    // is the chosen class id. A class is required, so an unclassed membership
    // asks the administrator instead of letting the server reject it later.
    return new Promise((resolve) => {
      if (row.class && row.class.id) return resolve('');
      let settled = false;
      let selectEl = null;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      const selectHost = h('div', { class: 'loading', text: 'در حال بارگذاری کلاس‌ها…' });
      const errorHost = h('div');
      const m = D.modal({
        title: title,
        subtitle: row.workspace.name,
        onClose: () => finish(false),
        footer: [
          D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
          D.button('ادامه', {
            variant: 'secondary',
            onclick: async () => {
              const built = buildRelationshipPayload('approve', { classId: selectEl ? selectEl.value : '' });
              if (!built.ok) {
                errorHost.textContent = '';
                built.errors.forEach((message) => errorHost.appendChild(env.errorBox(message)));
                return;
              }
              finish(built.body.classId || '');
              m.close();
            }
          })
        ]
      });
      D.append(m.body, [env.infoBox('عضویت بدون کلاس ممکن نیست؛ کلاس این عضو را انتخاب کنید.'), selectHost, errorHost]);
      env.client.get('/admin/classes?status=active&pageSize=100&workspaceId=' + encodeURIComponent(row.workspace.id))
        .then((result) => {
          const classes = (result && result.items) || [];
          if (!classes.length) {
            selectHost.textContent = '';
            selectHost.appendChild(env.errorBox('کلاس فعالی در این فضای کاری وجود ندارد.'));
            return;
          }
          selectEl = D.select(classes.map((item) => ({ value: item.id, label: item.name + (item.grade ? ' — ' + item.grade : '') })), classes[0].id);
          selectHost.textContent = '';
          selectHost.appendChild(D.field('کلاس', selectEl));
        })
        .catch((error) => {
          selectHost.textContent = '';
          selectHost.appendChild(env.errorBox((error && error.message) || 'بارگذاری کلاس‌ها ممکن نشد.'));
        });
    });
  }

  function reasonAction(env, detail, row, path, kind, reload) {
    const config = {
      reject: {
        title: 'رد درخواست عضویت',
        label: 'دلیل رد (در گزارش مدیریتی ثبت می‌شود)',
        hint: 'رد درخواست، ارتباط این معلم با دانش‌آموز را می‌بندد؛ سایر معلمان و سوابق آموزشی دست‌نخورده می‌مانند.',
        confirm: 'رد درخواست'
      },
      revoke: {
        title: 'لغو عضویت دانش‌آموز',
        label: 'دلیل لغو (در گزارش مدیریتی ثبت می‌شود)',
        hint: 'فقط همین عضویت لغو می‌شود؛ حساب دانش‌آموز، عضویت سایر معلمان و آزمون‌ها و نمرات حذف نمی‌شوند.',
        confirm: 'لغو عضویت'
      }
    }[kind];
    const reason = D.textarea({ rows: 3, placeholder: 'دلیل این تصمیم را بنویسید (حداقل ۳ نویسه)' });
    const errorHost = h('div');
    const m = D.modal({
      title: config.title,
      subtitle: row.workspace.name + (row.teacher ? ' — ' + row.teacher.name : ''),
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(config.confirm, {
          variant: kind === 'revoke' ? 'danger' : 'secondary',
          onclick: async () => {
            const built = buildRelationshipPayload(kind, { reason: reason.value });
            if (!built.ok) {
              errorHost.textContent = '';
              built.errors.forEach((message) => errorHost.appendChild(env.errorBox(message)));
              return;
            }
            m.close();
            await withReauth(env, 'student.relationship', config.title, async (token) => {
              await env.client.post(path, built.body, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast(kind === 'revoke' ? 'عضویت لغو شد.' : 'درخواست رد شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [env.infoBox(config.hint), D.field(config.label, reason), errorHost]);
  }

  function moveClass(env, detail, row, path, reload) {
    const host = h('div', { class: 'loading', text: 'در حال بارگذاری کلاس‌ها…' });
    const errorHost = h('div');
    let selectEl = null;
    const m = D.modal({
      title: 'انتقال دانش‌آموز به کلاس دیگر',
      subtitle: row.workspace.name,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('انتقال', {
          variant: 'secondary',
          onclick: async () => {
            const built = buildRelationshipPayload('move', { classId: selectEl ? selectEl.value : '' });
            if (!built.ok) {
              errorHost.textContent = '';
              built.errors.forEach((message) => errorHost.appendChild(env.errorBox(message)));
              return;
            }
            m.close();
            await withReauth(env, 'student.relationship', 'تأیید انتقال کلاس', async (token) => {
              await env.client.post(path, built.body, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('کلاس دانش‌آموز تغییر کرد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [env.infoBox('انتقال فقط در همین فضای کاری و با تأیید هویت مدیر کل انجام می‌شود.'), host, errorHost]);
    env.client.get('/admin/classes?status=active&pageSize=100&workspaceId=' + encodeURIComponent(row.workspace.id))
      .then((result) => {
        const classes = ((result && result.items) || []).filter((item) => item.id !== (row.class && row.class.id));
        if (!classes.length) {
          host.textContent = '';
          host.appendChild(env.errorBox('کلاس دیگری در این فضای کاری وجود ندارد.'));
          return;
        }
        selectEl = D.select(classes.map((item) => ({ value: item.id, label: item.name + (item.grade ? ' — ' + item.grade : '') })), classes[0].id);
        host.textContent = '';
        host.appendChild(D.field('کلاس مقصد', selectEl));
      })
      .catch((error) => {
        host.textContent = '';
        host.appendChild(env.errorBox((error && error.message) || 'بارگذاری کلاس‌ها ممکن نشد.'));
      });
  }

  function openNameEdit(env, detail, reload) {
    const input = D.input({ value: detail.fullName || '' });
    const errorHost = h('div');
    const m = D.modal({
      title: 'ویرایش نام دانش‌آموز',
      subtitle: 'فقط نام نمایشی قابل ویرایش است؛ هویت و عضویت‌ها از مسیرهای جداگانه تغییر می‌کنند.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ذخیره تغییرات', {
          variant: 'secondary',
          onclick: async () => {
            const built = buildNamePatch(detail, input.value);
            if (built.errors.length) {
              errorHost.textContent = '';
              built.errors.forEach((message) => errorHost.appendChild(env.errorBox(message)));
              return;
            }
            m.close();
            await withReauth(env, 'student.profile', 'تأیید ویرایش نام', async (token) => {
              await env.client.patch('/admin/students/' + encodeURIComponent(detail.id), built.payload, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('نام دانش‌آموز به‌روزرسانی شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [env.infoBox('تغییر با مقدار قبلی و جدید در گزارش مدیریتی ثبت می‌شود.'), D.field('نام کامل', input), errorHost]);
  }

  function openNationalCode(env, detail, reload) {
    const input = D.input({ dir: 'ltr', placeholder: 'کد ملی ۱۰ رقمی', autocomplete: 'off' });
    const errorHost = h('div');
    const m = D.modal({
      title: 'اصلاح کد ملی',
      subtitle: 'کد ملی هویت سراسری دانش‌آموز است و باید یکتا باشد.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ثبت کد جدید', {
          variant: 'secondary',
          onclick: async () => {
            const value = String(input.value || '').trim();
            if (!/^\d{10}$/.test(value.replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0)))) {
              errorHost.textContent = '';
              errorHost.appendChild(env.errorBox('کد ملی باید ۱۰ رقم باشد.'));
              return;
            }
            m.close();
            await withReauth(env, 'student.identity', 'تأیید اصلاح کد ملی', async (token) => {
              await env.client.post('/admin/students/' + encodeURIComponent(detail.id) + '/national-code', { nationalCode: value }, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('کد ملی دانش‌آموز اصلاح شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [
      env.infoBox('کد ملی متعلق به حساب دیگری (دانش‌آموز یا معلم) پذیرفته نمی‌شود و فقط ماسک آن در گزارش ثبت می‌گردد.'),
      D.field('کد ملی جدید', input),
      errorHost
    ]);
  }

  function openSuspend(env, detail, reload) {
    const reason = D.textarea({ rows: 3, placeholder: 'دلیل تعلیق (حداقل ۳ نویسه)' });
    const errorHost = h('div');
    const m = D.modal({
      title: 'تعلیق حساب دانش‌آموز',
      subtitle: detail.fullName,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('تعلیق حساب', {
          variant: 'danger',
          onclick: async () => {
            const value = String(reason.value || '').trim();
            if (value.length < 3) {
              errorHost.textContent = '';
              errorHost.appendChild(env.errorBox('ثبت دلیل تعلیق الزامی است.'));
              return;
            }
            m.close();
            await withReauth(env, 'student.suspend', 'تأیید تعلیق دانش‌آموز', async (token) => {
              await env.client.post('/admin/students/' + encodeURIComponent(detail.id) + '/suspend', { reason: value }, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('حساب دانش‌آموز تعلیق شد و نشست‌هایش بسته شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [
      h('div', { class: 'notice notice-warn' }, D.icon('warning', 16),
        h('span', { text: 'تعلیق، دسترسی دانش‌آموز را قطع و نشست‌های فعالش را می‌بندد؛ هویت، عضویت‌ها، آزمون‌ها و نمرات حفظ می‌شوند.' })),
      D.field('دلیل تعلیق (در گزارش مدیریتی ثبت می‌شود)', reason),
      errorHost
    ]);
  }

  function openReactivate(env, detail, reload) {
    const reason = D.textarea({ rows: 3, placeholder: 'دلیل فعال‌سازی (حداقل ۳ نویسه)' });
    const errorHost = h('div');
    const m = D.modal({
      title: 'فعال‌سازی مجدد حساب دانش‌آموز',
      subtitle: detail.fullName,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('فعال‌سازی حساب', {
          variant: 'primary',
          onclick: async () => {
            const request = buildReactivationRequest(detail, { reason: reason.value });
            if (!request.ok) {
              errorHost.textContent = '';
              errorHost.appendChild(env.errorBox(request.errors[0]));
              return;
            }
            m.close();
            await withReauth(env, request.scope, 'تأیید فعال‌سازی حساب دانش‌آموز', async (token) => {
              await env.client.post(request.path, request.body, { headers: { 'x-admin-reauth': token } });
              if (D.toast) D.toast('حساب دانش‌آموز فعال شد.', 'success');
              await reload();
            });
          }
        })
      ]
    });
    D.append(m.body, [
      h('div', { class: 'notice notice-warn' }, D.icon('warning', 16),
        h('span', { text: 'فعال‌سازی دوباره دسترسی دانش‌آموز را باز می‌کند؛ عضویت‌ها، آزمون‌ها و نمرات دست‌نخورده می‌مانند.' })),
      D.field('دلیل فعال‌سازی (در گزارش مدیریتی ثبت می‌شود)', reason),
      errorHost
    ]);
  }

  CM.superAdminStudents = {
    render: render,
    openProfile: openProfile,
    buildDirectoryParams: buildDirectoryParams,
    buildRelationshipPayload: buildRelationshipPayload,
    buildNamePatch: buildNamePatch,
    buildReactivationRequest: buildReactivationRequest,
    statusMeta: statusMeta,
    relationshipMeta: relationshipMeta,
    historyTone: historyTone,
    STATUS: STATUS,
    RELATIONSHIP_STATUS: RELATIONSHIP_STATUS,
    SORTS: SORTS,
    HISTORY_CATEGORIES: HISTORY_CATEGORIES
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.superAdminStudents;
})(typeof window !== 'undefined' ? window : globalThis);
