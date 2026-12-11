/*
 * Server mode — teacher support centre.
 *
 * A teacher raises a request inside their workspace, follows the conversation
 * and its status, and replies. The list is scoped by the server to tickets the
 * signed-in teacher created; this module never decides who may see a ticket.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const STATUS = {
    open: { label: 'باز', tone: 'amber' },
    in_progress: { label: 'در حال بررسی', tone: 'blue' },
    waiting_teacher: { label: 'در انتظار پاسخ شما', tone: 'violet' },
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

  const EVENT_LABEL = {
    created: 'ایجاد درخواست',
    teacher_reply: 'پاسخ شما',
    teacher_reopened: 'بازگشایی درخواست',
    admin_reply: 'پاسخ پشتیبانی',
    status_changed: 'تغییر وضعیت'
  };

  let pendingTicket = '';

  function ctx() {
    return CM.serverCtx;
  }

  function client() {
    return ctx().state.client;
  }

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
    const search = new URLSearchParams();
    if (source.status) search.set('status', source.status);
    if (source.page) search.set('page', String(source.page));
    if (source.pageSize) search.set('pageSize', String(source.pageSize));
    const query = search.toString();
    return query ? '?' + query : '';
  }

  /** Opens a ticket from a notification, then renders the support view. */
  function open(ticketId) {
    pendingTicket = String(ticketId || '');
    if (ctx() && ctx().renderTeacher) return ctx().renderTeacher('support');
    return null;
  }

  function canManage() {
    return ctx() && ctx().state && ctx().state.workspace;
  }

  // ------------------------------------------------------------------ render

  async function render(host) {
    if (!canManage()) {
      ctx().setView(host, [ctx().errorBox('فضای کاری فعال نیست.')]);
      return;
    }
    const state = ctx().state;
    let page = 1;
    let statusFilter = '';

    const listHost = h('div');
    const chips = h('div', { class: 'chip-row' });
    const countBadge = D.badge('—', 'violet');
    const newButton = D.button('درخواست جدید', { icon: 'plus', onclick: () => createDialog(() => draw()) });

    function filters() {
      return { status: statusFilter, page: page, pageSize: 20 };
    }

    function renderChips(counts) {
      chips.textContent = '';
      const entries = [['', 'همه', counts.all || 0]].concat(
        Object.keys(STATUS).map((key) => [key, STATUS[key].label, counts[key] || 0])
      );
      entries.forEach((entry) => {
        const active = statusFilter === entry[0];
        chips.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: 'chip-btn' + (active ? ' active' : ''),
              'aria-pressed': active ? 'true' : 'false',
              onclick: () => {
                statusFilter = entry[0];
                page = 1;
                draw().catch((error) => D.toast(error.message, 'error'));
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
        result = await client().get('/support/tickets' + buildQuery(filters()));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(
          h(
            'div',
            { class: 'notice notice-error', role: 'alert' },
            h('span', { text: (error && error.message) || 'بارگذاری درخواست‌ها ممکن نشد.' }),
            D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => draw().catch(() => null) })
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
        listHost.appendChild(
          D.emptyState(
            'درخواستی با این فیلتر پیدا نشد.',
            'اگر به کمک نیاز دارید، یک درخواست جدید برای تیم پشتیبانی ثبت کنید.',
            D.button('ثبت درخواست جدید', { icon: 'plus', onclick: () => createDialog(() => draw()) })
          )
        );
        return;
      }
      const list = h('div', { class: 'support-list' });
      rows.forEach((row) => list.appendChild(ticketCard(row, () => openDetail(row.id))));
      listHost.appendChild(list);
      if ((result.totalPages || 1) > 1) {
        listHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              draw().catch(() => null);
            }
          })
        );
      }
    }

    function ticketCard(row, onOpen) {
      const status = statusMeta(row.status);
      const priority = priorityMeta(row.priority);
      return h(
        'button',
        { type: 'button', class: 'support-card' + (row.teacherUnread ? ' unread' : ''), onclick: onOpen },
        h(
          'div',
          { class: 'support-card-head' },
          h('strong', { class: 'row-title', text: row.subject }),
          h('div', { class: 'inline' }, D.badge(status.label, status.tone), D.badge(priority.label, priority.tone))
        ),
        h(
          'div',
          { class: 'support-card-meta' },
          h('span', { text: categoryLabel(row.category) }),
          h('span', { text: row.workspaceName || 'فضای کاری' }),
          h('span', { text: row.lastActivityAt ? U.formatDateTime(row.lastActivityAt) : '' }),
          row.messageCount != null ? h('span', { text: U.faNum(row.messageCount) + ' پیام' }) : null
        )
      );
    }

    async function openDetail(id) {
      const modal = D.modal({
        title: 'جزئیات درخواست پشتیبانی',
        subtitle: 'در حال بارگذاری…',
        wide: true,
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
      });
      modal.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
      try {
        const result = await client().get('/support/tickets/' + encodeURIComponent(id));
        renderDetail(modal, result.item, () => draw());
      } catch (error) {
        ctx().setView(modal.body, [ctx().errorBox((error && error.message) || 'بارگذاری درخواست ممکن نشد.')]);
      }
    }

    function renderDetail(modal, ticket, onChange) {
      const status = statusMeta(ticket.status);
      const priority = priorityMeta(ticket.priority);
      modal.body.textContent = '';
      D.append(modal.body, [
        h(
          'div',
          { class: 'inline' },
          D.badge(status.label, status.tone),
          D.badge('اولویت: ' + priority.label, priority.tone),
          D.badge(categoryLabel(ticket.category), 'gray')
        ),
        h(
          'div',
          { class: 'teacher-detail-grid' },
          fact('شمارهٔ درخواست', String(ticket.id).slice(0, 8)),
          fact('فضای کاری', ticket.workspaceName || '—'),
          fact('ثبت', ticket.createdAt ? U.formatDateTime(ticket.createdAt) : '—'),
          fact('آخرین به‌روزرسانی', ticket.lastActivityAt ? U.formatDateTime(ticket.lastActivityAt) : '—')
        ),
        sectionTitle('گفت‌وگو'),
        messageThread(ticket),
        sectionTitle('تاریخچه'),
        timelineBlock(ticket.timeline || []),
        sectionTitle('پاسخ شما'),
        replyForm(ticket, modal, onChange)
      ]);
      if (modal.panel) {
        const title = modal.panel.querySelector('h2');
        if (title) title.textContent = ticket.subject;
        const subtitle = modal.panel.querySelector('.modal-sub');
        if (subtitle) subtitle.textContent = status.label + ' · ' + categoryLabel(ticket.category);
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
            { class: 'msg ' + (message.authorRole === 'admin' ? 'admin' : 'teacher') },
            h('div', { class: 'msg-head' }, h('strong', { text: message.authorName || (message.authorRole === 'admin' ? 'تیم پشتیبانی' : 'شما') }),
              h('span', { class: 'sub', text: message.createdAt ? U.formatDateTime(message.createdAt) : '' })),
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
      const body = D.textarea({ rows: 3, placeholder: 'پاسخ خود را بنویسید…' });
      const fileInput = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp',
        multiple: true,
        class: 'file-input'
      });
      const errorHost = h('div');
      const send = D.button('ارسال پاسخ', {
        icon: 'publish',
        onclick: async () => {
          errorHost.textContent = '';
          const text = String(body.value || '').trim();
          if (!text) {
            errorHost.appendChild(ctx().errorBox('متن پاسخ را بنویسید.'));
            return;
          }
          D.setBusy(send, true);
          try {
            const attachments = await readFiles(fileInput);
            const result = await client().post('/support/tickets/' + encodeURIComponent(ticket.id) + '/messages', {
              body: text,
              attachments
            });
            D.toast('پاسخ شما ثبت شد.', 'success');
            renderDetail(modal, result.item, onChange);
            if (onChange) onChange();
          } catch (error) {
            errorHost.appendChild(ctx().errorBox((error && error.message) || 'ارسال پاسخ انجام نشد.'));
          } finally {
            D.setBusy(send, false);
          }
        }
      });
      return h(
        'div',
        { class: 'form-grid' },
        D.field('متن پاسخ', body),
        D.field('تصویر (اختیاری، حداکثر ۳ فایل)', fileInput, 'PNG، JPEG یا WebP تا ۵ مگابایت'),
        h('div', { class: 'btn-row' }, send),
        errorHost
      );
    }

    function createDialog(onCreated) {
      const category = D.select(
        Object.keys(CATEGORY).map((key) => ({ value: key, label: CATEGORY[key] })),
        'technical'
      );
      const priority = D.select(
        Object.keys(PRIORITY).map((key) => ({ value: key, label: PRIORITY[key].label })),
        'normal'
      );
      const subject = D.input({ placeholder: 'موضوع کوتاه درخواست' });
      const description = D.textarea({ rows: 4, placeholder: 'مشکل یا پرسش خود را توضیح دهید…' });
      const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, class: 'file-input' });
      const errorHost = h('div');
      const submit = D.button('ثبت درخواست', {
        onclick: async () => {
          errorHost.textContent = '';
          const subjectValue = String(subject.value || '').trim();
          const bodyValue = String(description.value || '').trim();
          if (subjectValue.length < 2) {
            errorHost.appendChild(ctx().errorBox('موضوع درخواست را کامل بنویسید.'));
            return;
          }
          if (!bodyValue) {
            errorHost.appendChild(ctx().errorBox('توضیح درخواست را بنویسید.'));
            return;
          }
          D.setBusy(submit, true);
          try {
            const attachments = await readFiles(fileInput);
            const result = await client().post('/support/tickets', {
              workspaceId: state.workspaceId,
              category: category.value,
              priority: priority.value,
              subject: subjectValue,
              body: bodyValue,
              attachments
            });
            modal.close();
            D.toast('درخواست پشتیبانی ثبت شد.', 'success');
            if (onCreated) onCreated();
            openDetail(result.item.id);
          } catch (error) {
            errorHost.appendChild(ctx().errorBox((error && error.message) || 'ثبت درخواست انجام نشد.'));
          } finally {
            D.setBusy(submit, false);
          }
        }
      });
      const modal = D.modal({
        title: 'درخواست پشتیبانی جدید',
        subtitle: 'تیم پشتیبانی درخواست شما را بررسی می‌کند.',
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }), submit]
      });
      D.append(modal.body, [
        D.field('دسته', category),
        D.field('اولویت', priority),
        D.field('موضوع', subject),
        D.field('توضیح', description),
        D.field('تصویر (اختیاری، حداکثر ۳ فایل)', fileInput, 'PNG، JPEG یا WebP تا ۵ مگابایت'),
        ctx().infoBox('پیام‌های داخلی تیم پشتیبانی هرگز برای شما نمایش داده نمی‌شود.'),
        errorHost
      ]);
    }

    ctx().setView(host, [
      ctx().pageHead('پشتیبانی', 'درخواست‌های پشتیبانی خود را ثبت کنید، پاسخ‌ها را ببینید و وضعیت آن‌ها را دنبال کنید.', [newButton]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'درخواست‌های من' }), countBadge),
        chips,
        listHost
      )
    ]);

    await draw();
    if (pendingTicket) {
      const id = pendingTicket;
      pendingTicket = '';
      openDetail(id);
    }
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
          null,
          h('span', { text: (EVENT_LABEL[item.action] || item.action) + (item.toStatus ? ' → ' + statusMeta(item.toStatus).label : '') }),
          item.reason ? h('span', { class: 'sub', text: item.reason }) : null,
          h('span', { class: 'sub', text: item.createdAt ? U.formatDateTime(item.createdAt) : '' })
        )
      )
    );
  }

  function readFiles(input) {
    return new Promise((resolve) => {
      const files = input && input.files ? Array.prototype.slice.call(input.files) : [];
      if (!files.length) return resolve([]);
      if (files.length > 3) {
        D.toast('حداکثر ۳ تصویر می‌توانید پیوست کنید.', 'error');
        return resolve([]);
      }
      const invalid = files.find(
        (file) => !/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024
      );
      if (invalid) {
        D.toast('فقط تصویر PNG، JPEG یا WebP تا ۵ مگابایت مجاز است.', 'error');
        return resolve([]);
      }
      const out = [];
      let remaining = files.length;
      files.forEach((file) => {
        const reader = new root.FileReader();
        reader.onload = () => {
          out.push({ filename: file.name, data: String(reader.result || '') });
          remaining -= 1;
          if (remaining === 0) resolve(out);
        };
        reader.onerror = () => {
          remaining -= 1;
          if (remaining === 0) resolve(out);
        };
        reader.readAsDataURL(file);
      });
    });
  }

  async function downloadAttachment(ticketId, attachment) {
    try {
      const result = await client().download('/support/tickets/' + encodeURIComponent(ticketId) + '/attachments/' + encodeURIComponent(attachment.id));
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

  CM.supportCenter = {
    render,
    open,
    buildQuery,
    statusMeta,
    priorityMeta,
    categoryLabel,
    STATUS,
    PRIORITY,
    CATEGORY
  };
})(typeof window !== 'undefined' ? window : globalThis);
