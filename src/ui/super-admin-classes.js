/*
 * Server mode — super admin class directory.
 *
 * The class surface is read-mostly: every class across the installation with
 * its teacher, school and real student counts, a roster with each membership's
 * status and provenance, and one safe write — archiving or reactivating a class
 * behind a scoped re-authentication. A class that still holds an active or
 * deactivated student cannot be archived; the server enforces that rule and the
 * UI explains it.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const STATUS = {
    active: { label: 'فعال', tone: 'green' },
    archived: { label: 'بایگانی‌شده', tone: 'gray' }
  };

  const MEMBERSHIP = {
    active: { label: 'عضو فعال', tone: 'green' },
    pending: { label: 'در انتظار تأیید', tone: 'orange' },
    inactive: { label: 'عضو غیرفعال', tone: 'gray' },
    rejected: { label: 'ردشده', tone: 'red' },
    removed: { label: 'لغوشده', tone: 'gray' }
  };

  const SORTS = [
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'name:asc', label: 'نام کلاس (الفبا)' },
    { value: 'studentCount:desc', label: 'بیشترین دانش‌آموز' },
    { value: 'grade:asc', label: 'پایه' }
  ];

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function membershipMeta(status) {
    return MEMBERSHIP[status] || { label: status || '—', tone: 'gray' };
  }

  function gradeOptions() {
    const grades = (CM.schema && CM.schema.GRADES) || [];
    return [{ value: '', label: 'همه پایه‌ها' }].concat(grades.map((grade) => ({ value: grade, label: grade })));
  }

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

  /** The directory request, pure so its parameters are pinned by a test. */
  function buildClassParams(values) {
    const source = values || {};
    const params = {};
    const search = String(source.search == null ? '' : source.search).trim();
    if (search) params.q = search;
    if (source.status) params.status = source.status;
    if (source.grade) params.grade = source.grade;
    if (source.workspaceId) params.workspaceId = source.workspaceId;
    if (source.teacherId) params.teacherId = source.teacherId;
    const sort = String(source.sort || 'createdAt:desc').split(':');
    params.sort = sort[0] || 'createdAt';
    params.order = sort[1] === 'asc' ? 'asc' : 'desc';
    params.page = String(source.page || 1);
    params.pageSize = String(source.pageSize || 20);
    return params;
  }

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

  // -------------------------------------------------------------- directory

  function render(host, options) {
    const env = normalize(options);
    const state = env.state;
    let page = 1;

    const search = D.input({
      placeholder: 'نام کلاس، معلم یا مدرسه',
      value: state.adminClassSearch || '',
      'aria-label': 'جست‌وجوی کلاس‌ها'
    });
    const grade = D.select(gradeOptions(), state.adminClassGrade || '');
    const sort = D.select(SORTS, state.adminClassSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row class-status-chips' });
    const listHost = h('div');
    const refreshButton = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function currentStatus() {
      return state.adminClassStatus || '';
    }

    function setFilter(value) {
      state.adminClassStatus = value || '';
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

    async function draw() {
      state.adminClassSearch = search.value.trim();
      state.adminClassGrade = grade.value;
      state.adminClassSort = sort.value;
      D.setBusy(refreshButton, true);
      listHost.textContent = '';
      listHost.appendChild(loading('در حال بارگذاری کلاس‌ها…'));
      const query = buildClassParams({
        search: search.value,
        grade: grade.value,
        status: currentStatus(),
        sort: sort.value,
        page: page,
        pageSize: 20
      });
      const searchParams = new URLSearchParams();
      Object.keys(query).forEach((key) => searchParams.set(key, query[key]));
      let result;
      try {
        result = await env.client.get('/admin/classes?' + searchParams.toString());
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
      countBadge.textContent = U.faNum(Number(result && result.total) || 0) + ' کلاس';
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState(
          'کلاسی با این مشخصات پیدا نشد.',
          'جست‌وجو را تغییر دهید یا فیلتر پایه و وضعیت را بردارید.'
        ));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'کلاس',
            render: (row) => h('div', null,
              h('button', {
                type: 'button',
                class: 'link-button row-title',
                onclick: () => openDetail(env, host, row.id)
              }, h('span', { text: row.name })),
              h('span', { class: 'sub', text: [row.grade, row.subject].filter(Boolean).join(' · ') || 'بدون پایه' }))
          },
          {
            title: 'مدرسه / معلم',
            render: (row) => h('div', null,
              h('span', { text: row.workspace ? row.workspace.name : '—' }),
              row.teacher ? h('span', { class: 'sub', text: row.teacher.name }) : null)
          },
          {
            title: 'دانش‌آموزان',
            render: (row) => h('span', { class: 'mono', text: U.faNum(row.counts.active) + ' فعال / ' + U.faNum(row.counts.total) })
          },
          { title: 'در انتظار', render: (row) => (row.counts.pending ? D.badge(U.faNum(row.counts.pending), 'orange') : '—') },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = statusMeta(row.status);
              return D.badge(meta.label, meta.tone);
            }
          },
          {
            title: 'عملیات',
            render: (row) => D.button('جزئیات', {
              variant: 'ghost',
              small: true,
              icon: 'eye',
              onclick: () => openDetail(env, host, row.id)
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
    grade.addEventListener('change', resetAndDraw);
    sort.addEventListener('change', resetAndDraw);

    env.setView(host, [
      env.pageHead('کلاس‌ها', 'همهٔ کلاس‌های سامانه با معلم، مدرسه و تعداد واقعی دانش‌آموزان.', [refreshButton]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست کلاس‌ها' }), countBadge, grade, sort),
        h('div', { class: 'toolbar' },
          search,
          D.button('جست‌وجو', { variant: 'secondary', icon: 'search', onclick: resetAndDraw })
        ),
        chips,
        listHost)
    ]);
    return draw();
  }

  // ----------------------------------------------------------------- detail

  async function openDetail(env, host, classId) {
    env.setView(host, [loading('در حال بارگذاری کلاس…')]);
    let detail;
    try {
      detail = await env.client.get('/admin/classes/' + encodeURIComponent(classId));
    } catch (error) {
      env.setView(host, [
        D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: () => render(host, env) }),
        errorState(env, error, () => openDetail(env, host, classId))
      ]);
      return;
    }
    renderDetail(env, host, detail);
  }

  function renderDetail(env, host, detail) {
    const reload = () => openDetail(env, host, detail.id);
    const meta = statusMeta(detail.status);
    const counts = detail.counts || {};
    const issues = detail.issues || [];

    const actions = [];
    if (detail.status === 'active') {
      actions.push(D.button('بایگانی کلاس', {
        variant: 'ghost',
        icon: 'archive',
        onclick: () => changeStatus(env, detail, 'archived', reload)
      }));
    } else {
      actions.push(D.button('فعال‌سازی کلاس', {
        variant: 'secondary',
        icon: 'check',
        onclick: () => changeStatus(env, detail, 'active', reload)
      }));
    }

    env.setView(host, [
      h('div', { class: 'toolbar' },
        D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: () => render(host, env) }),
        D.badge(meta.label, meta.tone)
      ),
      env.pageHead(detail.name, [detail.grade, detail.subject].filter(Boolean).join(' · ') || 'بدون پایه و درس', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: reload })
      ].concat(actions)),
      h('div', { class: 'stat-grid' },
        D.statCard('دانش‌آموزان فعال', U.faNum(counts.active || 0), 'عضویت فعال', 'student', 'green'),
        D.statCard('غیرفعال', U.faNum(counts.inactive || 0), 'حساب خاموش', 'shield', 'gray'),
        D.statCard('در انتظار تأیید', U.faNum(counts.pending || 0), 'درخواست عضویت', 'clock', 'orange'),
        D.statCard('سوابق', U.faNum(counts.historical || 0), 'ردشده یا لغوشده', 'archive', 'violet')
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'مدرسه و معلم' })),
        h('dl', { class: 'kv' },
          kv('فضای کاری / مدرسه', detail.workspace ? detail.workspace.name : '—'),
          kv('وضعیت فضای کاری', detail.workspace ? detail.workspace.status : '—'),
          kv('معلم', detail.teacher ? detail.teacher.name : '—'),
          kv('ایمیل معلم', detail.teacher ? detail.teacher.email : '—', true),
          kv('تاریخ ایجاد', detail.createdAt ? U.formatDateTime(detail.createdAt) : '—')
        )
      ),
      issues.length
        ? h('div', { class: 'card' },
            h('div', { class: 'card-head' }, h('h3', { text: 'ناسازگاری‌های شناسایی‌شده' })),
            h('ul', { class: 'plain-list' }, issues.map((issue) => h('li', null, h('span', { text: issue.message })))))
        : null,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'دانش‌آموزان کلاس' })),
        detail.roster.length ? rosterTable(env, host, detail) : D.emptyState('این کلاس هنوز دانش‌آموزی ندارد.', 'دانش‌آموز از طریق کد دعوت معلم و با حساب خودش عضو می‌شود.')),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سوابق عضویت' })),
        detail.history.length ? historyTable(detail) : D.emptyState('سابقهٔ رد یا لغوی برای این کلاس ثبت نشده است.'))
    ]);
  }

  function kv(label, value, ltr) {
    return [
      h('dt', { text: label }),
      h('dd', ltr ? { dir: 'ltr', text: value } : { text: value })
    ];
  }

  function rosterTable(env, host, detail) {
    return D.dataTable({
      columns: [
        {
          title: 'دانش‌آموز',
          render: (row) => h('div', null,
            h('button', {
              type: 'button',
              class: 'link-button row-title',
              onclick: () => openStudent(env, host, row.student.id)
            }, h('span', { text: row.student.fullName })),
            h('span', { class: 'sub mono', dir: 'ltr', text: row.student.nationalCodeMasked || 'بدون کد ملی' }))
        },
        {
          title: 'وضعیت',
          render: (row) => {
            const meta = membershipMeta(row.status);
            return D.badge(meta.label, meta.tone);
          }
        },
        {
          title: 'تاریخ عضویت',
          render: (row) => h('div', null,
            row.createdAt ? h('span', { class: 'sub', text: 'ایجاد: ' + U.formatDateTime(row.createdAt) }) : null,
            row.approvedAt ? h('span', { class: 'sub', text: 'تأیید: ' + U.formatDateTime(row.approvedAt) }) : null)
        },
        {
          title: 'تصمیم / لغو',
          render: (row) => {
            const parts = [];
            if (row.decision && row.decision.at) parts.push('تصمیم: ' + U.formatDateTime(row.decision.at) + (row.decision.by ? ' — ' + row.decision.by : ''));
            if (row.revocation && row.revocation.at) parts.push('لغو: ' + U.formatDateTime(row.revocation.at) + (row.revocation.reason ? ' — ' + row.revocation.reason : ''));
            return parts.length ? h('span', { class: 'small muted', text: parts.join(' · ') }) : '—';
          }
        },
        {
          title: 'پرونده',
          render: (row) => D.button('مشاهده', {
            variant: 'ghost',
            small: true,
            icon: 'eye',
            onclick: () => openStudent(env, host, row.student.id)
          })
        }
      ],
      rows: detail.roster
    });
  }

  function historyTable(detail) {
    return D.dataTable({
      columns: [
        { title: 'دانش‌آموز', render: (row) => h('span', { class: 'row-title', text: row.student.fullName }) },
        {
          title: 'وضعیت',
          render: (row) => {
            const meta = membershipMeta(row.status);
            return D.badge(meta.label, meta.tone);
          }
        },
        {
          title: 'دلیل',
          render: (row) => (row.revocation && row.revocation.reason) || (row.decision && row.decision.reason) || '—'
        },
        {
          title: 'تاریخ',
          render: (row) => (row.revocation && row.revocation.at
            ? U.formatDateTime(row.revocation.at)
            : row.decision && row.decision.at
              ? U.formatDateTime(row.decision.at)
              : U.formatDateTime(row.createdAt))
        }
      ],
      rows: detail.history
    });
  }

  /** Reuses the student module's profile view for a roster row. */
  function openStudent(env, host, studentId) {
    if (CM.superAdminStudents && CM.superAdminStudents.openProfile) {
      CM.superAdminStudents.openProfile({
        client: env.client,
        state: env.state,
        setView: env.setView,
        pageHead: env.pageHead,
        errorBox: env.errorBox,
        infoBox: env.infoBox,
        withBusy: env.withBusy
      }, host, studentId);
    }
  }

  async function changeStatus(env, detail, next, reload) {
    const archiving = next === 'archived';
    const ok = await D.confirmDialog({
      title: archiving ? 'بایگانی کلاس' : 'فعال‌سازی کلاس',
      message: archiving
        ? 'کلاس «' + detail.name + '» بایگانی شود؟'
        : 'کلاس «' + detail.name + '» دوباره فعال شود؟',
      detail: archiving
        ? 'بایگانی فقط وقتی ممکن است که هیچ دانش‌آموز فعال یا غیرفعالی در کلاس نمانده باشد. داده‌های آموزشی حذف نمی‌شوند.'
        : 'کلاس به فهرست کلاس‌های فعال برمی‌گردد؛ دانش‌آموزان و سوابق دست‌نخورده می‌مانند.',
      danger: archiving,
      confirmText: archiving ? 'بایگانی' : 'فعال‌سازی'
    });
    if (!ok) return;
    await withReauth(env, 'class.status', archiving ? 'تأیید بایگانی کلاس' : 'تأیید فعال‌سازی کلاس', async (token) => {
      await env.client.post('/admin/classes/' + encodeURIComponent(detail.id) + '/status', { status: next }, { headers: { 'x-admin-reauth': token } });
      if (D.toast) D.toast(archiving ? 'کلاس بایگانی شد.' : 'کلاس فعال شد.', 'success');
      await reload();
    });
  }

  CM.superAdminClasses = {
    render: render,
    openDetail: openDetail,
    buildClassParams: buildClassParams,
    statusMeta: statusMeta,
    membershipMeta: membershipMeta,
    STATUS: STATUS,
    MEMBERSHIP: MEMBERSHIP,
    SORTS: SORTS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.superAdminClasses;
})(typeof window !== 'undefined' ? window : globalThis);
