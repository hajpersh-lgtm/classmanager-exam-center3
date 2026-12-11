/*
 * The shareable public creator page (`/c/<slug>`).
 *
 * It renders without any session: the API route it calls is deliberately
 * anonymous and returns only the fields a teacher explicitly published. The
 * page never asks for a workspace, a student, an exam question or any private
 * field — the payload simply does not contain them.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;
  const U = CM.util;

  /** The slug of a `/c/<slug>` path or `#/c/<slug>` hash, or null. */
  function slugFromLocation(win) {
    return CM.creatorProfile.slugFromLocation(win || root);
  }

  function avatarNode(profile, slug) {
    if (profile.hasAvatar) {
      return h('img', {
        class: 'public-avatar',
        src: CM.api.baseUrl() + '/public/creators/' + encodeURIComponent(slug) + '/avatar?v=' + Date.now(),
        alt: 'تصویر ' + (profile.displayName || 'طراح محتوا'),
        loading: 'eager',
        decoding: 'async'
      });
    }
    return h('span', {
      class: 'public-avatar public-avatar-fallback',
      'aria-hidden': 'true',
      text: String(profile.displayName || 'م').trim().charAt(0) || 'م'
    });
  }

  function chips(values, tone) {
    if (!Array.isArray(values) || !values.length) return null;
    return h(
      'div',
      { class: 'chip-row' },
      values.map((value) => h('span', { class: 'chip' + (tone ? ' chip-' + tone : '') }, h('span', { text: value })))
    );
  }

  function contactRow(contact) {
    if (!contact || (!contact.email && !contact.phone)) return null;
    return h(
      'div',
      { class: 'public-contact' },
      contact.phone
        ? h('a', { class: 'public-contact-item', href: 'tel:' + contact.phone, dir: 'ltr' }, h('span', { text: contact.phone }))
        : null,
      contact.email
        ? h('a', { class: 'public-contact-item', href: 'mailto:' + contact.email, dir: 'ltr' }, h('span', { text: contact.email }))
        : null
    );
  }

  function contentCard(item) {
    return h(
      'article',
      { class: 'public-card' },
      h(
        'div',
        { class: 'public-card-head' },
        D.badge(CM.creatorProfile.kindLabel(item.kind), item.kind === 'exam' ? 'violet' : item.kind === 'game' ? 'orange' : 'gray'),
        item.publishedAt ? h('span', { class: 'muted small', text: U.formatDate(item.publishedAt) }) : null
      ),
      h('h3', { text: item.title }),
      item.summary ? h('p', { class: 'public-card-summary', text: item.summary }) : null,
      item.subject || item.grade
        ? h('div', { class: 'public-card-meta', text: [item.subject, item.grade].filter(Boolean).join(' · ') })
        : null
    );
  }

  function paint(host, slug, data) {
    const profile = data.profile || {};
    const items = Array.isArray(data.items) ? data.items : [];
    host.textContent = '';
    host.appendChild(
      h(
        'div',
        { class: 'public-page' },
        h(
          'header',
          { class: 'public-topbar' },
          h('div', { class: 'public-brand' }, D.logo('brand-logo', 30), h('strong', { text: 'ایکس درس' })),
          h('a', { class: 'public-login-link', href: '/' }, h('span', { text: 'ورود به پنل معلم' }))
        ),
        h(
          'main',
          { class: 'public-main' },
          h(
            'section',
            { class: 'public-hero' },
            avatarNode(profile, slug),
            h(
              'div',
              { class: 'public-hero-text' },
              h('span', { class: 'public-eyebrow', text: 'طراح محتوای آموزشی' }),
              h('h1', { text: profile.displayName || 'طراح محتوا' }),
              profile.headline ? h('p', { class: 'public-headline', text: profile.headline }) : null,
              h(
                'div',
                { class: 'public-badges' },
                profile.grades && profile.grades.length
                  ? h('span', { class: 'public-fact' }, h('span', { class: 'public-fact-label', text: 'پایه‌ها' }), h('span', { text: profile.grades.join('، ') }))
                  : null,
                profile.subjects && profile.subjects.length
                  ? h('span', { class: 'public-fact' }, h('span', { class: 'public-fact-label', text: 'درس‌ها' }), h('span', { text: profile.subjects.join('، ') }))
                  : null
              ),
              contactRow(profile.contact)
            )
          ),
          profile.bio
            ? h('section', { class: 'public-section public-bio' }, h('h2', { text: 'درباره من' }), h('p', { text: profile.bio }))
            : null,
          profile.specialties && profile.specialties.length
            ? h('section', { class: 'public-section' }, h('h2', { text: 'تخصص‌ها' }), chips(profile.specialties))
            : null,
          h(
            'section',
            { class: 'public-section' },
            h('div', { class: 'public-section-head' }, h('h2', { text: 'محتوای منتشرشده' }), items.length ? D.badge(U.faNum(items.length) + ' مورد', 'violet') : null),
            items.length
              ? h('div', { class: 'public-grid' }, items.map(contentCard))
              : D.emptyState('هنوز محتوایی منتشر نشده است.', 'به‌زودی محتوای آموزشی این معلم در همین صفحه نمایش داده می‌شود.')
          )
        ),
        h(
          'footer',
          { class: 'public-footer' },
          h('span', { text: 'این صفحه توسط معلم و با انتخاب خودش منتشر شده است. اطلاعات خصوصی و داده‌های دانش‌آموزان در آن نمایش داده نمی‌شود.' }),
          h('span', { class: 'public-footer-brand', text: 'ایکس درس' })
        )
      )
    );
  }

  function paintError(host, message) {
    host.textContent = '';
    host.appendChild(
      h(
        'div',
        { class: 'public-page' },
        h(
          'header',
          { class: 'public-topbar' },
          h('div', { class: 'public-brand' }, D.logo('brand-logo', 30), h('strong', { text: 'ایکس درس' })),
          h('a', { class: 'public-login-link', href: '/' }, h('span', { text: 'ورود به پنل معلم' }))
        ),
        h(
          'main',
          { class: 'public-main public-main-error' },
          h('div', { class: 'card' }, h('h1', { text: 'این صفحه در دسترس نیست' }), h('p', { class: 'muted', text: message }))
        )
      )
    );
  }

  async function render(slug) {
    const host = root.document.getElementById('app');
    if (!host) return;
    const target = String(slug || '').trim();
    if (!target) {
      paintError(host, 'نشانی صفحه عمومی معتبر نیست.');
      return;
    }
    host.textContent = '';
    host.appendChild(h('div', { class: 'public-page' }, h('div', { class: 'public-loading', text: 'در حال بارگذاری صفحه…' })));
    try {
      const data = await CM.api.createClient().get('/public/creators/' + encodeURIComponent(target));
      if (data && data.profile) {
        paint(host, target, data);
        root.document.title = (data.profile.displayName || 'طراح محتوا') + ' — ایکس درس';
      } else {
        paintError(host, 'این صفحه در دسترس نیست.');
      }
    } catch (error) {
      paintError(host, 'این صفحه وجود ندارد یا توسط صاحبش غیرفعال شده است.');
    }
  }

  CM.publicCreator = { slugFromLocation: slugFromLocation, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
