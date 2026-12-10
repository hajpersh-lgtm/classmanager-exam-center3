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
    { id: 'duplicates', label: 'محتوای تکراری' },
    { id: 'students', label: 'دانش‌آموزان' }
  ];

  const DUPLICATE_KINDS = { question: 'سؤال', exam: 'آزمون', game: 'بازی' };

  const DUPLICATE_STATUS = {
    reported: { label: 'در انتظار بازبینی', tone: 'orange' },
    auto_removed: { label: 'خارج‌شده از بانک', tone: 'red' },
    dismissed: { label: 'تأییدشده', tone: 'gray' }
  };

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
      if (state().adminTab === 'duplicates') return await renderDuplicates(body);
      if (state().adminTab === 'students') return await renderStudents(body);
      return await renderOverview(body);
    } catch (error) {
      ctx().setView(body, [ctx().errorBox((error && error.message) || 'بارگذاری این بخش ممکن نشد.')]);
    }
  }

  // --------------------------------------------------------------- overview

  async function renderOverview(page) {
    const overview = await client().get('/admin/overview');
    const user = overview.user || me().user || {};
    const stats = overview.stats || {};
    const moderationHost = h('div', { class: 'card' }, h('div', { class: 'loading', text: 'در حال بارگذاری گزارش‌ها…' }));

    ctx().setView(page, [
      ctx().pageHead('وضعیت مدیر کل', 'حساب شما مالک سطح مدیریتی کل سامانه ایکس درس است؛ نقش از سرور خوانده می‌شود.'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'هویت و نقش' }), D.badge('مدیر کل سامانه', 'violet')),
        h('div', { class: 'admin-identity' },
          h('div', null, h('strong', { text: user.name || 'مدیر کل' }), h('div', { class: 'muted small', text: user.email || '' })),
          h('div', { class: 'inline' },
            D.badge(user.status === 'active' ? 'حساب فعال' : user.status || '—', user.status === 'active' ? 'green' : 'red'),
            D.badge('مستقل از فضای کاری', 'orange')
          )
        ),
        h('p', { class: 'muted small', text: 'نقش مدیر کل از حساب ذخیره‌شده در سرور خوانده می‌شود و با عضویت در فضای کاری یا مقدارهای ارسالی مرورگر تغییر نمی‌کند.' })
      ),
      h('div', { class: 'stat-grid' },
        D.statCard('معلمان', U.faNum(stats.teachers == null ? 0 : stats.teachers), 'حساب‌های معلم', 'users'),
        D.statCard('در انتظار تأیید', U.faNum(stats.pendingTeachers == null ? 0 : stats.pendingTeachers), 'درخواست ثبت‌نام معلم', 'clock', 'orange'),
        D.statCard('دانش‌آموزان', U.faNum(stats.students == null ? 0 : stats.students), 'هویت‌های سراسری', 'student'),
        D.statCard('فضاهای کاری', U.faNum(stats.workspaces == null ? 0 : stats.workspaces), 'مدارس و فضای معلمان', 'school', 'violet'),
        D.statCard('سؤال اشتراکی', U.faNum(stats.sharedQuestions == null ? 0 : stats.sharedQuestions), 'منتشرشده در بانک مشترک', 'bank'),
        D.statCard('گزارش باز', U.faNum(stats.pendingReports == null ? 0 : stats.pendingReports), 'در انتظار بازبینی', 'warning', 'orange')
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'مجوزهای مدیریتی' }), D.badge(U.faNum((overview.permissions || []).length) + ' مجوز', 'violet')),
        h('p', { class: 'muted small', text: 'این مجوزها در سرور تعیین می‌شوند. مخفی‌کردن دکمه در مرورگر جای کنترل دسترسی را نمی‌گیرد.' }),
        permissionList(overview)
      ),
      moderationHost
    ]);

    await loadModeration(moderationHost);
  }

  function permissionList(overview) {
    const labels = overview.permissionLabels || CM.admin.PERMISSION_LABELS;
    const list = h('ul', { class: 'admin-permissions' });
    (overview.permissions || []).forEach((permission) => {
      list.appendChild(h('li', null, D.icon('check', 16), h('span', { text: labels[permission] || permission })));
    });
    return list;
  }

  async function loadModeration(host) {
    try {
      const reports = await client().get('/questions/reports');
      if (!reports.length) {
        ctx().setView(host, [
          h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' }), D.badge('مدیر کل', 'violet')),
          D.emptyState('گزارشی در انتظار بازبینی نیست.', 'گزارش‌های جدید معلمان اینجا نمایش داده می‌شوند.')
        ]);
        return;
      }
      const list = h('div', { class: 'admin-report-list' });
      reports.forEach((report) => list.appendChild(reportCard(report, host)));
      ctx().setView(host, [
        h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' }), D.badge(U.faNum(reports.length) + ' گزارش', 'orange')),
        list
      ]);
    } catch (error) {
      ctx().setView(host, [
        h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' })),
        ctx().errorBox((error && error.message) || 'بارگذاری گزارش‌ها ممکن نشد.')
      ]);
    }
  }

  function reportCard(report, host) {
    const question = report.question || {};
    return h('article', { class: 'admin-report' },
      h('div', { class: 'admin-report-head' },
        h('strong', { text: snippet(question.text || 'سؤال حذف‌شده', 160) }),
        report.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : D.badge('منتشرشده', 'green')
      ),
      h('div', { class: 'chip-row' },
        D.badge('دلیل: ' + (report.reason || '—'), 'orange'),
        question.subject ? h('span', { class: 'chip', text: question.subject }) : null,
        question.grade ? h('span', { class: 'chip', text: 'پایه ' + question.grade }) : null
      ),
      report.note ? h('p', { class: 'muted small', text: report.note }) : null,
      h('div', { class: 'btn-row' },
        D.button('رد سؤال', {
          variant: 'ghost',
          small: true,
          icon: 'x',
          onclick: act(null, async () => {
            await client().post('/questions/' + report.questionId + '/moderate', { action: 'reject', note: report.note || 'ردشده پس از بازبینی' });
            D.toast('سؤال از بانک اشتراکی خارج شد.', 'success');
            await loadModeration(host);
          })
        }),
        D.button('بازگرداندن', {
          variant: 'secondary',
          small: true,
          icon: 'check',
          onclick: act(null, async () => {
            await client().post('/questions/' + report.questionId + '/moderate', { action: 'restore' });
            D.toast('سؤال تأیید و منتشر شد.', 'success');
            await loadModeration(host);
          })
        })
      )
    );
  }

  // --------------------------------------------------------------- teachers

  async function renderTeachers(body) {
    const filter = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(TEACHER_STATUS).map((key) => ({ value: key, label: TEACHER_STATUS[key].label }))),
      state().adminTeacherFilter || ''
    );
    const countBadge = D.badge('—', 'violet');
    const host = h('div');

    async function draw() {
      state().adminTeacherFilter = filter.value;
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری معلمان…' }));
      const rows = await client().get('/admin/teachers' + (filter.value ? '?status=' + encodeURIComponent(filter.value) : ''));
      countBadge.textContent = U.faNum(rows.length) + ' معلم';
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
          { title: 'عملیات', render: (row) => teacherActions(row, draw) }
        ],
        rows
      }));
    }

    filter.addEventListener('change', () => draw().catch(fail));
    ctx().setView(body, [
      ctx().pageHead('معلمان', 'درخواست‌های ثبت‌نام را تأیید یا رد کنید و وضعیت هر معلم را مدیریت کنید.', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست معلمان' }), countBadge, filter),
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
        onclick: act(null, async () => {
          await client().post('/admin/teachers/' + row.id + '/suspend');
          D.toast('حساب معلم تعلیق شد و نشست‌هایش بسته شد.', 'success');
          await reload();
        })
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
    try {
      await client().del('/admin/teachers/' + row.id);
      D.toast('حساب معلم حذف شد؛ داده آموزشی حفظ شد.', 'success');
      await reload();
    } catch (error) {
      fail(error);
    }
  }

  // -------------------------------------------------------------- questions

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
    const countBadge = D.badge('—', 'violet');
    const host = h('div');

    async function draw() {
      state().adminQuestionVisibility = visibility.value;
      state().adminQuestionStatus = status.value;
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک سؤال…' }));
      const params = new URLSearchParams();
      params.set('status', status.value);
      if (visibility.value) params.set('visibility', visibility.value);
      if (search.value.trim()) params.set('q', search.value.trim());
      const rows = await client().get('/admin/questions?' + params.toString());
      countBadge.textContent = U.faNum(rows.length) + ' سؤال';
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
    }

    filterEvents([visibility, status], () => draw().catch(fail));
    search.addEventListener('change', () => draw().catch(fail));
    ctx().setView(body, [
      ctx().pageHead('بانک سؤال', 'همه سؤال‌های شخصی و اشتراکی معلمان؛ هر تغییر با ردپای مدیریتی ثبت می‌شود.', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال‌ها' }), countBadge, visibility, status),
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
    client().get('/admin/teachers').then((teachers) => {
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

  async function renderStudents(body) {
    const search = D.input({ placeholder: 'نام یا کد ملی ۱۰ رقمی' });
    const countBadge = D.badge('—', 'violet');
    const host = h('div');

    async function draw() {
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری دانش‌آموزان…' }));
      const params = new URLSearchParams();
      if (search.value.trim()) params.set('q', search.value.trim());
      const rows = await client().get('/admin/students' + (params.toString() ? '?' + params.toString() : ''));
      countBadge.textContent = U.faNum(rows.length) + ' دانش‌آموز';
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
    }

    search.addEventListener('change', () => draw().catch(fail));
    ctx().setView(body, [
      ctx().pageHead('دانش‌آموزان', 'هویت سراسری دانش‌آموزان؛ کد ملی هرگز به‌صورت کامل نمایش داده نمی‌شود.', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' }), countBadge),
        h('div', { class: 'toolbar' }, search),
        host)
    ]);
    await draw();
  }

  // -------------------------------------------------------------- duplicates

  function duplicateKindLabel(row) {
    return DUPLICATE_KINDS[row.kind] || row.kind || '—';
  }

  function duplicateReason(row) {
    if (row.reason === 'exact') return 'محتوای یکسان';
    const percent = row.similarity == null ? null : Math.round(Number(row.similarity) * 100);
    return percent == null ? 'شباهت زیاد' : 'شباهت ' + U.faNum(percent) + '٪';
  }

  function duplicateStatusBadge(row) {
    const entry = DUPLICATE_STATUS[row.status] || { label: row.status || '—', tone: 'gray' };
    return D.badge(entry.label, entry.tone);
  }

  /** One side of a duplicate decision, as a small key/value card. */
  function duplicateSide(title, side) {
    const card = h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: title })));
    if (!side) {
      card.appendChild(h('p', { class: 'muted small', text: 'این طرف گزارش دیگر در دسترس نیست.' }));
      return card;
    }
    const rows = [];
    if (side.kind === 'question') rows.push(['متن', snippet(side.text, 220)]);
    else rows.push(['عنوان', side.title || '—']);
    rows.push(['پایه', side.grade || '—']);
    rows.push(['درس', side.subject || '—']);
    if (side.questionCount != null) rows.push(['سؤال', U.faNum(side.questionCount)]);
    if (side.stages != null) rows.push(['مرحله', U.faNum(side.stages)]);
    if (side.status) rows.push(['وضعیت', side.status]);
    if (side.publishStatus) rows.push(['انتشار', side.publishStatus]);
    if (side.workspaceId) rows.push(['فضای کاری', side.workspaceId]);
    card.appendChild(h('div', { class: 'list' }, rows.map((row) =>
      h('div', { class: 'inline', style: 'justify-content:space-between;gap:12px;padding:4px 0;align-items:flex-start' },
        h('span', { class: 'muted small', text: row[0] }),
        h('span', { style: 'text-align:left;word-break:break-word', text: String(row[1]) })
      )
    )));
    if (side.kind === 'question' && side.options && side.options.length) {
      card.appendChild(h('p', { class: 'muted small', text: 'گزینه‌ها: ' + side.options.join(' | ') }));
    }
    return card;
  }

  async function openDuplicate(row, reload) {
    const modal = D.modal({
      title: 'بازبینی محتوای تکراری',
      subtitle: duplicateKindLabel(row) + ' · ' + duplicateReason(row),
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
    });
    D.append(modal.body, [h('div', { class: 'loading', text: 'در حال بارگذاری گزارش…' })]);
    let detail;
    try {
      detail = await client().get('/admin/content-duplicates/' + row.id);
    } catch (error) {
      modal.body.textContent = '';
      D.append(modal.body, [ctx().errorBox((error && error.message) || 'این گزارش بارگذاری نشد.')]);
      return;
    }
    modal.body.textContent = '';
    const owner = detail.owner || {};
    D.append(modal.body, [
      h('div', { class: 'chip-row' },
        duplicateStatusBadge(detail),
        D.badge(duplicateKindLabel(detail), 'gray'),
        D.badge(duplicateReason(detail), detail.reason === 'exact' ? 'red' : 'orange'),
        detail.createdAt ? D.badge('گزارش ' + U.formatDateTime(detail.createdAt), 'gray') : null),
      h('p', { class: 'muted small', text: 'گزارش‌دهنده: ' + ([detail.owner && detail.owner.name, detail.owner && detail.owner.workspaceName].filter(Boolean).join(' · ') || 'نامشخص') }),
      h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px' },
        duplicateSide('نسخه اصلی', detail.canonical),
        duplicateSide('نسخه تکراری', detail.duplicate))
    ]);
    if (detail.status !== 'reported') return;
    const removeButton = D.button('خروج نسخه تکراری از بانک', {
      variant: 'danger',
      small: true,
      onclick: () => resolveDuplicate(detail, 'remove', modal, reload)
    });
    const keepButton = D.button('نگه‌داشتن نسخه', {
      variant: 'ghost',
      small: true,
      onclick: () => resolveDuplicate(detail, 'dismiss', modal, reload)
    });
    modal.footer.insertBefore(keepButton, modal.footer.firstChild);
    modal.footer.insertBefore(removeButton, modal.footer.firstChild);
  }

  function resolveDuplicate(row, action, modal, reload) {
    return act(null, async () => {
      await client().post('/admin/content-duplicates/' + row.id + '/resolve', { action: action });
      D.toast(action === 'remove' ? 'نسخه تکراری از بانک عمومی خارج شد.' : 'گزارش تأیید شد؛ محتوا در بانک می‌ماند.', 'success');
      modal.close();
      await reload();
    });
  }

  async function renderDuplicates(body) {
    const status = D.select([
      { value: 'reported', label: 'در انتظار بازبینی' },
      { value: 'auto_removed', label: 'خارج‌شده از بانک' },
      { value: 'dismissed', label: 'تأییدشده' },
      { value: '', label: 'همه' }
    ], 'reported');
    const kind = D.select([
      { value: '', label: 'همه انواع' },
      { value: 'question', label: 'سؤال' },
      { value: 'exam', label: 'آزمون' },
      { value: 'game', label: 'بازی' }
    ], '');
    const countBadge = D.badge('—', 'violet');
    const host = h('div');

    async function draw() {
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری گزارش‌ها…' }));
      const params = new URLSearchParams();
      if (status.value) params.set('status', status.value);
      if (kind.value) params.set('kind', kind.value);
      const rows = await client().get('/admin/content-duplicates?' + params.toString());
      countBadge.textContent = U.faNum(rows.length) + ' گزارش';
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('گزارشی با این فیلتر نیست.', 'محتوای یکسان یا بسیار شبیه هنگام انتشار شناسایی و گزارش می‌شود؛ هیچ محتوایی خودکار حذف نمی‌شود.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          { title: 'نوع', render: (row) => D.badge(duplicateKindLabel(row), 'gray') },
          { title: 'دلیل', render: (row) => duplicateReason(row) },
          {
            title: 'گزارش‌دهنده',
            render: (row) => row.owner
              ? h('div', null,
                  h('span', { text: row.owner.name || row.owner.workspaceName || '—' }),
                  h('span', { class: 'sub', text: row.owner.workspaceName || '' }))
              : '—'
          },
          { title: 'وضعیت', render: (row) => duplicateStatusBadge(row) },
          { title: 'تاریخ', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
          { title: 'عملیات', render: (row) => D.button('بازبینی', { variant: 'ghost', small: true, onclick: () => openDuplicate(row, draw) }) }
        ],
        rows
      }));
    }

    filterEvents([status, kind], () => draw().catch(fail));
    ctx().setView(body, [
      ctx().pageHead('محتوای تکراری', 'هر محتوای یکسان یا بسیار شبیه که هنگام انتشار شناسایی شده است؛ تصمیم نهایی با شماست.', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(fail) })
      ]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'گزارش‌ها' }), countBadge, status, kind),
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
