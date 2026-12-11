/*
 * Server mode — super admin administration of the shared exam bank.
 *
 * The directory reads the published bank with real server-side search, filters,
 * sorting and pagination. The detail view shows the owner, publication state,
 * taxonomy, versions, recipients and the reliable usage numbers the database
 * holds. The only write is a moderation decision (revoke / restore) that always
 * asks for the scoped re-authentication and, for a revocation, a written reason.
 *
 * The server re-checks the role, the permission, the confirmation token and the
 * reason; this module only decides what the interface shows.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const SCOPE = 'exam.moderate';

  const STATUS = {
    published: { label: 'منتشرشده', tone: 'green' },
    withdrawn: { label: 'لغو انتشار', tone: 'orange' },
    removed: { label: 'حذف‌شده', tone: 'gray' }
  };

  const MODERATION = {
    approved: { label: 'تأییدشده', tone: 'green' },
    rejected: { label: 'ردشده', tone: 'red' },
    suspended: { label: 'تعلیق‌شده', tone: 'red' },
    revoked: { label: 'لغوشده توسط مدیر', tone: 'red' }
  };

  const SORTS = [
    { value: 'publishedAt:desc', label: 'تازه‌ترین انتشار' },
    { value: 'publishedAt:asc', label: 'قدیمی‌ترین انتشار' },
    { value: 'title:asc', label: 'عنوان (الفبا)' },
    { value: 'questionCount:desc', label: 'بیشترین سؤال' },
    { value: 'totalScore:desc', label: 'بیشترین بارم' }
  ];

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function moderationMeta(status) {
    return MODERATION[status] || { label: 'بدون تصمیم مدیریتی', tone: 'gray' };
  }

  /** A restore only makes sense for an entry an administrator blocked. */
  function canRestore(detail) {
    return !!detail && ['revoked', 'suspended', 'rejected'].includes(detail.moderationStatus);
  }

  function canRevoke(detail) {
    return !!detail && detail.status === 'published' && detail.moderationStatus !== 'revoked';
  }

  /** The pure request builder the tests pin. */
  function moderationRequest(detail, action, reason) {
    const path = '/admin/shared-exams/' + encodeURIComponent((detail && detail.id) || '') + '/moderate';
    const note = String(reason == null ? '' : reason).trim();
    if (action === 'revoke' && note.length < 3) {
      return { ok: false, scope: SCOPE, path, body: {}, errors: ['ثبت دلیل لغو انتشار الزامی است.'] };
    }
    if (action !== 'revoke' && action !== 'restore') {
      return { ok: false, scope: SCOPE, path, body: {}, errors: ['عملیات معتبر نیست.'] };
    }
    return { ok: true, scope: SCOPE, path, body: { action: action, reason: note }, errors: [] };
  }

  function buildQuery(filters) {
    const source = filters || {};
    const parts = String(source.sort || 'publishedAt:desc').split(':');
    return S.buildQuery({
      q: source.q,
      status: source.status,
      moderation: source.moderation,
      grade: source.grade,
      subject: source.subject,
      examType: source.examType,
      difficulty: source.difficulty,
      sort: parts[0],
      order: parts[1],
      page: source.page,
      pageSize: source.pageSize
    });
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 70;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  function gradeOptions() {
    const grades = (CM.schema && CM.schema.GRADES) || [];
    return [{ value: '', label: 'همه پایه‌ها' }].concat(grades.map((grade) => ({ value: grade, label: grade })));
  }

  // ------------------------------------------------------------------ render

  function render(host, options) {
    const env = S.normalizeEnv(options);
    const state = env.state;
    let page = 1;

    const search = D.input({
      placeholder: 'عنوان، درس یا موضوع',
      value: state.adminSharedExamSearch || '',
      'aria-label': 'جست‌وجوی آزمون اشتراکی'
    });
    const status = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(STATUS).map((key) => ({ value: key, label: STATUS[key].label }))),
      state.adminSharedExamStatus || ''
    );
    const moderation = D.select(
      [
        { value: '', label: 'همه تصمیم‌ها' },
        { value: 'none', label: 'بدون تصمیم' },
        { value: 'approved', label: 'تأییدشده' },
        { value: 'revoked', label: 'لغوشده توسط مدیر' },
        { value: 'suspended', label: 'تعلیق‌شده' }
      ],
      state.adminSharedExamModeration || ''
    );
    const grade = D.select(gradeOptions(), state.adminSharedExamGrade || '');
    const sort = D.select(SORTS, state.adminSharedExamSort || 'publishedAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row' });
    const listHost = h('div');
    const refresh = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function filters() {
      state.adminSharedExamSearch = search.value.trim();
      state.adminSharedExamStatus = status.value;
      state.adminSharedExamModeration = moderation.value;
      state.adminSharedExamGrade = grade.value;
      state.adminSharedExamSort = sort.value;
      // «لغوشده توسط مدیر» is a moderation decision, not a publication status:
      // sending it as `status` made the backend ignore the filter entirely.
      const revoked = moderation.value === 'revoked';
      return {
        q: search.value,
        status: revoked ? '' : status.value,
        moderation: moderation.value,
        grade: grade.value,
        sort: sort.value,
        page: page,
        pageSize: 20
      };
    }

    function renderChips(counts) {
      chips.textContent = '';
      const entries = [['', 'همه', counts.all || 0]].concat(
        Object.keys(STATUS).map((key) => [key, STATUS[key].label, counts[key] || 0]),
        [['revoked', 'لغوشده توسط مدیر', counts.revoked || 0]]
      );
      entries.forEach((entry) => {
        const revoked = moderation.value === 'revoked';
        const active = entry[0] === 'revoked' ? revoked : !revoked && status.value === entry[0];
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip-btn' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          onclick: () => {
            page = 1;
            if (entry[0] === 'revoked') {
              status.value = '';
              moderation.value = 'revoked';
            } else {
              status.value = entry[0];
              if (moderation.value === 'revoked') moderation.value = '';
            }
            draw().catch(S.fail);
          }
        }, h('span', { text: entry[1] }), h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })));
      });
    }

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک آزمون…' }));
      let result;
      try {
        result = await env.client.get('/admin/shared-exams' + buildQuery(filters()));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' },
          h('span', { text: (error && error.message) || 'بارگذاری بانک آزمون ممکن نشد.' }),
          D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => draw().catch(S.fail) })
        ));
        return;
      }
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' آزمون';
      renderChips(result.counts || {});
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState(
          'آزمونی با این فیلتر پیدا نشد.',
          'آزمون‌هایی که معلمان در بانک اشتراکی منتشر کرده‌اند اینجا نمایش داده می‌شوند.'
        ));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'آزمون',
            render: (row) => h('div', null,
              h('span', { class: 'row-title', text: row.title || 'بدون عنوان' }),
              h('span', { class: 'sub', text: [row.grade, row.subject, row.chapter, row.topic].filter(Boolean).join(' · ') || 'بدون طبقه‌بندی' })
            )
          },
          {
            title: 'سازنده',
            render: (row) => h('div', null,
              h('span', { text: (row.owner && row.owner.name) || row.designerName || '—' }),
              h('span', { class: 'sub', text: (row.workspace && row.workspace.name) || '' })
            )
          },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = statusMeta(row.status);
              return h('div', { class: 'inline' },
                D.badge(meta.label, meta.tone),
                row.publicationState === 'duplicate' ? D.badge('تکراری', 'orange') : null,
                row.moderationStatus ? D.badge(moderationMeta(row.moderationStatus).label, moderationMeta(row.moderationStatus).tone) : null
              );
            }
          },
          {
            title: 'محتوای نسخهٔ جاری',
            render: (row) => h('div', null,
              h('span', { text: U.faNum(row.questionCount || 0) + ' سؤال · ' + U.faNum(row.totalScore || 0) + ' نمره' }),
              h('span', { class: 'sub', text: 'نسخه ' + U.faNum(row.currentVersion || 1) })
            )
          },
          {
            title: 'دریافت‌کنندگان',
            render: (row) => h('div', null,
              h('span', { text: U.faNum(row.importCount || 0) + ' نسخه' }),
              h('span', { class: 'sub', text: row.publishedAt ? U.formatDateTime(row.publishedAt) : '—' })
            )
          },
          {
            title: 'عملیات',
            render: (row) => D.button('نمایش', { variant: 'ghost', small: true, onclick: () => openDetail(row.id) })
          }
        ],
        rows: rows
      }));
      if ((result.totalPages || 1) > 1) {
        listHost.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
          onChange: (next) => {
            page = next;
            draw().catch(S.fail);
          }
        }));
      }
    }

    async function openDetail(id) {
      const modal = D.modal({
        title: 'جزئیات آزمون اشتراکی',
        subtitle: 'در حال بارگذاری…',
        wide: true,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
      });
      modal.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' }));
      let detail;
      try {
        detail = await env.client.get('/admin/shared-exams/' + encodeURIComponent(id));
      } catch (error) {
        env.setView(modal.body, [env.errorBox((error && error.message) || 'بارگذاری جزئیات ممکن نشد.')]);
        return;
      }
      modal.body.textContent = '';
      const meta = statusMeta(detail.status);
      const mod = moderationMeta(detail.moderationStatus);
      const actions = [];
      if (canRevoke(detail)) {
        actions.push(D.button('لغو انتشار', {
          variant: 'danger',
          onclick: () => moderate(detail, 'revoke', modal)
        }));
      }
      if (canRestore(detail)) {
        actions.push(D.button('بازگردانی به بانک', {
          variant: 'secondary',
          onclick: () => moderate(detail, 'restore', modal)
        }));
      }
      env.setView(modal.body, [
        h('div', { class: 'inline' },
          D.badge(meta.label, meta.tone),
          detail.publicationState === 'duplicate' ? D.badge('تکراری', 'orange') : null,
          D.badge(mod.label, mod.tone)
        ),
        h('div', { class: 'teacher-detail-grid' },
          fact('سازنده', (detail.owner && detail.owner.name) || detail.designerName || '—'),
          fact('فضای کاری', (detail.workspace && detail.workspace.name) || '—'),
          fact('پایه', detail.grade || '—'),
          fact('درس', detail.subject || '—'),
          fact('رشته', detail.field || '—'),
          fact('فصل / موضوع', [detail.chapter, detail.topic].filter(Boolean).join(' / ') || '—'),
          fact('نوع آزمون', detail.examType === 'practice' ? 'تمرینی' : 'نمره‌دار'),
          fact('دشواری', detail.difficulty || '—'),
          fact('زمان', U.faNum(detail.durationMinutes || 0) + ' دقیقه'),
          fact('نسخهٔ جاری', 'نسخه ' + U.faNum(detail.currentVersion || 1)),
          fact('تاریخ انتشار', detail.publishedAt ? U.formatDateTime(detail.publishedAt) : '—'),
          fact('دریافت‌کنندگان', U.faNum(detail.recipientCount || 0) + ' فضای کاری')
        ),
        detail.moderationReason
          ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'دلیل تصمیم مدیریتی: ' + detail.moderationReason }))
          : null,
        sectionTitle('مصرف واقعی'),
        h('div', { class: 'stat-grid' },
          D.statCard('نسخه‌های دریافت‌شده', U.faNum(detail.usage.copies || 0), 'کل دریافت‌ها', 'download', 'violet'),
          D.statCard('تکالیف', U.faNum(detail.usage.assignments || 0), 'روی نسخه‌های دریافتی', 'clipboard', 'blue'),
          D.statCard('تلاش‌های دانش‌آموز', U.faNum(detail.usage.attempts || 0), 'روی نسخه‌های دریافتی', 'chart', 'green')
        ),
        sectionTitle('نسخه‌ها'),
        detail.versions.length
          ? D.dataTable({
              columns: [
                { title: 'نسخه', render: (row) => U.faNum(row.version) + (row.current ? ' (جاری)' : '') },
                { title: 'سؤال', render: (row) => U.faNum(row.questionCount || 0) },
                { title: 'بارم', render: (row) => U.faNum(row.totalScore || 0) },
                { title: 'تاریخ', render: (row) => (row.publishedAt ? U.formatDateTime(row.publishedAt) : '—') }
              ],
              rows: detail.versions
            })
          : h('p', { class: 'muted', text: 'نسخه‌ای ثبت نشده است.' }),
        sectionTitle('دریافت‌کنندگان'),
        detail.recipients.length
          ? D.dataTable({
              columns: [
                { title: 'فضای کاری', render: (row) => row.workspaceName || '—' },
                { title: 'نسخه', render: (row) => U.faNum(row.versionNumber || 1) },
                { title: 'دریافت', render: (row) => (row.importedAt ? U.formatDateTime(row.importedAt) : '—') }
              ],
              rows: detail.recipients
            })
          : h('p', { class: 'muted', text: 'هنوز کسی این آزمون را دریافت نکرده است.' }),
        sectionTitle('پیش‌نمایش سؤال‌ها'),
        detail.preview.questions.length
          ? h('ol', { class: 'preview-list' }, detail.preview.questions.map((question) =>
              h('li', null,
                h('span', { text: question.text || '—' }),
                D.formulas(question),
                h('span', { class: 'sub', text: (question.type || '') + ' · ' + U.faNum(question.points) + ' نمره' })
              )
            ))
          : h('p', { class: 'muted', text: 'سؤالی در این نسخه ثبت نشده است.' }),
        actions.length ? h('div', { class: 'btn-row' }, actions) : null
      ]);
      if (detail.title && modal.panel && modal.panel.querySelector) {
        const title = modal.panel.querySelector('h2');
        if (title) title.textContent = detail.title;
        const sub = modal.panel.querySelector('.modal-sub');
        if (sub) sub.textContent = 'شناسه: ' + detail.id;
      }
    }

    async function moderate(detail, action, modal) {
      const request = moderationRequest(detail, action, '');
      if (!request.ok && action !== 'revoke') {
        S.fail({ message: request.errors[0] });
        return;
      }
      const done = await S.runModeration(env, {
        scope: SCOPE,
        path: request.path,
        action: action,
        destructive: action === 'revoke',
        danger: action === 'revoke',
        title: action === 'revoke' ? 'لغو انتشار آزمون اشتراکی' : 'بازگردانی آزمون به بانک',
        subtitle: detail.title,
        message: action === 'revoke'
          ? 'این آزمون از بانک عمومی خارج می‌شود؛ نسخه‌ها، دریافت‌کنندگان و سوابق آزمون‌های دانش‌آموزان حفظ می‌شوند.'
          : 'این آزمون دوباره در بانک عمومی نمایش داده می‌شود.',
        confirmText: action === 'revoke' ? 'لغو انتشار' : 'بازگردانی',
        successMessage: action === 'revoke' ? 'آزمون از بانک عمومی خارج شد.' : 'آزمون به بانک عمومی بازگشت.',
        onDone: async () => {
          if (modal) modal.close();
          await draw();
        }
      });
      return done;
    }

    function fact(label, value) {
      return h('div', { class: 'detail-fact' }, h('span', { class: 'sub', text: label }), h('strong', { text: value }));
    }

    function sectionTitle(text) {
      return h('h3', { class: 'section-title', text: text });
    }

    search.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    });
    [status, moderation, grade, sort].forEach((control) => control.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    }));

    env.setView(host, [
      env.pageHead('آزمون‌های اشتراکی', 'همهٔ آزمون‌های منتشرشده در بانک همکاران؛ هر تصمیم مدیریتی با دلیل و گزارش ثبت می‌شود.', [refresh]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'بانک آزمون' }), countBadge),
        h('div', { class: 'toolbar' }, search, status, moderation, grade, sort),
        chips,
        listHost)
    ]);
    return draw();
  }

  CM.superAdminSharedExams = {
    render: render,
    buildQuery: buildQuery,
    moderationRequest: moderationRequest,
    statusMeta: statusMeta,
    moderationMeta: moderationMeta,
    canRevoke: canRevoke,
    canRestore: canRestore,
    SCOPE: SCOPE
  };
})(typeof window !== 'undefined' ? window : globalThis);
