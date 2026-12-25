/*
 * Server mode — central in-app notification center.
 *
 * One bell is mounted in the teacher and super-admin topbars. It shows the
 * unread count, lists the newest notifications with server pagination, marks
 * one or all as read, and routes a support notification to its ticket.
 *
 * Nothing here is access control: the API always scopes the inbox to the
 * signed-in account, so a crafted notification id from another account is
 * refused server-side.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const KIND = {
    support_reply: { label: 'پاسخ پشتیبانی', tone: 'blue', icon: 'support' },
    support_status: { label: 'وضعیت پشتیبانی', tone: 'violet', icon: 'support' },
    account_security: { label: 'امنیت حساب', tone: 'amber', icon: 'shield' },
    announcement: { label: 'اطلاعیه', tone: 'green', icon: 'bell' }
  };

  // Only one bell is visible at a time (teacher or admin shell), so the module
  // keeps just the newest instance instead of accumulating one per re-render.
  let active = null;

  function kindMeta(kind) {
    return KIND[kind] || { label: 'اعلان', tone: 'gray', icon: 'bell' };
  }

  /** `support:<ticketId>` (teacher) or `admin:support:<ticketId>` (admin). */
  function target(link) {
    const value = String(link || '');
    const admin = /^admin:support:([^:]+)$/.exec(value);
    if (admin) return { scope: 'admin', ticketId: admin[1] };
    const teacher = /^support:([^:]+)$/.exec(value);
    if (teacher) return { scope: 'teacher', ticketId: teacher[1] };
    return { scope: '', ticketId: '' };
  }

  function client() {
    return CM.serverCtx && CM.serverCtx.state ? CM.serverCtx.state.client : null;
  }

  function bell(options) {
    const opts = options || {};
    // The badge is decoration: its number is part of the button's accessible
    // name (see setUnread), so a screen reader never reads a bare digit and the
    // visible label still matches that name.
    const dot = h('span', { class: 'notif-dot', hidden: true, 'aria-hidden': 'true' });
    const count = h('span', { class: 'notif-count', hidden: true, 'aria-hidden': 'true' });
    const list = h('div', { class: 'notif-list' }, h('div', { class: 'notif-loading', text: 'در حال بارگذاری…' }));
    const panel = h('div', { class: 'notif-panel', hidden: true, role: 'dialog', 'aria-label': 'اعلان‌ها' });
    const toggle = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn notif-btn',
        'aria-label': 'اعلان‌ها',
        'aria-expanded': 'false',
        onclick: () => openPanel()
      },
      D.icon('bell', 19),
      dot,
      count
    );
    const wrap = h('div', { class: 'notif-wrap' }, toggle, panel);

    let loaded = false;
    let busy = false;
    let isOpen = false;

    function setUnread(n) {
      const value = Math.max(0, Number(n) || 0);
      dot.hidden = value === 0;
      count.hidden = value === 0;
      count.textContent = value > 9 ? '۹+' : U.faNum(value);
      toggle.setAttribute('aria-label', value ? 'اعلان‌ها (' + U.faNum(value) + ' خوانده‌نشده)' : 'اعلان‌ها');
    }

    async function refresh() {
      if (!client()) return;
      try {
        const result = await client().get('/notifications/unread-count');
        setUnread(result && result.unreadCount);
      } catch (error) {
        /* a transient failure leaves the last known count in place */
      }
    }

    function closePanel() {
      isOpen = false;
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
    }

    function openPanel() {
      isOpen = !isOpen;
      panel.hidden = !isOpen;
      toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (isOpen) load();
    }

    async function load() {
      if (busy) return;
      busy = true;
      list.textContent = '';
      list.appendChild(h('div', { class: 'notif-loading', text: 'در حال بارگذاری…' }));
      try {
        const result = await client().get('/notifications?pageSize=10');
        loaded = true;
        setUnread(result && result.unreadCount);
        renderList((result && result.items) || []);
      } catch (error) {
        list.textContent = '';
        list.appendChild(
          h('div', { class: 'notif-empty' }, h('span', { text: (error && error.message) || 'بارگذاری اعلان‌ها ممکن نشد.' }))
        );
      } finally {
        busy = false;
      }
    }

    function renderList(items) {
      list.textContent = '';
      if (!items.length) {
        list.appendChild(h('div', { class: 'notif-empty' }, D.icon('bell', 22), h('span', { text: 'اعلان جدیدی ندارید.' })));
        return;
      }
      items.forEach((item) => {
        const meta = kindMeta(item.kind);
        list.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: 'notif-item' + (item.read ? '' : ' unread'),
              onclick: () => openItem(item)
            },
            h('span', { class: 'notif-item-icon' }, D.icon(meta.icon, 16)),
            h(
              'span',
              { class: 'notif-item-body' },
              h('span', { class: 'notif-item-title', text: item.title }),
              item.body ? h('span', { class: 'notif-item-text', text: item.body }) : null,
              h('span', { class: 'notif-item-meta', text: meta.label + (item.createdAt ? ' · ' + U.formatDateTime(item.createdAt) : '') })
            ),
            item.read ? null : h('span', { class: 'notif-unread-dot' })
          )
        );
      });
    }

    async function openItem(item) {
      try {
        if (!item.read) {
          const result = await client().post('/notifications/' + encodeURIComponent(item.id) + '/read');
          setUnread(result && result.unreadCount);
        }
      } catch (error) {
        /* opening the target still works; the read flag can be retried */
      }
      closePanel();
      if (opts.onOpen) opts.onOpen(item);
    }

    async function markAll() {
      try {
        const result = await client().post('/notifications/read-all');
        setUnread(result && result.unreadCount);
        await load();
        if (D.toast) D.toast('همهٔ اعلان‌ها خوانده‌شده شد.', 'success');
      } catch (error) {
        if (D.toast) D.toast((error && error.message) || 'عملیات انجام نشد.', 'error');
      }
    }

    panel.appendChild(
      h(
        'div',
        { class: 'notif-head' },
        h('strong', { text: 'اعلان‌ها' }),
        h('div', { class: 'notif-head-actions' },
          D.button('همه خوانده شد', { variant: 'ghost', small: true, onclick: () => markAll() }),
          D.iconButton('x', 'بستن اعلان‌ها', closePanel)
        )
      )
    );
    panel.appendChild(list);

    active = { wrap, refresh, open: openPanel, close: closePanel, loaded: () => loaded };
    refresh();
    return wrap;
  }

  function refreshAll() {
    if (active) active.refresh();
  }

  CM.notificationCenter = {
    bell,
    refresh: refreshAll,
    kindMeta,
    target,
    KIND
  };
})(typeof window !== 'undefined' ? window : globalThis);
