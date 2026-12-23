/*
 * Server mode — super admin administration of the official question bank.
 *
 * The directory reads every teacher's questions with real server-side search,
 * filters, sorting and pagination, and clearly separates official/shared content
 * from a teacher's private bank. The detail view shows a safe preview, the owner
 * and provenance, how many exams use the question, existing duplicate findings
 * and the audit history. Moderation only acts on a question its owner already
 * shared; a private question is never promoted to the official bank here.
 *
 * The server re-checks the role, the permission, the scoped confirmation and the
 * reason; this module only decides what the interface shows.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const SCOPE = 'question.moderate';

  const SCOPES = {
    official: { label: 'رسمی / اشتراکی', tone: 'green' },
    shared: { label: 'اشتراکی (منتشرنشده)', tone: 'orange' },
    private: { label: 'شخصی معلم', tone: 'gray' },
    archived: { label: 'بایگانی‌شده', tone: 'gray' }
  };

  const SORTS = [
    { value: 'updatedAt:desc', label: 'آخرین تغییر' },
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'reportCount:desc', label: 'بیشترین گزارش' },
    { value: 'bankVersion:desc', label: 'بیشترین نسخه' }
  ];

  const ACTIONS = {
    approve: { label: 'تأیید و انتشار رسمی', destructive: false, danger: false },
    restore: { label: 'بازگردانی به بانک', destructive: false, danger: false },
    reject: { label: 'رد سؤال', destructive: true, danger: true },
    revoke: { label: 'لغو اشتراک', destructive: true, danger: true }
  };

  const HISTORY_LABELS = {
    'question.created': 'ایجاد سؤال',
    'question.updated': 'ویرایش توسط معلم',
    'question.updated_by_admin': 'ویرایش توسط مدیر',
    'question.published_by_admin': 'انتشار در بانک توسط مدیر',
    'question.unpublished_by_admin': 'خروج از بانک توسط مدیر',
    'question.archived_by_admin': 'بایگانی توسط مدیر',
    'question.moderated.rejected': 'رد در بازبینی',
    'question.moderated.restored': 'بازگردانی در بازبینی',
    'question.owner_changed_by_admin': 'انتقال مالکیت',
    'question.duplicated': 'تکثیر سؤال',
    'admin.question_bank.approve': 'تأیید مدیر کل',
    'admin.question_bank.reject': 'رد مدیر کل',
    'admin.question_bank.restore': 'بازگردانی مدیر کل',
    'admin.question_bank.revoke': 'لغو اشتراک توسط مدیر کل'
  };

  function scopeMeta(scope) {
    return SCOPES[scope] || { label: scope || '—', tone: 'gray' };
  }

  function typeLabel(type) {
    const map = (CM.schema && CM.schema.QUESTION_TYPES) || {};
    return (map[type] && map[type].label) || type || '—';
  }

  function availableActions(detail) {
    if (!detail || detail.status !== 'active' || detail.visibility !== 'shared') return [];
    const out = [];
    if (detail.publishStatus !== 'published') out.push('approve');
    if (detail.publishStatus === 'rejected') out.push('restore');
    if (detail.publishStatus !== 'rejected') out.push('reject');
    out.push('revoke');
    return out;
  }

  function moderationRequest(detail, action, reason) {
    const path = '/admin/question-bank/' + encodeURIComponent((detail && detail.id) || '') + '/moderate';
    const note = String(reason == null ? '' : reason).trim();
    const spec = ACTIONS[action];
    if (!spec) return { ok: false, scope: SCOPE, path, body: {}, errors: ['عملیات معتبر نیست.'] };
    if (spec.destructive && note.length < 3) {
      return { ok: false, scope: SCOPE, path, body: {}, errors: ['ثبت دلیل این تصمیم الزامی است.'] };
    }
    return { ok: true, scope: SCOPE, path, body: { action: action, reason: note }, errors: [] };
  }

  function buildQuery(filters) {
    const source = filters || {};
    const parts = String(source.sort || 'updatedAt:desc').split(':');
    return S.buildQuery({
      q: source.q,
      scope: source.scope,
      status: source.status,
      type: source.type,
      grade: source.grade,
      subject: source.subject,
      chapter: source.chapter,
      sort: parts[0],
      order: parts[1],
      page: source.page,
      pageSize: source.pageSize
    });
  }

  function gradeOptions() {
    const grades = (CM.schema && CM.schema.GRADES) || [];
    return [{ value: '', label: 'همه پایه‌ها' }].concat(grades.map((grade) => ({ value: grade, label: grade })));
  }

  function typeOptions() {
    const map = (CM.schema && CM.schema.QUESTION_TYPES) || {};
    return [{ value: '', label: 'همه انواع' }].concat(Object.keys(map).map((key) => ({ value: key, label: map[key].label })));
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 80;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  // ------------------------------------------------------------------ render

  function render(host, options) {
    const env = S.normalizeEnv(options);
    const state = env.state;
    let page = 1;

    const search = D.input({ placeholder: 'متن، موضوع یا توضیح سؤال', value: state.adminBankSearch || '', 'aria-label': 'جست‌وجوی بانک سؤال' });
    const scope = D.select(
      [
        { value: '', label: 'همه مالکیت‌ها' },
        { value: 'official', label: 'رسمی / اشتراکی' },
        { value: 'shared', label: 'اشتراکی' },
        { value: 'private', label: 'شخصی معلم' }
      ],
      state.adminBankScope || ''
    );
    const status = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }, { value: 'active', label: 'فعال' }, { value: 'archived', label: 'بایگانی' }],
      state.adminBankStatus || ''
    );
    const type = D.select(typeOptions(), state.adminBankType || '');
    const grade = D.select(gradeOptions(), state.adminBankGrade || '');
    const subject = D.input({ placeholder: 'درس', value: state.adminBankSubject || '', 'aria-label': 'فیلتر درس' });
    const sort = D.select(SORTS, state.adminBankSort || 'updatedAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row' });
    const listHost = h('div');
    const refresh = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function filters() {
      state.adminBankSearch = search.value.trim();
      state.adminBankScope = scope.value;
      state.adminBankStatus = status.value;
      state.adminBankType = type.value;
      state.adminBankGrade = grade.value;
      state.adminBankSubject = subject.value.trim();
      state.adminBankSort = sort.value;
      // «بایگانی» is a status, not an ownership scope: the scope select has no
      // such option, so the chip used to clear itself and filter nothing.
      const archived = status.value === 'archived';
      return {
        q: search.value,
        scope: archived ? '' : scope.value,
        status: status.value,
        type: type.value,
        grade: grade.value,
        subject: subject.value,
        sort: sort.value,
        page: page,
        pageSize: 20
      };
    }

    function renderChips(counts) {
      chips.textContent = '';
      const entries = [
        ['', 'همه', counts.all || 0],
        ['official', 'رسمی / اشتراکی', counts.official || 0],
        ['shared', 'اشتراکی', counts.shared || 0],
        ['private', 'شخصی معلم', counts.private || 0],
        ['archived', 'بایگانی', counts.archived || 0]
      ];
      entries.forEach((entry) => {
        const archived = status.value === 'archived';
        const active = entry[0] === 'archived' ? archived : !archived && scope.value === entry[0];
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip-btn' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          onclick: () => {
            page = 1;
            if (entry[0] === 'archived') {
              scope.value = '';
              status.value = 'archived';
            } else {
              scope.value = entry[0];
              if (status.value === 'archived') status.value = '';
            }
            draw().catch(S.fail);
          }
        }, h('span', { text: entry[1] }), h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })));
      });
    }

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک سؤال…' }));
      let result;
      try {
        result = await env.client.get('/admin/question-bank' + buildQuery(filters()));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' },
          h('span', { text: (error && error.message) || 'بارگذاری بانک سؤال ممکن نشد.' }),
          D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => draw().catch(S.fail) })
        ));
        return;
      }
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' سؤال';
      renderChips(result.counts || {});
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState('سؤالی با این فیلتر پیدا نشد.', 'سؤال‌های شخصی و اشتراکی معلمان اینجا نمایش داده می‌شوند.'));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'سؤال',
            render: (row) => h('div', null,
              h('span', { class: 'row-title', text: snippet(row.text) }),
              h('span', { class: 'sub', text: [row.grade, row.subject, row.chapter, row.topic].filter(Boolean).join(' · ') || 'بدون طبقه‌بندی' })
            )
          },
          { title: 'نوع', render: (row) => D.badge(typeLabel(row.type), 'gray') },
          {
            title: 'مالک',
            render: (row) => h('div', null,
              h('span', { text: (row.owner && row.owner.teacher && row.owner.teacher.name) || '—' }),
              h('span', { class: 'sub', text: (row.owner && row.owner.workspace && row.owner.workspace.name) || '' })
            )
          },
          {
            title: 'دامنه',
            render: (row) => {
              const meta = scopeMeta(row.scope);
              return h('div', { class: 'inline' },
                D.badge(meta.label, meta.tone),
                row.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : null,
                row.publicationState === 'duplicate' ? D.badge('تکراری', 'orange') : null
              );
            }
          },
          {
            title: 'گزارش / نسخه',
            render: (row) => h('div', null,
              h('span', { text: U.faNum(row.reportCount || 0) + ' گزارش' }),
              h('span', { class: 'sub', text: 'نسخه ' + U.faNum(row.bankVersion || 1) })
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
        title: 'جزئیات سؤال',
        subtitle: 'در حال بارگذاری…',
        wide: true,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
      });
      modal.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' }));
      let detail;
      try {
        detail = await env.client.get('/admin/question-bank/' + encodeURIComponent(id));
      } catch (error) {
        env.setView(modal.body, [env.errorBox((error && error.message) || 'بارگذاری جزئیات ممکن نشد.')]);
        return;
      }
      modal.body.textContent = '';
      const meta = scopeMeta(detail.scope);
      const actionButtons = availableActions(detail).map((action) => {
        const spec = ACTIONS[action];
        return D.button(spec.label, {
          variant: spec.danger ? 'danger' : 'secondary',
          small: true,
          onclick: () => moderate(detail, action, modal)
        });
      });
      env.setView(modal.body, [
        h('div', { class: 'inline' },
          D.badge(meta.label, meta.tone),
          D.badge(typeLabel(detail.type), 'gray'),
          detail.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : null,
          detail.publicationState === 'duplicate' ? D.badge('تکراری', 'orange') : null,
          detail.reportCount ? D.badge(U.faNum(detail.reportCount) + ' گزارش', 'orange') : null
        ),
        h('div', { class: 'teacher-detail-grid' },
          fact('مالک', (detail.owner && detail.owner.teacher && detail.owner.teacher.name) || '—'),
          fact('فضای کاری', (detail.owner && detail.owner.workspace && detail.owner.workspace.name) || '—'),
          fact('پایه', detail.grade || '—'),
          fact('درس', detail.subject || '—'),
          fact('فصل', detail.chapter || '—'),
          fact('موضوع', detail.topic || '—'),
          fact('نسخهٔ بانک', U.faNum(detail.bankVersion || 1)),
          fact('استفاده در آزمون‌ها', U.faNum(detail.usedInExams || 0) + ' آزمون'),
          fact('منشأ', detail.sourceQuestionId ? 'کپی از بانک' : 'اصلی'),
          fact('آخرین تغییر', detail.updatedAt ? U.formatDateTime(detail.updatedAt) : '—')
        ),
        detail.moderationNote
          ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'یادداشت بازبینی: ' + detail.moderationNote }))
          : null,
        sectionTitle('پیش‌نمایش امن سؤال'),
        renderPayload(detail.payload || {}),
        sectionTitle('تکرارها'),
        detail.duplicates.length
          ? D.dataTable({
              columns: [
                { title: 'نوع', render: (row) => D.badge(row.matchType === 'exact' ? 'دقیق' : 'مشابه', row.matchType === 'exact' ? 'red' : 'orange') },
                { title: 'سؤال اصلی', render: (row) => snippet(row.canonicalTitle, 60) },
                { title: 'سؤال تکراری', render: (row) => snippet(row.duplicateTitle, 60) },
                { title: 'وضعیت', render: (row) => row.status },
                { title: 'تاریخ', render: (row) => (row.detectedAt ? U.formatDateTime(row.detectedAt) : '—') }
              ],
              rows: detail.duplicates
            })
          : h('p', { class: 'muted', text: 'یافتهٔ تکراری برای این سؤال ثبت نشده است.' }),
        sectionTitle('تاریخچهٔ مدیریتی'),
        detail.history.length
          ? h('ul', { class: 'timeline' }, detail.history.map((event) =>
              h('li', null,
                h('strong', { text: HISTORY_LABELS[event.action] || event.action }),
                h('span', { class: 'sub', text: [event.actorName, event.createdAt ? U.formatDateTime(event.createdAt) : ''].filter(Boolean).join(' · ') }),
                event.metadata && event.metadata.reason ? h('span', { class: 'sub', text: 'دلیل: ' + event.metadata.reason }) : null
              )
            ))
          : h('p', { class: 'muted', text: 'رویدادی ثبت نشده است.' }),
        actionButtons.length ? h('div', { class: 'btn-row' }, actionButtons) : null
      ]);
      if (modal.panel && modal.panel.querySelector) {
        const title = modal.panel.querySelector('h2');
        if (title) title.textContent = 'جزئیات سؤال';
      }
    }

    function renderPayload(payload) {
      const rows = [];
      rows.push(h('p', { class: 'question-text', text: payload.text || '—' }));
      rows.push(D.formulas(payload));
      const options = Array.isArray(payload.options) ? payload.options : [];
      if (options.length) {
        const correct = Array.isArray(payload.correctIndexes) && payload.correctIndexes.length
          ? payload.correctIndexes
          : Number.isInteger(Number(payload.correct)) ? [Number(payload.correct)] : [];
        rows.push(h('ol', { class: 'preview-list' }, options.map((option, index) =>
          h('li', null,
            h('span', { text: String(option) }),
            correct.indexOf(index) >= 0 ? h('span', { class: 'badge badge-green', text: 'پاسخ صحیح' }) : null
          )
        )));
      }
      if (payload.type === 'tf') {
        const statements = CM.schema.trueFalseStatements(payload);
        const answer = statements.length
          ? statements.map((row) => row.text + ' ← ' + (row.correct === true ? 'درست' : 'نادرست')).join('؛ ')
          : (payload.correct ? 'درست' : 'نادرست');
        rows.push(h('p', { class: 'sub', text: 'پاسخ: ' + answer }));
      }
      if (payload.type === 'matching' && Array.isArray(payload.pairs) && payload.pairs.length) {
        rows.push(D.dataTable({
          columns: [
            { title: 'ستون اول', render: (row) => row.left || '—' },
            { title: 'ستون دوم', render: (row) => row.right || '—' }
          ],
          rows: payload.pairs
        }));
      }
      if (payload.type === 'numeric' && payload.numericAnswer != null) {
        rows.push(h('p', { class: 'sub', text: 'پاسخ عددی: ' + U.faNum(payload.numericAnswer) }));
      }
      if (Array.isArray(payload.acceptedAnswers) && payload.acceptedAnswers.length) {
        rows.push(h('p', { class: 'sub', text: 'پاسخ‌های پذیرفته‌شده: ' + payload.acceptedAnswers.join(' / ') }));
      }
      if (payload.explanation) rows.push(h('p', { class: 'sub', text: 'توضیح: ' + payload.explanation }));
      if (payload.mediaUrl) rows.push(h('p', { class: 'sub', text: 'رسانهٔ پیوست: ' + payload.mediaUrl }));
      return h('div', { class: 'question-preview' }, rows);
    }

    async function moderate(detail, action, modal) {
      const spec = ACTIONS[action];
      const request = moderationRequest(detail, action, '');
      const done = await S.runModeration(env, {
        scope: SCOPE,
        path: request.path,
        action: action,
        destructive: spec.destructive,
        danger: spec.danger,
        title: spec.label,
        subtitle: snippet(detail.text, 70),
        message: action === 'reject'
          ? 'سؤال از بانک رسمی خارج می‌شود؛ متن، مالکیت و آزمون‌های منتشرشده تغییر نمی‌کنند.'
          : action === 'revoke'
            ? 'اشتراک سؤال لغو می‌شود و به بانک شخصی معلم بازمی‌گردد؛ نسخه‌ها و سوابق حفظ می‌شوند.'
            : 'این سؤال در بانک رسمی نمایش داده می‌شود.',
        confirmText: spec.label,
        successMessage: 'تصمیم مدیریتی برای سؤال ثبت شد.',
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
    subject.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    });
    [scope, status, type, grade, sort].forEach((control) => control.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    }));

    env.setView(host, [
      env.pageHead('بانک سؤال رسمی', 'همهٔ سؤال‌های معلمان با تفکیک محتوای رسمی/اشتراکی و شخصی؛ هر تصمیم با دلیل و گزارش ثبت می‌شود.', [refresh]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'بانک سؤال' }), countBadge),
        h('div', { class: 'toolbar' }, search, scope, status, type, grade, subject, sort),
        chips,
        listHost)
    ]);
    return draw();
  }

  CM.superAdminQuestionBank = {
    render: render,
    buildQuery: buildQuery,
    moderationRequest: moderationRequest,
    scopeMeta: scopeMeta,
    availableActions: availableActions,
    typeLabel: typeLabel,
    SCOPE: SCOPE
  };
})(typeof window !== 'undefined' ? window : globalThis);
