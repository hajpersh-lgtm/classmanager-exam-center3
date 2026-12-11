/*
 * Server mode — super admin support inbox & announcement publisher.
 *
 * The inbox lists every teacher ticket with search, filters and pagination,
 * and opens the full conversation (internal notes included) with assignment,
 * status transitions and replies. The announcement screen publishes a
 * platform-wide notice to the selected recipient scope; the API requires the
 * support permission, the scoped re-authentication and a written reason.
 *
 * Nothing here is access control: every route is re-authorised server-side.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const STATUS = {
    open: { label: 'باز', tone: 'amber' },
    in_progress: { label: 'در حال بررسی', tone: 'blue' },
    waiting_teacher: { label: 'در انتظار معلم', tone: 'violet' },
    resolved: { label: 'حل‌شده', tone: 'green' },
    closed: { label: 'بسته', tone: 'gray' }
  };

  const PRIORITY = {
    low: { label: 'کم', tone: 'gray' },
    normal: { label: 'عادی', tone: 'blue' },
    high: { label: 'زیاد', tone: 'amber' },
    urgent: { label: 'فوری', tone: 'red' }
  };

  const CATEGORY = {
    exam: 'آزمون و تصحیح',
    technical: 'مشکل فنی',
    account: 'حساب و ورود',
    billing: 'اعتبار و اشتراک',
    content: 'محتوا و بانک سؤال',
    other: 'سایر'
  };

  const AUDIENCE = {
    teachers: 'همهٔ معلمان فعال',
    admins: 'مدیران سامانه'
  };

  const EVENT_LABEL = {
    created: 'ایجاد درخواست',
    teacher_reply: 'پاسخ معلم',
    teacher_reopened: 'بازگشایی توسط معلم',
    admin_reply: 'پاسخ پشتیبانی',
    internal_note: 'یادداشت داخلی',
    status_changed: 'تغییر وضعیت',
    assigned: 'اختصاص به مسئول',
    unassigned: 'حذف مسئول'
  };

  const SORTS = [
    { value: 'createdAt:desc', label: 'تازه‌ترین' },
    { value: 'createdAt:asc', label: 'قدیمی‌ترین' },
    { value: 'updatedAt:desc', label: 'آخرین فعالیت' },
    { value: 'priority:desc', label: 'فوری‌ترین' }
  ];

  const REAUTH_SCOPE = 'announcement.publish';

  /** Set by a notification before the support tab is opened. */
  let pendingTicket = '';

  function statusMeta(status) {
    return STATUS[status] || { label: status || '—', tone: 'gray' };
  }

  function priorityMeta(priority) {
    return PRIORITY[priority] || { label: priority || '—', tone: 'gray' };
  }

  function categoryLabel(category) {
    return CATEGORY[category] || 'سایر';
  }

  function buildQuery(filters) {
    const source = filters || {};
    const parts = String(source.sort || 'createdAt:desc').split(':');
    return S.buildQuery({
      q: source.q,
      status: source.status,
      priority: source.priority,
      category: source.category,
      assignedTo: source.assignedTo,
      sort: parts[0],
      order: parts[1],
      page: source.page,
      pageSize: source.pageSize
    });
  }

  function open(ticketId) {
    pendingTicket = String(ticketId || '');
  }

  // ------------------------------------------------------------------ inbox

  function render(host, options) {
    const env = S.normalizeEnv(options);
    const state = env.state;
    let page = 1;

    const search = D.input({ placeholder: 'موضوع، شناسه یا نام معلم', value: state.adminSupportSearch || '', 'aria-label': 'جست‌وجوی درخواست' });
    const status = D.select(
      [{ value: '', label: 'همه وضعیت‌ها' }].concat(Object.keys(STATUS).map((key) => ({ value: key, label: STATUS[key].label }))),
      state.adminSupportStatus || ''
    );
    const priority = D.select(
      [{ value: '', label: 'همه اولویت‌ها' }].concat(Object.keys(PRIORITY).map((key) => ({ value: key, label: PRIORITY[key].label }))),
      state.adminSupportPriority || ''
    );
    const category = D.select(
      [{ value: '', label: 'همه دسته‌ها' }].concat(Object.keys(CATEGORY).map((key) => ({ value: key, label: CATEGORY[key] }))),
      state.adminSupportCategory || ''
    );
    const assigned = D.select(
      [
        { value: '', label: 'همه مسئول‌ها' },
        { value: 'me', label: 'اختصاص‌یافته به من' },
        { value: 'none', label: 'بدون مسئول' }
      ],
      state.adminSupportAssigned || ''
    );
    const sort = D.select(SORTS, state.adminSupportSort || 'createdAt:desc');
    const countBadge = D.badge('—', 'violet');
    const chips = h('div', { class: 'chip-row' });
    const listHost = h('div');
    const refresh = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw().catch(S.fail) });

    function filters() {
      state.adminSupportSearch = search.value.trim();
      state.adminSupportStatus = status.value;
      state.adminSupportPriority = priority.value;
      state.adminSupportCategory = category.value;
      state.adminSupportAssigned = assigned.value;
      state.adminSupportSort = sort.value;
      return {
        q: search.value,
        status: status.value,
        priority: priority.value,
        category: category.value,
        assignedTo: assigned.value,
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
        const active = (state.adminSupportStatus || '') === entry[0];
        chips.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: 'chip-btn' + (active ? ' active' : ''),
              'aria-pressed': active ? 'true' : 'false',
              onclick: () => {
                state.adminSupportStatus = entry[0];
                status.value = entry[0];
                page = 1;
                draw().catch(S.fail);
              }
            },
            h('span', { text: entry[1] }),
            h('span', { class: 'chip-count', text: U.faNum(entry[2] || 0) })
          )
        );
      });
    }

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری درخواست‌ها…' }));
      let result;
      try {
        result = await env.client.get('/admin/support/tickets' + buildQuery(filters()));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(
          h(
            'div',
            { class: 'notice notice-error', role: 'alert' },
            h('span', { text: (error && error.message) || 'بارگذاری درخواست‌ها ممکن نشد.' }),
            D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => draw().catch(S.fail) })
          )
        );
        return;
      }
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' درخواست';
      renderChips(result.counts || {});
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState('درخواستی با این فیلتر پیدا نشد.', 'درخواست‌های پشتیبانی معلمان اینجا نمایش داده می‌شود.'));
        return;
      }
      listHost.appendChild(
        D.dataTable({
          columns: [
            {
              title: 'درخواست',
              render: (row) =>
                h(
                  'div',
                  null,
                  h('span', { class: 'inline' }, D.badge(statusMeta(row.status).label, statusMeta(row.status).tone), h('span', { class: 'row-title', text: row.subject })),
                  h('span', {
                    class: 'sub',
                    text: [categoryLabel(row.category), row.teacher && row.teacher.name, row.workspaceName].filter(Boolean).join(' · ')
                  })
                )
            },
            {
              title: 'اولویت',
              render: (row) => D.badge(priorityMeta(row.priority).label, priorityMeta(row.priority).tone)
            },
            {
              title: 'مسئول',
              render: (row) => (row.assignee ? h('span', { text: row.assignee.name || '—' }) : D.badge('بدون مسئول', 'gray'))
            },
            {
              title: 'آخرین فعالیت',
              render: (row) => h('span', { text: row.lastActivityAt ? U.formatDateTime(row.lastActivityAt) : '—' })
            },
            {
              title: 'عملیات',
              render: (row) => D.button('بررسی', { variant: 'ghost', small: true, onclick: () => openDetail(row.id) })
            }
          ],
          rows: rows
        })
      );
      if ((result.totalPages || 1) > 1) {
        listHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              draw().catch(S.fail);
            }
          })
        );
      }
    }

    async function openDetail(id) {
      const modal = D.modal({
        title: 'جزئیات درخواست پشتیبانی',
        subtitle: 'در حال بارگذاری…',
        wide: true,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
      });
      modal.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
      let detail;
      try {
        detail = await env.client.get('/admin/support/tickets/' + encodeURIComponent(id));
      } catch (error) {
        env.setView(modal.body, [env.errorBox((error && error.message) || 'بارگذاری درخواست ممکن نشد.')]);
        return;
      }
      renderDetail(modal, detail, draw);
    }

    function renderDetail(modal, ticket, onChange) {
      const statusMetaValue = statusMeta(ticket.status);
      modal.body.textContent = '';
      D.append(modal.body, [
        h(
          'div',
          { class: 'inline' },
          D.badge(statusMetaValue.label, statusMetaValue.tone),
          D.badge('اولویت: ' + priorityMeta(ticket.priority).label, priorityMeta(ticket.priority).tone),
          D.badge(categoryLabel(ticket.category), 'gray'),
          ticket.assignee ? D.badge('مسئول: ' + (ticket.assignee.name || '—'), 'violet') : D.badge('بدون مسئول', 'gray')
        ),
        h(
          'div',
          { class: 'teacher-detail-grid' },
          fact('شمارهٔ درخواست', String(ticket.id).slice(0, 8)),
          fact('معلم', (ticket.teacher && ticket.teacher.name) || '—'),
          fact('ایمیل', (ticket.teacher && ticket.teacher.email) || '—'),
          fact('فضای کاری', ticket.workspaceName || '—'),
          fact('ثبت', ticket.createdAt ? U.formatDateTime(ticket.createdAt) : '—'),
          fact('آخرین فعالیت', ticket.lastActivityAt ? U.formatDateTime(ticket.lastActivityAt) : '—')
        ),
        h(
          'div',
          { class: 'btn-row' },
          D.button('اختصاص / تغییر مسئول', { variant: 'ghost', small: true, onclick: () => assignDialog(ticket, modal, onChange) })
        ),
        sectionTitle('گفت‌وگو'),
        messageThread(ticket),
        sectionTitle('تاریخچه'),
        timelineBlock(ticket.timeline || []),
        sectionTitle('پاسخ / یادداشت داخلی'),
        replyForm(ticket, modal, onChange)
      ]);
      if (modal.panel) {
        const title = modal.panel.querySelector('h2');
        if (title) title.textContent = ticket.subject;
        const subtitle = modal.panel.querySelector('.modal-sub');
        if (subtitle) subtitle.textContent = statusMetaValue.label + ' · ' + categoryLabel(ticket.category);
      }
    }

    function messageThread(ticket) {
      const messages = ticket.messages || [];
      if (!messages.length) return h('p', { class: 'muted', text: 'پیامی ثبت نشده است.' });
      return h(
        'div',
        { class: 'msg-thread' },
        messages.map((message) =>
          h(
            'div',
            { class: 'msg ' + (message.authorRole === 'admin' ? 'admin' : 'teacher') + (message.internal ? ' internal' : '') },
            h(
              'div',
              { class: 'msg-head' },
              h('strong', { text: message.authorName || (message.authorRole === 'admin' ? 'مدیر' : 'معلم') }),
              message.internal ? D.badge('یادداشت داخلی', 'amber') : null,
              h('span', { class: 'sub', text: message.createdAt ? U.formatDateTime(message.createdAt) : '' })
            ),
            h('p', { class: 'msg-body', text: message.body }),
            attachmentList(ticket.id, message.attachments || [])
          )
        )
      );
    }

    function attachmentList(ticketId, attachments) {
      if (!attachments.length) return null;
      return h(
        'div',
        { class: 'attachment-row' },
        attachments.map((attachment) =>
          h(
            'button',
            { type: 'button', class: 'attachment-chip', onclick: () => downloadAttachment(ticketId, attachment) },
            D.icon('download', 14),
            h('span', { text: attachment.filename || 'تصویر' })
          )
        )
      );
    }

    function replyForm(ticket, modal, onChange) {
      const body = D.textarea({ rows: 3, placeholder: 'پاسخ به معلم یا یادداشت داخلی…' });
      const internal = h('input', { type: 'checkbox' });
      const statusSelect = D.select(
        [{ value: '', label: 'بدون تغییر وضعیت' }].concat(
          (ticket.availableStatuses || []).map((key) => ({ value: key, label: statusMeta(key).label }))
        ),
        ''
      );
      const reason = D.textarea({ rows: 2, placeholder: 'دلیل تغییر وضعیت (برای حل‌شدن یا بستن الزامی است)' });
      const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, class: 'file-input' });
      const errorHost = h('div');
      const send = D.button('ثبت', {
        icon: 'publish',
        onclick: async () => {
          errorHost.textContent = '';
          const text = String(body.value || '').trim();
          if (!text) {
            errorHost.appendChild(env.errorBox('متن پیام را بنویسید.'));
            return;
          }
          D.setBusy(send, true);
          try {
            const attachments = await readFiles(fileInput);
            const payload = { body: text, internal: internal.checked, attachments };
            if (statusSelect.value) {
              payload.status = statusSelect.value;
              payload.reason = String(reason.value || '').trim();
            }
            const result = await env.client.post('/admin/support/tickets/' + encodeURIComponent(ticket.id) + '/messages', payload);
            if (D.toast) D.toast('پیام ثبت شد.', 'success');
            renderDetail(modal, result.item, onChange);
            if (onChange) onChange();
          } catch (error) {
            errorHost.appendChild(env.errorBox((error && error.message) || 'ثبت پیام انجام نشد.'));
          } finally {
            D.setBusy(send, false);
          }
        }
      });
      return h(
        'div',
        { class: 'form-grid' },
        D.field('متن پیام', body),
        h(
          'label',
          { class: 'check-row' },
          internal,
          h('span', { text: 'یادداشت داخلی (برای معلم نمایش داده نمی‌شود)' })
        ),
        D.field('تغییر وضعیت', statusSelect),
        D.field('دلیل تغییر وضعیت', reason),
        D.field('تصویر (اختیاری، حداکثر ۳ فایل)', fileInput, 'PNG، JPEG یا WebP تا ۵ مگابایت'),
        h('div', { class: 'btn-row' }, send),
        errorHost
      );
    }

    function assignDialog(ticket, modal, onChange) {
      const select = D.select([{ value: '', label: 'بدون مسئول' }], ticket.assignedTo || '');
      const note = D.input({ placeholder: 'یادداشت اختصاص (اختیاری)' });
      const errorHost = h('div');
      const confirm = D.button('ثبت اختصاص', {
        variant: 'secondary',
        onclick: async () => {
          errorHost.textContent = '';
          D.setBusy(confirm, true);
          try {
            const result = await env.client.post('/admin/support/tickets/' + encodeURIComponent(ticket.id) + '/assign', {
              assigneeId: select.value || '',
              reason: String(note.value || '').trim()
            });
            if (D.toast) D.toast('مسئول درخواست ثبت شد.', 'success');
            renderDetail(modal, result.item, onChange);
            if (onChange) onChange();
          } catch (error) {
            errorHost.appendChild(env.errorBox((error && error.message) || 'ثبت اختصاص انجام نشد.'));
          } finally {
            D.setBusy(confirm, false);
          }
        }
      });
      const assignModal = D.modal({
        title: 'اختصاص درخواست',
        subtitle: ticket.subject || '',
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => assignModal.close() }), confirm]
      });
      D.append(assignModal.body, [D.field('مسئول بررسی', select), D.field('یادداشت', note), errorHost]);
      env.client
        .get('/admin/support/assignees')
        .then((result) => {
          ((result && result.items) || []).forEach((item) => {
            const option = root.document.createElement('option');
            option.value = item.id;
            option.textContent = item.name || item.email || item.id;
            if (item.id === ticket.assignedTo) option.selected = true;
            select.appendChild(option);
          });
        })
        .catch((error) => errorHost.appendChild(env.errorBox((error && error.message) || 'بارگذاری فهرست مدیران ممکن نشد.')));
    }

    search.addEventListener('change', () => {
      page = 1;
      draw().catch(S.fail);
    });
    [status, priority, category, assigned, sort].forEach((control) =>
      control.addEventListener('change', () => {
        page = 1;
        draw().catch(S.fail);
      })
    );

    env.setView(host, [
      env.pageHead('پشتیبانی', 'درخواست‌های پشتیبانی معلمان؛ جست‌وجو، اختصاص، پاسخ، یادداشت داخلی و تغییر وضعیت.', [refresh]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'صندوق درخواست‌ها' }), countBadge),
        h('div', { class: 'toolbar' }, search, status, priority, category, assigned, sort),
        chips,
        listHost
      )
    ]);

    return draw().then(() => {
      if (pendingTicket) {
        const id = pendingTicket;
        pendingTicket = '';
        openDetail(id);
      }
    });
  }

  // ---------------------------------------------------------- announcements

  function renderAnnouncements(host, options) {
    const env = S.normalizeEnv(options);
    const title = D.input({ placeholder: 'عنوان اطلاعیه' });
    const body = D.textarea({ rows: 4, placeholder: 'متن اطلاعیه…' });
    const audience = D.select(
      Object.keys(AUDIENCE).map((key) => ({ value: key, label: AUDIENCE[key] })),
      'teachers'
    );
    const reason = D.input({ placeholder: 'دلیل انتشار (در گزارش حسابرسی ثبت می‌شود)' });
    const password = D.input({ type: 'password', autocomplete: 'current-password' });
    const errorHost = h('div');
    const listHost = h('div');
    let page = 1;

    async function loadList() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری اطلاعیه‌ها…' }));
      let result;
      try {
        result = await env.client.get('/admin/announcements?page=' + page + '&pageSize=20');
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(env.errorBox((error && error.message) || 'بارگذاری اطلاعیه‌ها ممکن نشد.'));
        return;
      }
      const rows = (result && result.items) || [];
      listHost.textContent = '';
      if (!rows.length) {
        listHost.appendChild(D.emptyState('اطلاعیه‌ای منتشر نشده است.', 'اولین اطلاعیهٔ سامانه را از فرم بالا منتشر کنید.'));
        return;
      }
      listHost.appendChild(
        D.dataTable({
          columns: [
            { title: 'عنوان', render: (row) => h('span', { class: 'row-title', text: row.title }) },
            { title: 'مخاطبان', render: (row) => D.badge(AUDIENCE[row.audience] || row.audience, 'blue') },
            { title: 'گیرندگان', render: (row) => h('span', { text: U.faNum(row.recipientCount) }) },
            { title: 'منتشرکننده', render: (row) => h('span', { text: row.authorName || '—' }) },
            { title: 'تاریخ', render: (row) => h('span', { text: row.createdAt ? U.formatDateTime(row.createdAt) : '—' }) }
          ],
          rows: rows
        })
      );
      if ((result.totalPages || 1) > 1) {
        listHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              loadList().catch(S.fail);
            }
          })
        );
      }
    }

    const publish = D.button('انتشار اطلاعیه', {
      icon: 'publish',
      onclick: async () => {
        errorHost.textContent = '';
        const titleValue = String(title.value || '').trim();
        const bodyValue = String(body.value || '').trim();
        const reasonValue = String(reason.value || '').trim();
        if (titleValue.length < 3) {
          errorHost.appendChild(env.errorBox('عنوان اطلاعیه باید حداقل ۳ نویسه باشد.'));
          return;
        }
        if (!bodyValue) {
          errorHost.appendChild(env.errorBox('متن اطلاعیه را بنویسید.'));
          return;
        }
        if (reasonValue.length < 3) {
          errorHost.appendChild(env.errorBox('دلیل انتشار اطلاعیه الزامی است.'));
          return;
        }
        if (!password.value) {
          errorHost.appendChild(env.errorBox('گذرواژه مدیر کل را برای تأیید وارد کنید.'));
          return;
        }
        D.setBusy(publish, true);
        try {
          const grant = await env.client.post('/admin/reauth', { password: password.value, scope: REAUTH_SCOPE });
          const result = await env.client.post(
            '/admin/announcements',
            { title: titleValue, body: bodyValue, audience: audience.value, reason: reasonValue },
            { headers: { 'x-admin-reauth': grant && grant.token } }
          );
          if (D.toast) D.toast('اطلاعیه برای ' + U.faNum((result.item && result.item.recipientCount) || 0) + ' کاربر منتشر شد.', 'success');
          title.value = '';
          body.value = '';
          reason.value = '';
          password.value = '';
          page = 1;
          await loadList();
        } catch (error) {
          errorHost.appendChild(env.errorBox((error && error.message) || 'انتشار اطلاعیه انجام نشد.'));
        } finally {
          D.setBusy(publish, false);
        }
      }
    });

    env.setView(host, [
      env.pageHead('اطلاعیه‌ها', 'انتشار اطلاعیهٔ سراسری برای معلمان یا مدیران. هر اطلاعیه در صندوق اعلان گیرندگان ثبت می‌شود.'),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'انتشار اطلاعیهٔ جدید' })),
        h(
          'div',
          { class: 'form-grid' },
          D.field('عنوان', title),
          D.field('متن', body),
          D.field('مخاطبان', audience),
          D.field('دلیل انتشار (در گزارش حسابرسی ثبت می‌شود) *', reason),
          D.field('گذرواژه فعلی مدیر کل', password),
          env.infoBox('انتشار برای همهٔ گیرندگان در یک تراکنش انجام می‌شود و تکرار آن اعلان تکراری نمی‌سازد.'),
          h('div', { class: 'btn-row' }, publish),
          errorHost
        )
      ),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'اطلاعیه‌های منتشرشده' })), listHost)
    ]);

    return loadList();
  }

  function fact(label, value) {
    return h('div', { class: 'detail-fact' }, h('span', { class: 'sub', text: label }), h('strong', { text: value }));
  }

  function sectionTitle(text) {
    return h('h3', { class: 'section-title', text: text });
  }

  function timelineBlock(items) {
    if (!items.length) return h('p', { class: 'muted', text: 'رویدادی ثبت نشده است.' });
    return h(
      'ul',
      { class: 'timeline' },
      items.map((item) =>
        h(
          'li',
          { class: item.visibility === 'internal' ? 'internal' : null },
          h(
            'span',
            null,
            (EVENT_LABEL[item.action] || item.action) +
              (item.toStatus ? ' → ' + statusMeta(item.toStatus).label : '') +
              (item.actorName ? ' — ' + item.actorName : '')
          ),
          item.reason ? h('span', { class: 'sub', text: item.reason }) : null,
          h('span', { class: 'sub', text: item.createdAt ? U.formatDateTime(item.createdAt) : '' }),
          item.visibility === 'internal' ? D.badge('داخلی', 'amber') : null
        )
      )
    );
  }

  /**
   * A rejected selection must fail the send, never post the message without
   * the attachment the administrator picked: the caller shows the error and
   * keeps the form so the file can be chosen again.
   */
  function readFiles(input) {
    return new Promise((resolve, reject) => {
      const files = input && input.files ? Array.prototype.slice.call(input.files) : [];
      if (!files.length) return resolve([]);
      if (files.length > 3) return reject(new Error('حداکثر ۳ تصویر می‌توانید پیوست کنید.'));
      const invalid = files.find((file) => !/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024);
      if (invalid) return reject(new Error('فقط تصویر PNG، JPEG یا WebP تا ۵ مگابایت مجاز است.'));
      const out = [];
      let remaining = files.length;
      let failed = false;
      files.forEach((file) => {
        const reader = new root.FileReader();
        reader.onload = () => {
          out.push({ filename: file.name, data: String(reader.result || '') });
          remaining -= 1;
          if (remaining === 0 && !failed) resolve(out);
        };
        reader.onerror = () => {
          failed = true;
          reject(new Error('خواندن فایل پیوست ممکن نشد؛ فایل را دوباره انتخاب کنید.'));
        };
        reader.readAsDataURL(file);
      });
    });
  }

  async function downloadAttachment(ticketId, attachment) {
    const client = CM.serverCtx && CM.serverCtx.state ? CM.serverCtx.state.client : null;
    if (!client) return;
    try {
      const result = await client.download(
        '/admin/support/tickets/' + encodeURIComponent(ticketId) + '/attachments/' + encodeURIComponent(attachment.id)
      );
      const url = root.URL.createObjectURL(result.blob);
      const link = h('a', { href: url, download: attachment.filename || 'attachment', style: { display: 'none' } });
      root.document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => root.URL.revokeObjectURL(url), 1000);
    } catch (error) {
      D.toast((error && error.message) || 'دریافت تصویر ممکن نشد.', 'error');
    }
  }

  CM.superAdminSupport = {
    render,
    renderAnnouncements,
    open,
    readFiles,
    buildQuery,
    statusMeta,
    priorityMeta,
    categoryLabel,
    STATUS,
    PRIORITY,
    CATEGORY,
    AUDIENCE,
    REAUTH_SCOPE
  };
})(typeof window !== 'undefined' ? window : globalThis);
