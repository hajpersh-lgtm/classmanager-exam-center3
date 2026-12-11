/*
 * Server mode — super admin administration of the shared game directory.
 *
 * The directory, detail, secure preview and the review workflow (approve,
 * reject, suspend, re-enable, revoke) all talk to the real API. A decision
 * always asks for the scoped re-authentication and, for a rejection, suspension
 * or revocation, a written reason. The preview reuses the existing sandboxed
 * HTML5 player and its short-lived content token — no second execution path.
 *
 * The server re-checks the role, the permission, the token and the reason; this
 * module only decides what the interface shows.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const SCOPE = 'game.moderate';

  const STATUS = {
    draft: { label: 'پیش‌نویس', tone: 'gray' },
    published: { label: 'منتشرشده', tone: 'green' },
    archived: { label: 'بایگانی', tone: 'gray' }
  };

  const MODERATION = {
    approved: { label: 'تأییدشده', tone: 'green' },
    rejected: { label: 'ردشده', tone: 'red' },
    suspended: { label: 'تعلیق‌شده', tone: 'red' },
    revoked: { label: 'لغوشده توسط مدیر', tone: 'red' }
  };

  const SORTS = [
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'updatedAt:desc', label: 'آخرین تغییر' },
    { value: 'title:asc', label: 'عنوان (الفبا)' },
    { value: 'publishedAt:desc', label: 'تازه‌ترین انتشار' }
  ];

  const ACTIONS = {
    approve: { label: 'تأیید', destructive: false, danger: false },
    reenable: { label: 'فعال‌سازی مجدد', destructive: false, danger: false },
    reject: { label: 'رد', destructive: true, danger: true },
    suspend: { label: 'تعلیق', destructive: true, danger: true },
    revoke: { label: 'لغو انتشار', destructive: true, danger: true }
  };

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function moderationMeta(status) {
    return MODERATION[status] || { label: 'بدون تصمیم مدیریتی', tone: 'gray' };
  }

  function isPublic(detail) {
    return !!detail && detail.status === 'published' && detail.visibility === 'shared';
  }

  /** Which review actions the current state permits. */
  function availableActions(detail) {
    if (!isPublic(detail)) return [];
    const mod = detail.moderationStatus || '';
    const out = [];
    if (['', 'rejected', 'revoked'].includes(mod)) out.push('approve');
    if (['suspended', 'revoked'].includes(mod)) out.push('reenable');
    if (mod !== 'rejected') out.push('reject');
    if (mod !== 'suspended') out.push('suspend');
    if (mod !== 'revoked') out.push('revoke');
    return out;
  }

  function moderationRequest(detail, action, reason) {
    const path = '/admin/games/' + encodeURIComponent((detail && detail.id) || '') + '/moderate';
    const note = String(reason == null ? '' : reason).trim();
    const meta = ACTIONS[action];
    if (!meta) return { ok: false, scope: SCOPE, path, body: {}, errors: ['عملیات معتبر نیست.'] };
    if (meta.destructive && note.length < 3) {
      return { ok: false, scope: SCOPE, path, body: {}, errors: ['ثبت دلیل این تصمیم الزامی است.'] };
    }
    return { ok: true, scope: SCOPE, path, body: { action: action, reason: note }, errors: [] };
  }

  function buildQuery(filters) {
    const source = filters || {};
    const parts = String(source.sort || 'createdAt:desc').split(':');
    return S.buildQuery({
      q: source.q,
      status: source.status,
      visibility: source.visibility,
      format: source.format,
      moderation: source.moderation,
      grade: source.grade,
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

  // ------------------------------------------------------------------ render

  function render(host, options) {
    const env = S.normalizeEnv(options);
    const state = env.state;
    let page = 1;

    const search = D.input({ placeholder: 'عنوان، درس یا موضوع', value: state.adminGameSearch || '', 'aria-label': 'جست‌وجوی بازی' });
    const status = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(STATUS).map((key) => ({ value: key, label: STATUS[key].label }))),
      state.adminGameStatus || ''
    );
    const visibility = D.select(
      [{ value: '', label: 'همه مالکیت‌ها' }, { value: 'shared', label: 'اشتراکی' }, { value: 'private', label: 'شخصی' }],
      state.adminGameVisibility || ''
    );
    const format = D.select(
      [{ value: '', label: 'همه قالب‌ها' }, { value: 'native', label: 'بومی' }, { value: 'html5', label: 'HTML5' }],
      state.adminGameFormat || ''
    );
    const moderation = D.select(
      [
        { value: '', label: 'همه تصمیم‌ها' },
        { value: 'blocked', label: 'مسدودشده (همه تصمیم‌های منفی)' },
        { value: 'none', label: 'بدون تصمیم' },
        { value: 'approved', label: 'تأییدشده' },
        { value: 'rejected', label: 'ردشده' },
        { value: 'suspended', label: 'تعلیق‌شده' },
        { value: 'revoked', label: 'لغوشده توسط مدیر' }
      ],
      state.adminGameModeration || ''
    );
    const grade = D.select(gradeOptions(), state.adminGameGrade || '');
    const sort = D.select(SORTS, state.adminGameSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row' });
    const listHost = h('div');
    const refresh = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() });

    function filters() {
      state.adminGameSearch = search.value.trim();
      state.adminGameStatus = status.value;
      state.adminGameVisibility = visibility.value;
      state.adminGameFormat = format.value;
      state.adminGameModeration = moderation.value;
      state.adminGameGrade = grade.value;
      state.adminGameSort = sort.value;
      // «مسدودشده» is a moderation group, not a publication status: sending it
      // as `status` made the backend ignore it and list every game.
      const blocked = moderation.value === 'blocked';
      return {
        q: search.value,
        status: blocked ? '' : status.value,
        visibility: visibility.value,
        format: format.value,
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
        [['moderated', 'مسدودشده', counts.moderated || 0]]
      );
      entries.forEach((entry) => {
        const blocked = moderation.value === 'blocked';
        const active = entry[0] === 'moderated' ? blocked : !blocked && status.value === entry[0];
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip-btn' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          onclick: () => {
            page = 1;
            if (entry[0] === 'moderated') {
              status.value = '';
              moderation.value = 'blocked';
            } else {
              status.value = entry[0];
              if (moderation.value === 'blocked') moderation.value = '';
            }
            draw().catch(S.fail);
          }
        }, h('span', { text: entry[1] }), h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })));
      });
    }

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بازی‌ها…' }));
      let result;
      try {
        result = await env.client.get('/admin/games' + buildQuery(filters()));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' },
          h('span', { text: (error && error.message) || 'بارگذاری بازی‌ها ممکن نشد.' }),
          D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => draw().catch(S.fail) })
        ));
        return;
      }
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' بازی';
      renderChips(result.counts || {});
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState('بازی‌ای با این فیلتر پیدا نشد.', 'بازی‌های معلمان، اشتراکی و بومی، اینجا نمایش داده می‌شوند.'));
        return;
      }
      listHost.appendChild(D.dataTable({
        columns: [
          {
            title: 'بازی',
            render: (row) => h('div', null,
              h('span', { class: 'row-title', text: row.title || 'بدون عنوان' }),
              h('span', { class: 'sub', text: [row.grade, row.subject, row.chapter].filter(Boolean).join(' · ') || 'بدون طبقه‌بندی' })
            )
          },
          {
            title: 'سازنده',
            render: (row) => h('div', null,
              h('span', { text: (row.owner && row.owner.name) || '—' }),
              h('span', { class: 'sub', text: (row.owner && row.owner.workspace && row.owner.workspace.name) || '' })
            )
          },
          {
            title: 'قالب',
            render: (row) => h('div', { class: 'inline' },
              D.badge(row.format === 'html5' ? 'HTML5' : 'بومی', 'blue'),
              D.badge(row.resultMode === 'server_verified' ? 'نتیجهٔ سرور' : row.resultMode === 'self_reported' ? 'خودگزارش' : 'بدون نتیجه', 'gray')
            )
          },
          {
            title: 'وضعیت',
            render: (row) => {
              const meta = statusMeta(row.status);
              return h('div', { class: 'inline' },
                D.badge(row.visibility === 'shared' ? 'اشتراکی' : 'شخصی', row.visibility === 'shared' ? 'green' : 'gray'),
                D.badge(meta.label, meta.tone),
                row.moderationStatus ? D.badge(moderationMeta(row.moderationStatus).label, moderationMeta(row.moderationStatus).tone) : null
              );
            }
          },
          {
            title: 'استفاده',
            render: (row) => h('div', null,
              h('span', { text: U.faNum((row.usage && row.usage.assignments) || 0) + ' تکلیف' }),
              h('span', { class: 'sub', text: U.faNum((row.usage && row.usage.attempts) || 0) + ' تلاش' })
            )
          },
          {
            title: 'عملیات',
            render: (row) => h('div', { class: 'inline' },
              D.button('نمایش', { variant: 'ghost', small: true, onclick: () => openDetail(row.id) }),
              D.button('پیش‌نمایش', { variant: 'ghost', small: true, onclick: () => openPreview(row.id, row.title) })
            )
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
        title: 'جزئیات بازی',
        subtitle: 'در حال بارگذاری…',
        wide: true,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
      });
      modal.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' }));
      let detail;
      try {
        detail = await env.client.get('/admin/games/' + encodeURIComponent(id));
      } catch (error) {
        env.setView(modal.body, [env.errorBox((error && error.message) || 'بارگذاری جزئیات ممکن نشد.')]);
        return;
      }
      modal.body.textContent = '';
      const meta = statusMeta(detail.status);
      const mod = moderationMeta(detail.moderationStatus);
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
          D.badge(detail.format === 'html5' ? 'HTML5' : 'بومی', 'blue'),
          D.badge(detail.visibility === 'shared' ? 'اشتراکی' : 'شخصی', detail.visibility === 'shared' ? 'green' : 'gray'),
          D.badge(meta.label, meta.tone),
          detail.moderationStatus ? D.badge(mod.label, mod.tone) : null
        ),
        h('div', { class: 'teacher-detail-grid' },
          fact('سازنده', (detail.owner && detail.owner.name) || '—'),
          fact('فضای کاری', (detail.owner && detail.owner.workspace && detail.owner.workspace.name) || '—'),
          fact('پایه', detail.grade || '—'),
          fact('درس', detail.subject || '—'),
          fact('نوع بازی', detail.gameType || '—'),
          fact('دشواری', detail.difficulty || '—'),
          fact('مدت', U.faNum(detail.estimatedMinutes || 0) + ' دقیقه'),
          fact('نسخه', 'نسخه ' + U.faNum(detail.version || 1)),
          fact('تاریخ انتشار', detail.publishedAt ? U.formatDateTime(detail.publishedAt) : '—'),
          fact('مدل نتیجه', detail.resultMode === 'server_verified' ? 'تأیید سرور' : detail.resultMode === 'self_reported' ? 'خودگزارش‌شده' : 'بدون نتیجه')
        ),
        detail.moderationReason
          ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'دلیل تصمیم مدیریتی: ' + detail.moderationReason }))
          : null,
        sectionTitle('مصرف واقعی'),
        h('div', { class: 'stat-grid' },
          D.statCard('تکالیف', U.faNum(detail.usage.assignments || 0), 'کل تکالیف این بازی', 'clipboard', 'blue'),
          D.statCard('تلاش‌ها', U.faNum(detail.usage.attempts || 0), 'تلاش‌های دانش‌آموز', 'chart', 'violet'),
          D.statCard('تکمیل‌شده', U.faNum(detail.usage.completed || 0), 'تلاش با نتیجهٔ نهایی', 'check', 'green')
        ),
        sectionTitle('بستهٔ بازی'),
        detail.package
          ? h('div', { class: 'teacher-detail-grid' },
              fact('نام فایل', detail.package.originalName || '—'),
              fact('نوع', detail.package.kind === 'html' ? 'فایل HTML' : 'بستهٔ ZIP'),
              fact('نقطهٔ ورود', detail.package.entryPath || '—'),
              fact('تعداد فایل', U.faNum(detail.package.fileCount || 0)),
              fact('حجم', Math.round((detail.package.sizeBytes || 0) / 1024) + ' کیلوبایت'),
              fact('اعتبارسنجی', (detail.package.validation && detail.package.validation.status) === 'failed' ? 'ناموفق' : 'موفق')
            )
          : h('p', { class: 'muted', text: detail.format === 'html5' ? 'بستهٔ بازی در دسترس نیست.' : 'این بازی بومی است و بستهٔ HTML5 ندارد.' }),
        sectionTitle('نسخه‌ها'),
        detail.versions.length
          ? D.dataTable({
              columns: [
                { title: 'نسخه', render: (row) => U.faNum(row.version) + (row.current ? ' (جاری)' : '') },
                { title: 'سازنده', render: (row) => row.designerName || '—' },
                { title: 'تاریخ', render: (row) => (row.publishedAt ? U.formatDateTime(row.publishedAt) : '—') }
              ],
              rows: detail.versions
            })
          : h('p', { class: 'muted', text: 'نسخه‌ای ثبت نشده است.' }),
        sectionTitle('تکالیف اخیر'),
        detail.assignments.length
          ? D.dataTable({
              columns: [
                { title: 'عنوان', render: (row) => row.title || '—' },
                { title: 'وضعیت', render: (row) => D.badge(row.status === 'active' ? 'فعال' : row.status, row.status === 'active' ? 'green' : 'gray') },
                { title: 'کلاس / دانش‌آموز', render: (row) => U.faNum(row.classCount) + ' / ' + U.faNum(row.studentCount) },
                { title: 'تاریخ', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') }
              ],
              rows: detail.assignments
            })
          : h('p', { class: 'muted', text: 'تکلیفی برای این بازی ثبت نشده است.' }),
        actionButtons.length ? h('div', { class: 'btn-row' }, actionButtons) : null
      ]);
      if (detail.title && modal.panel && modal.panel.querySelector) {
        const title = modal.panel.querySelector('h2');
        if (title) title.textContent = detail.title;
      }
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
        title: spec.label + ' بازی',
        subtitle: detail.title,
        message: action === 'reject'
          ? 'بازی از بانک عمومی خارج می‌شود؛ محتوا، تکالیف، تلاش‌ها و نمرات دانش‌آموزان حفظ می‌شوند.'
          : action === 'suspend'
            ? 'بازی موقتاً از بانک عمومی خارج می‌شود و تا فعال‌سازی مجدد در دسترس نیست.'
            : action === 'revoke'
              ? 'دسترسی عمومی بازی لغو می‌شود؛ محتوا، نسخه‌ها و سوابق حفظ می‌شوند.'
              : 'این بازی دوباره در بانک عمومی نمایش داده می‌شود.',
        confirmText: spec.label,
        successMessage: 'تصمیم مدیریتی برای بازی ثبت شد.',
        onDone: async () => {
          if (modal) modal.close();
          await draw();
        }
      });
      return done;
    }

    function openPreview(id, title) {
      env.client.get('/admin/games/' + encodeURIComponent(id) + '/preview').then((preview) => {
        const modal = D.modal({
          title: 'پیش‌نمایش: ' + (preview.title || title || ''),
          subtitle: preview.format === 'html5'
            ? 'بازی در محیط ایزوله اجرا می‌شود و به داده‌های اپلیکیشن دسترسی ندارد.'
            : 'پیش‌نمایش محتوای بازی بومی',
          wide: true,
          footer: [D.button('بستن پیش‌نمایش', { variant: 'ghost', onclick: () => close() })]
        });
        // One close() serves both branches: a native game has no frame and no
        // message listener, so the holders must exist (and be checked) before
        // the native branch returns.
        let frame = null;
        let onMessage = null;
        function close() {
          if (onMessage) root.removeEventListener('message', onMessage);
          if (frame) frame.setAttribute('src', 'about:blank');
          modal.close();
        }
        if (preview.format !== 'html5') {
          const stages = (preview.content && preview.content.stages) || [];
          env.setView(modal.body, [
            h('p', { text: preview.instructions || 'بدون راهنما' }),
            stages.length
              ? h('ol', { class: 'preview-list' }, stages.map((stage) => h('li', null,
                  h('span', { text: stage.title || stage.type || 'مرحله' }),
                  h('span', { class: 'sub', text: U.faNum(Number(stage.points) || 0) + ' نمره' })
                )))
              : h('p', { class: 'muted', text: 'مرحله‌ای ثبت نشده است.' })
          ]);
          return;
        }
        const previewAttemptId = root.crypto && root.crypto.randomUUID
          ? root.crypto.randomUUID()
          : '00000000-0000-0000-0000-000000000000';
        frame = h('iframe', {
          class: 'game-html5-frame',
          sandbox: 'allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads',
          title: 'پیش‌نمایش بازی',
          src: preview.contentUrl + '?nonce=' + encodeURIComponent(preview.nonce) + '&attemptId=' + encodeURIComponent(previewAttemptId)
        });
        const statusLine = h('div', { class: 'muted small', text: 'در انتظار پیام آماده‌شدن بازی…' });
        onMessage = function (event) {
          if (event.source !== frame.contentWindow) return;
          const data = event.data;
          if (!data || typeof data !== 'object' || data.channel !== 'xdars-game' || data.version !== 1) return;
          if (data.nonce !== preview.nonce || data.attemptId !== previewAttemptId) return;
          if (data.type === 'game_ready') statusLine.textContent = 'بازی آماده است.';
          if (data.type === 'game_progress') statusLine.textContent = 'پیشرفت: ' + U.faNum(Number((data.payload || {}).percent) || 0) + '٪';
          if (data.type === 'game_completed' || data.type === 'game_score') statusLine.textContent = 'بازی پیام پایان فرستاد.';
          if (data.type === 'game_error') statusLine.textContent = 'خطای بازی: ' + String((data.payload || {}).message || 'نامشخص');
        };
        root.addEventListener('message', onMessage);
        D.append(modal.body, [frame, statusLine]);
      }).catch((error) => S.fail(error));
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
    [status, visibility, format, moderation, grade, sort].forEach((control) => control.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    }));

    env.setView(host, [
      env.pageHead('بازی‌های آموزشی', 'همهٔ بازی‌های معلمان؛ بازبینی، پیش‌نمایش امن و تصمیم مدیریتی با دلیل و گزارش.', [refresh]),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست بازی‌ها' }), countBadge),
        h('div', { class: 'toolbar' }, search, status, visibility, format, moderation, grade, sort),
        chips,
        listHost)
    ]);
    return draw();
  }

  CM.superAdminGames = {
    render: render,
    buildQuery: buildQuery,
    moderationRequest: moderationRequest,
    statusMeta: statusMeta,
    moderationMeta: moderationMeta,
    availableActions: availableActions,
    SCOPE: SCOPE
  };
})(typeof window !== 'undefined' ? window : globalThis);
