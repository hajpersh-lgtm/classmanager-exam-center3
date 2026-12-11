/*
 * Server mode — super admin reports & moderation centre.
 *
 * One inbox unifies reports about questions, shared exams and games. The
 * directory, detail, assignment, state machine and content moderation all talk
 * to the real API; a decision always carries a written reason and the scoped
 * re-authentication the server requires. Reporter identity is only drawn when
 * the server says the report is not anonymous.
 *
 * Nothing here is access control: the API re-checks the admin session, the
 * reports permission, the re-authentication scope and the reason on every call.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const SCOPE = 'report.manage';

  const STATUS = {
    open: { label: 'باز', tone: 'amber' },
    under_review: { label: 'در حال بررسی', tone: 'blue' },
    accepted: { label: 'پذیرفته‌شده', tone: 'green' },
    rejected: { label: 'ردشده', tone: 'red' },
    referred: { label: 'ارجاع‌شده', tone: 'violet' },
    resolved: { label: 'رسیدگی‌شده', tone: 'green' }
  };

  const SEVERITY = {
    low: { label: 'کم', tone: 'gray' },
    medium: { label: 'متوسط', tone: 'blue' },
    high: { label: 'زیاد', tone: 'amber' },
    critical: { label: 'بحرانی', tone: 'red' }
  };

  const ENTITY = {
    question: { label: 'سؤال', tone: 'blue' },
    shared_exam: { label: 'آزمون اشتراکی', tone: 'violet' },
    game: { label: 'بازی', tone: 'green' }
  };

  const CATEGORY = {
    content: 'محتوای نامناسب',
    copyright: 'نقض حق نشر',
    inappropriate: 'محتوای نامناسب',
    spam: 'تبلیغات یا هرزنامه',
    other: 'سایر'
  };

  const ACTION_LABEL = {
    start_review: 'شروع بررسی',
    accept: 'پذیرش گزارش',
    reject: 'رد گزارش',
    refer: 'ارجاع برای بررسی بیشتر',
    resolve: 'ثبت رسیدگی',
    reopen: 'بازگشایی گزارش'
  };

  const MODERATION_LABEL = {
    approve: 'تأیید محتوا',
    reject: 'رد محتوا',
    revoke: 'لغو انتشار',
    restore: 'بازگردانی محتوا',
    suspend: 'تعلیق محتوا',
    reenable: 'فعال‌سازی مجدد'
  };

  const MODERATION_ACTIONS = {
    question: ['approve', 'reject', 'revoke', 'restore'],
    shared_exam: ['revoke', 'restore'],
    game: ['approve', 'reject', 'suspend', 'reenable', 'revoke']
  };

  const SORTS = [
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'createdAt:asc', label: 'قدیمی‌ترین' },
    { value: 'severity:desc', label: 'شدیدترین' },
    { value: 'updatedAt:desc', label: 'آخرین تغییر' }
  ];

  const DECISIONS = ['start_review', 'accept', 'reject', 'refer', 'resolve', 'reopen'];

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function severityMeta(severity) {
    return SEVERITY[severity] || { label: severity || '—', tone: 'gray' };
  }

  function entityMeta(type) {
    return ENTITY[type] || { label: type || '—', tone: 'gray' };
  }

  /** Which transitions the current status permits (mirrors the server). */
  function availableActions(status) {
    const map = {
      open: ['start_review', 'accept', 'reject', 'refer'],
      under_review: ['accept', 'reject', 'refer'],
      accepted: ['resolve'],
      referred: ['accept', 'reject', 'resolve'],
      rejected: ['reopen'],
      resolved: ['reopen']
    };
    return (map[status] || []).filter((action) => DECISIONS.includes(action));
  }

  function moderationActionsFor(entityType) {
    return (MODERATION_ACTIONS[entityType] || []).slice();
  }

  function decisionPath(id, action) {
    const route = action === 'start_review' ? 'review' : action;
    return '/admin/reports/' + encodeURIComponent(id || '') + '/' + route;
  }

  function buildQuery(filters) {
    const source = filters || {};
    const parts = String(source.sort || 'createdAt:desc').split(':');
    return S.buildQuery({
      q: source.q,
      status: source.status,
      severity: source.severity,
      entityType: source.entityType,
      category: source.category,
      assignedTo: source.assignedTo,
      sort: parts[0],
      order: parts[1],
      page: source.page,
      pageSize: source.pageSize
    });
  }

  // ------------------------------------------------------------------ render

  function render(host, options) {
    const env = S.normalizeEnv(options);
    const state = env.state;
    let page = 1;

    const search = D.input({ placeholder: 'توضیحات یا شناسهٔ محتوا', value: state.adminReportSearch || '', 'aria-label': 'جست‌وجوی گزارش' });
    const status = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(STATUS).map((key) => ({ value: key, label: STATUS[key].label }))),
      state.adminReportStatus || ''
    );
    const severity = D.select(
      [{ value: '', label: 'همه شدت‌ها' }].concat(Object.keys(SEVERITY).map((key) => ({ value: key, label: SEVERITY[key].label }))),
      state.adminReportSeverity || ''
    );
    const entityType = D.select(
      [{ value: '', label: 'همه انواع محتوا' }].concat(Object.keys(ENTITY).map((key) => ({ value: key, label: ENTITY[key].label }))),
      state.adminReportEntityType || ''
    );
    const sort = D.select(SORTS, state.adminReportSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row' });
    const listHost = h('div');
    const refresh = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function filters() {
      state.adminReportSearch = search.value.trim();
      state.adminReportStatus = status.value;
      state.adminReportSeverity = severity.value;
      state.adminReportEntityType = entityType.value;
      state.adminReportSort = sort.value;
      return {
        q: search.value,
        status: status.value,
        severity: severity.value,
        entityType: entityType.value,
        sort: sort.value,
        page: page,
        pageSize: 20
      };
    }

    function renderChips(counts) {
      chips.textContent = '';
      const entries = [['', 'همه', counts.all || 0]].concat(
        Object.keys(STATUS).map((key) => [key, STATUS[key].label, counts[key] || 0])
      );
      entries.forEach((entry) => {
        const active = (state.adminReportStatus || '') === entry[0];
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip-btn' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          onclick: () => {
            state.adminReportStatus = entry[0];
            status.value = entry[0];
            page = 1;
            draw().catch(S.fail);
          }
        }, h('span', { text: entry[1] }), h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })));
      });
    }

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری گزارش‌ها…' }));
      let result;
      try {
        result = await env.client.get('/admin/reports' + buildQuery(filters()));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' },
          h('span', { text: (error && error.message) || 'بارگذاری گزارش‌ها ممکن نشد.' }),
          D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => draw().catch(S.fail) })
        ));
        return;
      }
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' گزارش';
      renderChips(result.counts || {});
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState('گزارشی با این فیلتر پیدا نشد.', 'گزارش سؤال‌ها، آزمون‌های اشتراکی و بازی‌ها اینجا نمایش داده می‌شود.'));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'موضوع گزارش',
            render: (row) => {
              const meta = entityMeta(row.entityType);
              const entity = row.entity || {};
              return h('div', null,
                h('span', { class: 'inline' },
                  D.badge(meta.label, meta.tone),
                  h('span', { class: 'row-title', text: entity.title || 'محتوای حذف‌شده' })
                ),
                h('span', { class: 'sub', text: [entity.grade, entity.subject, entity.owner && entity.owner.name].filter(Boolean).join(' · ') || 'بدون طبقه‌بندی' })
              );
            }
          },
          {
            title: 'شدت',
            render: (row) => {
              const meta = severityMeta(row.severity);
              return D.badge(meta.label, meta.tone);
            }
          },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = statusMeta(row.status);
              return h('div', { class: 'inline' },
                D.badge(meta.label, meta.tone),
                row.reporterAnonymous ? D.badge('ناشناس', 'gray') : null
              );
            }
          },
          {
            title: 'ثبت',
            render: (row) => h('span', { text: row.createdAt ? U.formatDateTime(row.createdAt) : '—' })
          },
          {
            title: 'عملیات',
            render: (row) => D.button('بررسی', { variant: 'ghost', small: true, onclick: () => openDetail(row.id) })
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
        title: 'جزئیات گزارش',
        subtitle: 'در حال بارگذاری…',
        wide: true,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
      });
      modal.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' }));
      let detail;
      try {
        detail = await env.client.get('/admin/reports/' + encodeURIComponent(id));
      } catch (error) {
        env.setView(modal.body, [env.errorBox((error && error.message) || 'بارگذاری جزئیات ممکن نشد.')]);
        return;
      }
      modal.body.textContent = '';
      const entity = detail.entity || {};
      const em = entityMeta(detail.entityType);
      const sm = statusMeta(detail.status);
      const sv = severityMeta(detail.severity);

      const transitionButtons = availableActions(detail.status).map((action) =>
        D.button(ACTION_LABEL[action] || action, {
          variant: action === 'reject' ? 'danger' : action === 'accept' ? 'secondary' : 'ghost',
          small: true,
          onclick: () => transition(detail, action, modal)
        })
      );

      const moderationButtons = moderationActionsFor(detail.entityType).map((action) =>
        D.button(MODERATION_LABEL[action] || action, {
          variant: ['reject', 'revoke', 'suspend'].includes(action) ? 'danger' : 'ghost',
          small: true,
          onclick: () => contentAction(detail, action, modal)
        })
      );

      env.setView(modal.body, [
        h('div', { class: 'inline' },
          D.badge(em.label, em.tone),
          D.badge(sm.label, sm.tone),
          D.badge('شدت: ' + sv.label, sv.tone),
          D.badge(CATEGORY[detail.category] || detail.category || 'سایر', 'gray'),
          detail.reporterAnonymous ? D.badge('گزارش ناشناس', 'gray') : null
        ),
        h('div', { class: 'teacher-detail-grid' },
          fact('شناسهٔ گزارش', detail.id),
          fact('وضعیت', sm.label),
          fact('تاریخ ثبت', detail.createdAt ? U.formatDateTime(detail.createdAt) : '—'),
          fact('آخرین تغییر', detail.updatedAt ? U.formatDateTime(detail.updatedAt) : '—'),
          fact('مسئول بررسی', detail.assignedTo ? 'اختصاص‌یافته' : 'بدون مسئول'),
          fact('تصمیم', detail.decision ? statusMeta(detail.decision).label : 'بدون تصمیم'),
          fact('تاریخ رسیدگی', detail.resolvedAt ? U.formatDateTime(detail.resolvedAt) : '—')
        ),
        sectionTitle('توضیح گزارش'),
        h('p', { class: 'muted', text: detail.description || 'توضیحی ثبت نشده است.' }),
        sectionTitle('محتوای گزارش‌شده'),
        entity.exists === false
          ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'محتوای این گزارش حذف شده یا در دسترس نیست.' }))
          : h('div', { class: 'teacher-detail-grid' },
              fact('عنوان', entity.title || '—'),
              fact('مالک', (entity.owner && entity.owner.name) || '—'),
              fact('فضای کاری', (entity.workspace && entity.workspace.name) || '—'),
              fact('وضعیت محتوا', entity.status || '—'),
              fact('انتشار', entity.publishStatus || entity.moderationStatus || '—'),
              fact('پایه / درس', [entity.grade, entity.subject].filter(Boolean).join(' · ') || '—')
            ),
        sectionTitle('گزارش‌دهنده'),
        detail.reporter && detail.reporter.anonymous
          ? h('div', { class: 'notice notice-info' }, h('span', { text: 'این گزارش به‌صورت ناشناس ثبت شده است؛ هویت گزارش‌دهنده نمایش داده نمی‌شود.' }))
          : h('div', { class: 'teacher-detail-grid' },
              fact('نام', (detail.reporter && detail.reporter.name) || '—'),
              fact('ایمیل', (detail.reporter && detail.reporter.email) || '—'),
              fact('فضای کاری', (detail.reporter && detail.reporter.workspace && detail.reporter.workspace.name) || '—')
            ),
        detail.decisionReason
          ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'دلیل تصمیم: ' + detail.decisionReason }))
          : null,
        evidenceBlock(detail.evidence),
        sectionTitle('اقدام مدیریتی روی محتوا'),
        moderationButtons.length
          ? h('div', { class: 'btn-row' }, moderationButtons)
          : h('p', { class: 'muted', text: 'برای این نوع محتوا اقدام مدیریتی تعریف نشده است.' }),
        sectionTitle('تصمیم گزارش'),
        transitionButtons.length
          ? h('div', { class: 'btn-row' }, transitionButtons,
              D.button('اختصاص / تغییر مسئول', { variant: 'ghost', small: true, onclick: () => assign(detail, modal) }))
          : h('div', { class: 'btn-row' },
              D.button('اختصاص / تغییر مسئول', { variant: 'ghost', small: true, onclick: () => assign(detail, modal) })),
        sectionTitle('تاریخچهٔ گزارش'),
        timelineBlock(detail.timeline || [])
      ]);
      if (modal.panel && modal.panel.querySelector) {
        if (entity.title) {
          const title = modal.panel.querySelector('h2');
          if (title) title.textContent = 'گزارش: ' + entity.title;
        }
        // The placeholder subtitle belongs to the loading state only.
        const subtitle = modal.panel.querySelector('.modal-sub');
        if (subtitle) subtitle.textContent = 'شناسهٔ گزارش: ' + String(detail.id).slice(0, 8);
      }
    }

    async function transition(detail, action, modal) {
      if (action === 'start_review') {
        try {
          await env.client.post(decisionPath(detail.id, action), { action: action, reason: '' });
          if (D.toast) D.toast('گزارش به وضعیت در حال بررسی منتقل شد.', 'success');
          modal.close();
          await draw();
        } catch (error) {
          S.fail(error);
        }
        return;
      }
      const options = moderationActionsFor(detail.entityType);
      const done = await decisionDialog(env, {
        title: ACTION_LABEL[action] || action,
        subtitle: (detail.entity && detail.entity.title) || '',
        path: decisionPath(detail.id, action),
        action: action,
        destructive: action === 'reject',
        danger: action === 'reject',
        allowModeration: action === 'accept' && options.length > 0,
        moderationOptions: options,
        message: action === 'reject'
          ? 'رد گزارش هیچ تغییری در محتوای گزارش‌شده ایجاد نمی‌کند.'
          : action === 'reopen'
            ? 'بازگشایی فقط با دلیل ثبت‌شده انجام می‌شود و در تاریخچه می‌ماند.'
            : '',
        onDone: async () => {
          modal.close();
          await draw();
        }
      });
      return done;
    }

    async function contentAction(detail, action, modal) {
      const done = await decisionDialog(env, {
        title: (MODERATION_LABEL[action] || action) + ' — ' + ((detail.entity && detail.entity.title) || ''),
        subtitle: 'اقدام روی محتوای گزارش‌شده',
        path: '/admin/reports/' + encodeURIComponent(detail.id) + '/content-action',
        action: action,
        destructive: true,
        danger: ['reject', 'revoke', 'suspend'].includes(action),
        message: 'این اقدام از سرویس مدیریت محتوای موجود استفاده می‌کند و سوابق آموزشی، نسخه‌ها و نمرات را حذف نمی‌کند.',
        onDone: async () => {
          modal.close();
          await draw();
        }
      });
      return done;
    }

    function assign(detail, modal) {
      return new Promise((resolve) => {
        const reason = D.textarea({ rows: 2, placeholder: 'دلیل یا یادداشت اختصاص (اختیاری)' });
        const select = D.select([{ value: '', label: 'بدون مسئول' }], detail.assignedTo || '');
        const errorHost = h('div');
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };

        const confirm = D.button('ثبت اختصاص', {
          variant: 'secondary',
          onclick: async () => {
            errorHost.textContent = '';
            D.setBusy(confirm, true);
            try {
              await env.client.post('/admin/reports/' + encodeURIComponent(detail.id) + '/assign', {
                assigneeId: select.value || '',
                reason: String(reason.value || '').trim()
              });
              finish(true);
              m.close();
              if (D.toast) D.toast('مسئول بررسی گزارش ثبت شد.', 'success');
              modal.close();
              await draw();
            } catch (error) {
              errorHost.appendChild(env.errorBox((error && error.message) || 'ثبت اختصاص انجام نشد.'));
              D.setBusy(confirm, false);
            }
          }
        });

        const m = D.modal({
          title: 'اختصاص گزارش',
          subtitle: (detail.entity && detail.entity.title) || '',
          onClose: () => finish(false),
          footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
        });
        D.append(m.body, [D.field('مسئول بررسی', select), D.field('یادداشت', reason), errorHost]);

        env.client.get('/admin/reports/assignees').then((result) => {
          const items = (result && result.items) || [];
          items.forEach((item) => {
            const option = root.document.createElement('option');
            option.value = item.id;
            option.textContent = item.name || item.email || item.id;
            if (item.id === detail.assignedTo) option.selected = true;
            select.appendChild(option);
          });
        }).catch((error) => {
          errorHost.appendChild(env.errorBox((error && error.message) || 'بارگذاری فهرست مدیران ممکن نشد.'));
        });
      });
    }

    function fact(label, value) {
      return h('div', { class: 'detail-fact' }, h('span', { class: 'sub', text: label }), h('strong', { text: value }));
    }

    function sectionTitle(text) {
      return h('h3', { class: 'section-title', text: text });
    }

    function evidenceBlock(evidence) {
      const hasEvidence = evidence && typeof evidence === 'object' && Object.keys(evidence).length > 0;
      return h('div', null,
        sectionTitle('شواهد'),
        hasEvidence
          ? h('pre', { class: 'muted small', text: JSON.stringify(evidence, null, 2) })
          : h('p', { class: 'muted', text: 'شاهد یا فراداده‌ای ثبت نشده است.' })
      );
    }

    function timelineBlock(items) {
      if (!items.length) return h('p', { class: 'muted', text: 'رویدادی برای این گزارش ثبت نشده است.' });
      return h('ul', { class: 'timeline' }, items.map((item) => h('li', null,
        h('span', { text: (ACTION_LABEL[item.action] || item.action) + (item.actorName ? ' — ' + item.actorName : '') }),
        item.reason ? h('span', { class: 'sub', text: item.reason }) : null,
        h('span', { class: 'sub', text: item.createdAt ? U.formatDateTime(item.createdAt) : '' })
      )));
    }

    search.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    });
    [status, severity, entityType, sort].forEach((control) => control.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    }));

    env.setView(host, [
      env.pageHead('گزارش‌ها و تخلفات', 'یک صندوق ورودی برای گزارش سؤال‌ها، آزمون‌های اشتراکی و بازی‌ها؛ بررسی، اختصاص و تصمیم با دلیل و تاریخچه.', [refresh]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'صندوق گزارش‌ها' }), countBadge),
        h('div', { class: 'toolbar' }, search, status, severity, entityType, sort),
        chips,
        listHost)
    ]);
    return draw();
  }

  /**
   * One dialog for a decision: the mandatory reason, the scoped password
   * confirmation and — for an acceptance — an optional moderation action on the
   * reported content. The API re-checks everything after this.
   */
  function decisionDialog(env, options) {
    return new Promise((resolve) => {
      const reason = D.textarea({ rows: 3, placeholder: 'دلیل این تصمیم (حداقل ۳ نویسه)' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const moderation = options.allowModeration
        ? D.select([{ value: '', label: 'بدون اقدام روی محتوا' }].concat(
            (options.moderationOptions || []).map((action) => ({ value: action, label: MODERATION_LABEL[action] || action }))
          ), '')
        : null;
      const errorHost = h('div');
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; resolve(value); } };

      const confirm = D.button('تأیید', {
        variant: options.danger ? 'danger' : 'secondary',
        onclick: async () => {
          errorHost.textContent = '';
          const note = String(reason.value || '').trim();
          if (note.length < 3) {
            errorHost.appendChild(env.errorBox('ثبت دلیل این تصمیم الزامی است.'));
            return;
          }
          if (!password.value) {
            errorHost.appendChild(env.errorBox('گذرواژه مدیر کل را برای تأیید وارد کنید.'));
            return;
          }
          D.setBusy(confirm, true);
          try {
            const grant = await env.client.post('/admin/reauth', { password: password.value, scope: SCOPE });
            const body = { action: options.action, reason: note };
            if (moderation && moderation.value) {
              body.moderationAction = moderation.value;
              body.moderationReason = note;
            }
            await env.client.post(options.path, body, { headers: { 'x-admin-reauth': grant && grant.token } });
            finish(true);
            m.close();
            if (D.toast) D.toast('تصمیم مدیریتی ثبت شد.', 'success');
            if (options.onDone) await options.onDone();
          } catch (error) {
            errorHost.appendChild(env.errorBox((error && error.message) || 'عملیات انجام نشد.'));
            D.setBusy(confirm, false);
          }
        }
      });

      const m = D.modal({
        title: options.title || 'تأیید تصمیم مدیریتی',
        subtitle: options.subtitle || '',
        onClose: () => finish(false),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        options.message
          ? h('div', { class: options.destructive ? 'notice notice-warn' : 'notice notice-info' }, h('span', { text: options.message }))
          : null,
        D.field('دلیل تصمیم (در تاریخچه و گزارش مدیریتی ثبت می‌شود) *', reason),
        moderation ? D.field('اقدام روی محتوای گزارش‌شده', moderation) : null,
        D.field('گذرواژه فعلی مدیر کل', password),
        env.infoBox('تأیید فقط برای همین عملیات و چند دقیقه معتبر است و در تاریخچهٔ گزارش ثبت می‌شود.'),
        errorHost
      ]);
    });
  }

  CM.superAdminReports = {
    render: render,
    buildQuery: buildQuery,
    statusMeta: statusMeta,
    severityMeta: severityMeta,
    entityMeta: entityMeta,
    availableActions: availableActions,
    moderationActionsFor: moderationActionsFor,
    decisionPath: decisionPath,
    ACTION_LABEL: ACTION_LABEL,
    SCOPE: SCOPE
  };
})(typeof window !== 'undefined' ? window : globalThis);
