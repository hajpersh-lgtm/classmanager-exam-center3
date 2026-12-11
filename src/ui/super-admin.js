/*
 * Server mode — super admin (platform owner) panel.
 *
 * Tabs: platform overview + shared-content moderation, teacher accounts
 * (registration requests, approval, suspension, reactivation, safe delete),
 * the whole question bank with owner information, and the student directory.
 *
 * This module only decides what the interface shows. Every operation is
 * authorised again by the API from the stored account, so tampering with a
 * browser flag changes nothing server-side.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const TABS = [
    { id: 'overview', label: 'نمای کلی' },
    { id: 'teachers', label: 'معلمان' },
    { id: 'questions', label: 'بانک سؤال' },
    { id: 'students', label: 'دانش‌آموزان' },
    { id: 'authEvents', label: 'رویدادهای امنیتی' }
  ];

  const TEACHER_STATUS = {
    pending: { label: 'در انتظار تأیید', tone: 'orange' },
    active: { label: 'فعال', tone: 'green' },
    suspended: { label: 'تعلیق‌شده', tone: 'red' },
    rejected: { label: 'ردشده', tone: 'red' },
    deleted: { label: 'حذف‌شده', tone: 'gray' }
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

  function me() {
    return state().session || {};
  }

  function shell() {
    return ctx().shellHeader('مدیر کل سامانه', 'مدیریت مرکزی ایکس درس');
  }

  function fail(error) {
    D.toast((error && error.message) || 'عملیات انجام نشد.', 'error');
  }

  function act(button, fn) {
    return ctx().withBusy(button, async () => {
      try {
        await fn();
      } catch (error) {
        fail(error);
      }
    });
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 90;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  // ------------------------------------------------------------------ shell

  async function render(tab) {
    state().adminTab = tab || state().adminTab || 'overview';
    const host = ctx().app();
    ctx().setView(host, [shell(), h('div', { class: 'page' }, h('div', { class: 'loading', text: 'در حال بارگذاری وضعیت سامانه…' }))]);
    const page = host.querySelector('.page');
    page.textContent = '';
    page.appendChild(
      h('div', { class: 'tabs', role: 'tablist' }, TABS.map((item) =>
        h('button', {
          type: 'button',
          class: 'tab' + (state().adminTab === item.id ? ' active' : ''),
          role: 'tab',
          'aria-selected': state().adminTab === item.id ? 'true' : 'false',
          onclick: () => render(item.id)
        }, h('span', { text: item.label }))
      ))
    );
    const body = h('div');
    page.appendChild(body);
    try {
      if (state().adminTab === 'teachers') return await renderTeachers(body);
      if (state().adminTab === 'questions') return await renderQuestions(body);
      if (state().adminTab === 'students') return await renderStudents(body);
      // The authentication log lives in its own module; the tab only routes.
      if (state().adminTab === 'authEvents') return await CM.superAdminAuthEvents.render(body);
      return await renderOverview(body);
    } catch (error) {
      ctx().setView(body, [ctx().errorBox((error && error.message) || 'بارگذاری این بخش ممکن نشد.')]);
    }
  }

  // --------------------------------------------------------------- overview

  /**
   * The operational dashboard lives in its own module; this tab only supplies
   * the navigation callback so a stat card or alert can open the matching tab.
   */
  async function renderOverview(page) {
    await CM.superAdminDashboard.render(page, {
      openTab: (tab, filter) => {
        if (tab === 'teachers' && filter) state().adminTeacherFilter = filter;
        return render(tab);
      }
    });
  }

  // ----------------------------------------------------------------- reauth

  /**
   * Asks for the current super-admin password and exchanges it for a
   * short-lived, operation-scoped confirmation token.
   */
  function askReauth(scope, title) {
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
            onclick: () => ctx().withBusy(null, async () => {
              errorHost.textContent = '';
              if (!password.value) {
                errorHost.appendChild(ctx().errorBox('گذرواژه را وارد کنید.'));
                return;
              }
              try {
                const grant = await client().post('/admin/reauth', { password: password.value, scope: scope });
                const token = grant && grant.token;
                // Resolve before closing: close() fires onClose, which would
                // otherwise settle the promise with null and skip the action.
                finish(token);
                m.close();
              } catch (error) {
                errorHost.appendChild(ctx().errorBox((error && error.message) || 'تأیید هویت انجام نشد.'));
              }
            })()
          })
        ]
      });
      D.append(m.body, [
        ctx().infoBox('تأیید فقط برای همین عملیات و چند دقیقه معتبر است و در گزارش مدیریتی ثبت می‌شود.'),
        D.field('گذرواژه فعلی مدیر کل', password),
        errorHost
      ]);
    });
  }

  async function withReauth(scope, title, run) {
    const token = await askReauth(scope, title);
    if (!token) return;
    try {
      await run(token);
    } catch (error) {
      if (error && error.code === 'REAUTH_REQUIRED') {
        D.toast('تأیید هویت منقضی شده است؛ دوباره تلاش کنید.', 'error');
      } else {
        fail(error);
      }
    }
  }

  /** Downloads a CSV the API generated and triggers the browser save dialog. */
  async function downloadCsv(path, filename) {
    const result = await client().download(path);
    const url = root.URL.createObjectURL(result.blob);
    const link = h('a', { href: url, download: result.filename || filename || 'export.csv', style: { display: 'none' } });
    root.document.body.appendChild(link);
    link.click();
    root.document.body.removeChild(link);
    setTimeout(() => root.URL.revokeObjectURL(url), 1000);
  }

  // --------------------------------------------------------------- teachers

  const TEACHER_SORT = [
    { value: 'createdAt:desc', label: 'جدیدترین' },
    { value: 'name:asc', label: 'نام (الفبا)' },
    { value: 'status:asc', label: 'وضعیت' },
    { value: 'lastLoginAt:desc', label: 'آخرین ورود' }
  ];

  async function renderTeachers(body) {
    const filter = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(TEACHER_STATUS).map((key) => ({ value: key, label: TEACHER_STATUS[key].label }))),
      state().adminTeacherFilter || ''
    );
    const sort = D.select(TEACHER_SORT, state().adminTeacherSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const host = h('div');
    let page = 1;

    async function draw() {
      state().adminTeacherFilter = filter.value;
      state().adminTeacherSort = sort.value;
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری معلمان…' }));
      const params = new URLSearchParams();
      if (filter.value) params.set('status', filter.value);
      const parts = sort.value.split(':');
      params.set('sort', parts[0]);
      params.set('order', parts[1]);
      params.set('page', String(page));
      params.set('pageSize', '20');
      const result = await client().get('/admin/teachers?' + params.toString());
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' معلم';
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('معلمی با این وضعیت پیدا نشد.', 'درخواست‌های ثبت‌نام معلمان جدید اینجا نمایش داده می‌شوند.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          {
            title: 'معلم',
            render: (row) => h('div', null, h('span', { class: 'row-title', text: row.name }), h('span', { class: 'sub', text: row.email }))
          },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = TEACHER_STATUS[row.status] || { label: row.status, tone: 'gray' };
              return h('div', { class: 'inline' },
                D.badge(meta.label, meta.tone),
                row.status === 'rejected' && row.rejectionReason ? h('span', { class: 'small muted', text: row.rejectionReason }) : null
              );
            }
          },
          {
            title: 'فضای کاری',
            render: (row) => row.workspace
              ? h('div', null,
                  h('span', { text: row.workspace.name }),
                  h('span', { class: 'sub', text: 'کلاس‌ها ' + U.faNum(row.counts.classes) + ' · دانش‌آموزان ' + U.faNum(row.counts.students) }))
              : '—'
          },
          { title: 'تاریخ ثبت', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
          { title: 'آخرین ورود', render: (row) => (row.lastLoginAt ? U.formatDateTime(row.lastLoginAt) : '—') },
          { title: 'عملیات', render: (row) => teacherActions(row, draw) }
        ],
        rows
      }));
      if ((result.totalPages || 1) > 1) {
        host.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
          onChange: (next) => {
            page = next;
            draw().catch(fail);
          }
        }));
      }
    }

    filter.addEventListener('change', () => {
      page = 1;
      draw().catch(fail);
    });
    sort.addEventListener('change', () => {
      page = 1;
      draw().catch(fail);
    });
    ctx().setView(body, [
      ctx().pageHead('معلمان', 'درخواست‌های ثبت‌نام را تأیید یا رد کنید و وضعیت هر معلم را مدیریت کنید.', [
        D.button('خروجی CSV', {
          variant: 'ghost',
          icon: 'download',
          onclick: () => ctx().withBusy(null, async () => {
            try {
              await downloadCsv('/admin/export/teachers.csv' + (filter.value ? '?status=' + encodeURIComponent(filter.value) : ''), 'teachers.csv');
            } catch (error) {
              fail(error);
            }
          })()
        }),
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست معلمان' }), countBadge, filter, sort),
        host)
    ]);
    await draw();
  }

  function teacherActions(row, reload) {
    const wrap = h('div', { class: 'inline' });
    if (row.status === 'pending') {
      wrap.appendChild(D.button('تأیید', {
        variant: 'secondary',
        small: true,
        icon: 'check',
        onclick: act(null, async () => {
          await client().post('/admin/teachers/' + row.id + '/approve');
          D.toast('حساب معلم تأیید شد.', 'success');
          await reload();
        })
      }));
      wrap.appendChild(D.button('رد', { variant: 'ghost', small: true, icon: 'x', onclick: () => openReject(row, reload) }));
    }
    if (row.status === 'active') {
      wrap.appendChild(D.button('تعلیق', {
        variant: 'ghost',
        small: true,
        onclick: () => withReauth('teacher.suspend', 'تأیید تعلیق معلم', async (token) => {
          await client().post('/admin/teachers/' + row.id + '/suspend', {}, { headers: { 'x-admin-reauth': token } });
          D.toast('حساب معلم تعلیق شد و نشست‌هایش بسته شد.', 'success');
          await reload();
        })
      }));
    }
    if (row.status === 'active' || row.status === 'suspended') {
      wrap.appendChild(D.button('بازیابی گذرواژه', {
        variant: 'ghost',
        small: true,
        icon: 'lock',
        onclick: () => recoverTeacher(row, reload)
      }));
    }
    if (row.status === 'suspended' || row.status === 'rejected') {
      wrap.appendChild(D.button('فعال‌سازی', {
        variant: 'secondary',
        small: true,
        onclick: act(null, async () => {
          await client().post('/admin/teachers/' + row.id + '/reactivate');
          D.toast('حساب معلم فعال شد.', 'success');
          await reload();
        })
      }));
    }
    if (row.status !== 'deleted') {
      wrap.appendChild(D.button('حذف', { variant: 'ghost', small: true, onclick: () => removeTeacher(row, reload) }));
    }
    return wrap;
  }

  function openReject(row, reload) {
    const reason = D.textarea({ rows: 3, placeholder: 'دلیل رد درخواست (برای معلم نمایش داده می‌شود)' });
    const m = D.modal({
      title: 'رد درخواست معلم',
      subtitle: row.name + ' — ' + row.email,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('رد درخواست', {
          onclick: act(null, async () => {
            await client().post('/admin/teachers/' + row.id + '/reject', { reason: reason.value.trim() });
            m.close();
            D.toast('درخواست معلم رد شد.', 'success');
            await reload();
          })
        })
      ]
    });
    D.append(m.body, [
      ctx().infoBox('رد درخواست، دسترسی معلم را می‌بندد و نشست‌های بازش را باطل می‌کند. سوابق آموزشی پاک نمی‌شوند.'),
      D.field('دلیل (اختیاری)', reason)
    ]);
  }

  async function removeTeacher(row, reload) {
    const ok = await D.confirmDialog({
      title: 'حذف امن حساب معلم',
      message: 'حساب «' + row.name + '» حذف شود؟',
      detail: 'حساب غیرفعال و فضای کاریش بایگانی می‌شود، اما کلاس‌ها، دانش‌آموزان، آزمون‌ها، پاسخ‌برگ‌ها، نمرات و بازی‌ها حفظ می‌شوند.',
      danger: true,
      confirmText: 'حذف امن'
    });
    if (!ok) return;
    await withReauth('teacher.delete', 'تأیید حذف امن معلم', async (token) => {
      await client().del('/admin/teachers/' + row.id, { headers: { 'x-admin-reauth': token } });
      D.toast('حساب معلم حذف شد؛ داده آموزشی حفظ شد.', 'success');
      await reload();
    });
  }

  // ------------------------------------------------------ teacher recovery

  /** Clipboard copy with a visible fallback when the browser refuses. */
  function copyText(text, done) {
    if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
      root.navigator.clipboard.writeText(text).then(done, () => {
        D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error');
      });
      return;
    }
    D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error');
  }

  /**
   * Password recovery for a teacher who lost their password: a confirmation,
   * the super admin's scoped re-authentication, then the one-time token.
   */
  async function recoverTeacher(row, reload) {
    const ok = await D.confirmDialog({
      title: 'ساخت کد بازیابی گذرواژه',
      message: 'برای «' + row.name + '» یک کد بازیابی یکبارمصرف ساخته شود؟',
      detail:
        'کد تا ۳۰ دقیقه اعتبار دارد و فقط یکبار قابل استفاده است. معلم با آن گذرواژه تازه انتخاب می‌کند و همهٔ نشست‌های بازش بسته می‌شود.',
      confirmText: 'ساخت کد بازیابی'
    });
    if (!ok) return;
    await withReauth('teacher.recovery', 'تأیید ساخت کد بازیابی', async (token) => {
      const result = await client().post('/admin/teachers/' + row.id + '/recovery', {}, { headers: { 'x-admin-reauth': token } });
      showRecoveryToken(row, result);
      await reload();
    });
  }

  /**
   * Shows the plaintext token exactly once. It lives only in this dialog's
   * closure and is wiped when the dialog closes — it is never written to page
   * state, so closing or navigating away discards it for good.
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
        // The token must not survive in the DOM after the dialog is dismissed.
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
        D.button('کپی', { variant: 'ghost', small: true, icon: 'copy', onclick: () => copyText(code, () => D.toast('کد بازیابی کپی شد.', 'success')) })
      ), 'یکبارمصرف و تا ۳۰ دقیقه معتبر است.'),
      D.field('نشانی صفحه بازیابی', h('div', { class: 'inline' },
        linkField,
        D.button('کپی', { variant: 'ghost', small: true, icon: 'copy', onclick: () => copyText(link, () => D.toast('نشانی بازیابی کپی شد.', 'success')) })
      ), 'معلم با این نشانی صفحهٔ ساخت گذرواژهٔ تازه را باز می‌کند.'),
      result && result.expiresAt
        ? h('p', { class: 'small muted', text: 'اعتبار تا ' + U.formatDateTime(result.expiresAt) })
        : null
    ]);
  }

  // -------------------------------------------------------------- questions

  const QUESTION_SORT = [
    { value: 'updatedAt:desc', label: 'آخرین تغییر' },
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'reportCount:desc', label: 'بیشترین گزارش' }
  ];

  async function renderQuestions(body) {
    const search = D.input({ placeholder: 'جست‌وجو در متن سؤال' });
    const visibility = D.select([
      { value: '', label: 'همه مالکیت‌ها' },
      { value: 'private', label: 'شخصی' },
      { value: 'shared', label: 'اشتراکی' }
    ], state().adminQuestionVisibility || '');
    const status = D.select([
      { value: 'active', label: 'فعال' },
      { value: 'archived', label: 'بایگانی‌شده' },
      { value: 'all', label: 'همه' }
    ], state().adminQuestionStatus || 'active');
    const sort = D.select(QUESTION_SORT, state().adminQuestionSort || 'updatedAt:desc');
    const countBadge = D.badge('—', 'violet');
    const host = h('div');
    let page = 1;

    async function draw() {
      state().adminQuestionVisibility = visibility.value;
      state().adminQuestionStatus = status.value;
      state().adminQuestionSort = sort.value;
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک سؤال…' }));
      const params = new URLSearchParams();
      params.set('status', status.value);
      if (visibility.value) params.set('visibility', visibility.value);
      if (search.value.trim()) params.set('q', search.value.trim());
      const parts = sort.value.split(':');
      params.set('sort', parts[0]);
      params.set('order', parts[1]);
      params.set('page', String(page));
      params.set('pageSize', '20');
      const result = await client().get('/admin/questions?' + params.toString());
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' سؤال';
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('سؤالی با این فیلتر پیدا نشد.', 'همه سؤال‌های شخصی و اشتراکی معلمان اینجا نمایش داده می‌شوند.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          {
            title: 'متن سؤال',
            render: (row) => h('div', null,
              h('span', { class: 'row-title', text: snippet(row.text, 80) }),
              h('span', { class: 'sub', text: (row.subject || 'بدون درس') + ' · ' + U.faNum(row.points) + ' نمره' }))
          },
          { title: 'نوع', render: (row) => D.badge(row.type || '—', 'gray') },
          {
            title: 'مالک',
            render: (row) => row.owner
              ? h('div', null,
                  h('span', { text: row.owner.teacherName || row.owner.workspaceName || '—' }),
                  h('span', { class: 'sub', text: row.owner.workspaceName || '' }))
              : '—'
          },
          {
            title: 'وضعیت',
            render: (row) => h('div', { class: 'inline' },
              row.status === 'archived' ? D.badge('بایگانی', 'gray') : null,
              row.visibility === 'shared' ? D.badge('اشتراکی', 'green') : D.badge('شخصی', 'gray'),
              row.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : null)
          },
          { title: 'آخرین تغییر', render: (row) => (row.updatedAt ? U.formatDateTime(row.updatedAt) : '—') },
          { title: 'عملیات', render: (row) => questionActions(row, draw) }
        ],
        rows
      }));
      if ((result.totalPages || 1) > 1) {
        host.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
          onChange: (next) => {
            page = next;
            draw().catch(fail);
          }
        }));
      }
    }

    filterEvents([visibility, status, sort], () => {
      page = 1;
      draw().catch(fail);
    });
    search.addEventListener('change', () => {
      page = 1;
      draw().catch(fail);
    });
    ctx().setView(body, [
      ctx().pageHead('بانک سؤال', 'همه سؤال‌های شخصی و اشتراکی معلمان؛ هر تغییر با ردپای مدیریتی ثبت می‌شود.', [
        D.button('خروجی CSV', {
          variant: 'ghost',
          icon: 'download',
          onclick: () => ctx().withBusy(null, async () => {
            try {
              const params = new URLSearchParams();
              params.set('status', status.value);
              if (visibility.value) params.set('visibility', visibility.value);
              if (search.value.trim()) params.set('q', search.value.trim());
              await downloadCsv('/admin/export/questions.csv?' + params.toString(), 'questions.csv');
            } catch (error) {
              fail(error);
            }
          })()
        }),
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال‌ها' }), countBadge, visibility, status, sort),
        h('div', { class: 'toolbar' }, search),
        host)
    ]);
    await draw();
  }

  function filterEvents(controls, handler) {
    controls.forEach((control) => control.addEventListener('change', handler));
  }

  function questionActions(row, reload) {
    const wrap = h('div', { class: 'inline' });
    wrap.appendChild(D.button('نمایش', { variant: 'ghost', small: true, onclick: () => openQuestionDetail(row) }));
    if (row.status !== 'archived') {
      wrap.appendChild(D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openQuestionEdit(row, reload) }));
      wrap.appendChild(
        row.visibility === 'shared'
          ? D.button('خروج از اشتراکی', {
              variant: 'ghost',
              small: true,
              onclick: act(null, async () => {
                await client().post('/admin/questions/' + row.id + '/unshare');
                D.toast('سؤال از بانک اشتراکی خارج شد.', 'success');
                await reload();
              })
            })
          : D.button('انتشار در اشتراکی', {
              variant: 'secondary',
              small: true,
              onclick: act(null, async () => {
                await client().post('/admin/questions/' + row.id + '/share');
                D.toast('سؤال در بانک اشتراکی منتشر شد.', 'success');
                await reload();
              })
            })
      );
      wrap.appendChild(D.button('انتقال مالکیت', { variant: 'ghost', small: true, onclick: () => openOwnerTransfer(row, reload) }));
    }
    if (row.status !== 'archived') {
      wrap.appendChild(D.button('بایگانی', {
        variant: 'ghost',
        small: true,
        onclick: async () => {
          const ok = await D.confirmDialog({
            title: 'بایگانی سؤال',
            message: 'این سؤال بایگانی شود؟',
            detail: 'آزمون‌های منتشرشده، پاسخ‌برگ‌ها و نمرات قبلی تغییر نمی‌کنند؛ فقط سؤال از بانک فعال خارج می‌شود.',
            danger: true,
            confirmText: 'بایگانی'
          });
          if (!ok) return;
          try {
            await client().del('/admin/questions/' + row.id);
            D.toast('سؤال بایگانی شد.', 'success');
            await reload();
          } catch (error) {
            fail(error);
          }
        }
      }));
    }
    return wrap;
  }

  function openQuestionDetail(row) {
    const m = D.modal({ title: 'جزئیات سؤال', subtitle: row.owner ? (row.owner.teacherName || '') + ' — ' + (row.owner.workspaceName || '') : '', wide: true, footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })] });
    const rows = [
      ['متن', row.text || '—'],
      ['نوع', row.type || '—'],
      ['درس', row.subject || '—'],
      ['پایه', row.grade || '—'],
      ['نمره', U.faNum(row.points)],
      ['مالکیت', row.visibility === 'shared' ? 'اشتراکی' : 'شخصی'],
      ['وضعیت انتشار', row.publishStatus || '—'],
      ['نسخه بانک', U.faNum(row.bankVersion || 1)]
    ];
    if (Array.isArray(row.options) && row.options.length) {
      rows.push(['گزینه‌ها', row.options.map((option, index) => U.faNum(index + 1) + ') ' + option).join(' | ')]);
    }
    if (row.explanation) rows.push(['توضیح', row.explanation]);
    D.append(m.body, rows.map((pair) => h('div', { class: 'field-row' }, h('span', { class: 'field-label', text: pair[0] }), h('span', { text: pair[1] }))));
  }

  function openQuestionEdit(row, reload) {
    const text = D.textarea({ rows: 3, value: row.text || '' });
    const points = D.input({ type: 'number', min: '0', step: '0.25', value: String(row.points == null ? 1 : row.points), dir: 'ltr' });
    const explanation = D.textarea({ rows: 2, value: row.explanation || '' });
    const editableOptions = row.type === 'mcq' || row.type === 'multi';
    const options = editableOptions ? D.textarea({ rows: 4, value: (row.options || []).join('\n') }) : null;
    const correct = editableOptions
      ? D.input({ value: row.type === 'mcq' ? String(row.correct == null ? 0 : row.correct) : (row.correctIndexes || []).join(', '), dir: 'ltr' })
      : null;
    const m = D.modal({
      title: 'ویرایش سؤال',
      subtitle: 'تغییر با نام مدیر کل در ردپای مدیریتی ثبت می‌شود؛ آزمون‌های منتشرشده دست‌نخورده می‌مانند.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ذخیره تغییرات', {
          onclick: act(null, async () => {
            if (!text.value.trim()) {
              D.toast('متن سؤال را وارد کنید.', 'error');
              return;
            }
            const payload = { text: text.value.trim(), points: Number(points.value) || 0, explanation: explanation.value.trim() };
            if (editableOptions) {
              payload.options = String(options.value || '').split('\n').map((line) => line.trim()).filter(Boolean);
              if (row.type === 'mcq') payload.correct = Number(correct.value) || 0;
              else payload.correctIndexes = String(correct.value || '').split(',').map((value) => Number(value.trim())).filter((value) => !Number.isNaN(value));
            }
            await client().patch('/admin/questions/' + row.id, payload);
            m.close();
            D.toast('سؤال ویرایش شد.', 'success');
            await reload();
          })
        })
      ]
    });
    D.append(m.body, [
      D.field('متن سؤال *', text),
      h('div', { class: 'form-grid' }, D.field('نمره', points)),
      editableOptions ? D.field('گزینه‌ها (هر خط یک گزینه)', options) : null,
      editableOptions ? D.field(row.type === 'mcq' ? 'شماره گزینه صحیح (از صفر)' : 'شماره گزینه‌های صحیح (با کاما)', correct) : null,
      D.field('توضیح پاسخ', explanation)
    ].filter(Boolean));
  }

  function openOwnerTransfer(row, reload) {
    const host = h('div', { class: 'loading', text: 'در حال بارگذاری فضای کاری‌ها…' });
    const m = D.modal({ title: 'انتقال مالکیت سؤال', subtitle: snippet(row.text, 70), footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() })] });
    m.body.appendChild(host);
    client().get('/admin/teachers?pageSize=100').then((result) => {
      const teachers = (result && result.items) || [];
      const options = teachers
        .filter((teacher) => teacher.workspace && teacher.status !== 'deleted')
        .map((teacher) => ({ value: teacher.workspace.id, label: teacher.name + ' — ' + teacher.workspace.name }));
      if (!options.length) {
        ctx().setView(host, [D.emptyState('فضای کاری فعالی برای انتقال وجود ندارد.')]);
        return;
      }
      const select = D.select(options, row.workspaceId);
      m.footer.appendChild(D.button('انتقال', {
        variant: 'secondary',
        onclick: act(null, async () => {
          await client().post('/admin/questions/' + row.id + '/owner', { workspaceId: select.value });
          m.close();
          D.toast('مالکیت سؤال منتقل شد.', 'success');
          await reload();
        })
      }));
      ctx().setView(host, [
        ctx().infoBox('سؤال به بانک معلم انتخاب‌شده منتقل می‌شود؛ آزمون‌های منتشرشده و سوابق قبلی تغییر نمی‌کنند.'),
        D.field('فضای کاری مقصد', select)
      ]);
    }).catch((error) => ctx().setView(host, [ctx().errorBox(error.message || 'بارگذاری ممکن نشد.')]));
  }

  // --------------------------------------------------------------- students

  const STUDENT_SORT = [
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'fullName:asc', label: 'نام (الفبا)' },
    { value: 'lastLoginAt:desc', label: 'آخرین ورود' }
  ];

  async function renderStudents(body) {
    const search = D.input({ placeholder: 'نام یا کد ملی ۱۰ رقمی' });
    const status = D.select([
      { value: '', label: 'همه وضعیت‌ها' },
      { value: 'active', label: 'فعال' },
      { value: 'inactive', label: 'غیرفعال' }
    ], state().adminStudentStatus || '');
    const sort = D.select(STUDENT_SORT, state().adminStudentSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const host = h('div');
    let page = 1;

    function buildParams() {
      const params = new URLSearchParams();
      if (search.value.trim()) params.set('q', search.value.trim());
      if (status.value) params.set('status', status.value);
      const parts = sort.value.split(':');
      params.set('sort', parts[0]);
      params.set('order', parts[1]);
      params.set('page', String(page));
      params.set('pageSize', '20');
      return params;
    }

    async function draw() {
      state().adminStudentStatus = status.value;
      state().adminStudentSort = sort.value;
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری دانش‌آموزان…' }));
      const result = await client().get('/admin/students?' + buildParams().toString());
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' دانش‌آموز';
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('دانش‌آموزی پیدا نشد.', 'جست‌وجو با نام یا کد ملی انجام می‌شود؛ کد ملی همیشه ماسک‌شده نمایش داده می‌شود.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          { title: 'نام', render: (row) => h('span', { class: 'row-title', text: row.fullName }) },
          { title: 'کد ملی', render: (row) => h('span', { class: 'mono', text: row.nationalCodeMasked || 'ثبت‌نشده' }) },
          { title: 'وضعیت', render: (row) => D.badge(row.status === 'active' ? 'فعال' : 'غیرفعال', row.status === 'active' ? 'green' : 'gray') },
          { title: 'عضویت‌ها', render: (row) => U.faNum(row.enrollmentCount || 0) + ' فضای کاری' },
          { title: 'آخرین ورود', render: (row) => (row.lastLoginAt ? U.formatDateTime(row.lastLoginAt) : '—') }
        ],
        rows
      }));
      if ((result.totalPages || 1) > 1) {
        host.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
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
    filterEvents([status, sort], () => {
      page = 1;
      draw().catch(fail);
    });
    ctx().setView(body, [
      ctx().pageHead('دانش‌آموزان', 'هویت سراسری دانش‌آموزان؛ کد ملی هرگز به‌صورت کامل نمایش داده نمی‌شود.', [
        D.button('خروجی CSV', {
          variant: 'ghost',
          icon: 'download',
          onclick: () => ctx().withBusy(null, async () => {
            try {
              const params = new URLSearchParams();
              if (search.value.trim()) params.set('q', search.value.trim());
              if (status.value) params.set('status', status.value);
              await downloadCsv('/admin/export/students.csv' + (params.toString() ? '?' + params.toString() : ''), 'students.csv');
            } catch (error) {
              fail(error);
            }
          })()
        }),
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' }), countBadge, status, sort),
        h('div', { class: 'toolbar' }, search),
        host)
    ]);
    await draw();
  }

  // ------------------------------------------------------- forced password

  /** Forced first sign-in: replace the bootstrap password before using the role. */
  function renderPasswordChange() {
    const current = D.input({ type: 'password', autocomplete: 'current-password' });
    const next = D.input({ type: 'password', autocomplete: 'new-password' });
    const confirm = D.input({ type: 'password', autocomplete: 'new-password' });
    const errorHost = h('div');
    const button = D.button('ثبت گذرواژه جدید', { type: 'submit' });

    const form = h('form', {
      class: 'form-grid',
      onsubmit: async (event) => {
        event.preventDefault();
        errorHost.textContent = '';
        if (!current.value || !next.value) {
          errorHost.appendChild(ctx().errorBox('گذرواژه فعلی و گذرواژه جدید را وارد کنید.'));
          return;
        }
        if (next.value !== confirm.value) {
          errorHost.appendChild(ctx().errorBox('تکرار گذرواژه جدید مطابقت ندارد.'));
          return;
        }
        D.setBusy(button, true);
        try {
          await client().post('/auth/password', { currentPassword: current.value, newPassword: next.value });
          const fresh = await client().get('/auth/me');
          D.toast('گذرواژه مدیر کل تغییر کرد.', 'success');
          await ctx().enterSession(fresh);
        } catch (error) {
          errorHost.appendChild(ctx().errorBox((error && error.message) || 'تغییر گذرواژه انجام نشد.'));
        } finally {
          D.setBusy(button, false);
        }
      }
    },
      ctx().infoBox('برای امنیت حساب، گذرواژه اولیه مدیر کل باید در نخستین ورود تغییر کند.'),
      D.field('گذرواژه فعلی', D.passwordToggle(current)),
      D.field('گذرواژه جدید', D.passwordToggle(next), 'حداقل ۱۲ نویسه'),
      D.field('تکرار گذرواژه جدید', D.passwordToggle(confirm)),
      errorHost,
      h('div', { class: 'btn-row' }, button, D.button('خروج', { variant: 'ghost', onclick: () => ctx().logout() }))
    );

    ctx().setView(ctx().app(), h('div', { class: 'auth-screen' },
      h('div', { class: 'card auth-card' },
        h('div', { class: 'card-head' },
          h('h1', { text: 'تعیین گذرواژه مدیر کل' }),
          h('p', { class: 'muted', text: 'حساب شما با گذرواژه اولیه ساخته شده است؛ پیش از ورود به مدیریت، آن را تغییر دهید.' })
        ),
        form
      )
    ));
  }

  CM.superAdmin = { render: render, renderPasswordChange: renderPasswordChange };
})(typeof window !== 'undefined' ? window : globalThis);
