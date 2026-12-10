/*
 * A designer's public profile, shown to colleagues.
 *
 * It is deliberately small: the picture, the name, the last school, the grades
 * and subjects they teach, and how much material they have published. Nothing
 * personal (phone, national code) is ever part of this shape.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;
  const U = CM.util;

  const cache = new Map();

  function client() {
    return CM.server && CM.server.state ? CM.server.state.client : null;
  }

  function initials(fullName) {
    const parts = String(fullName || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!parts.length) return 'م';
    return parts.slice(0, 2).map((part) => part.charAt(0)).join('');
  }

  /** The picture, with the initials as a fallback when none is stored. */
  function avatar(profile, size) {
    const box = h('div', { class: 'profile-avatar', style: 'width:' + size + 'px;height:' + size + 'px' });
    const url = profile && profile.avatarUrl ? profile.avatarUrl + '?v=' + Date.now() : '';
    if (url) {
      const img = h('img', { src: url, alt: profile.fullName || '' });
      img.addEventListener('error', () => {
        box.innerHTML = '';
        box.appendChild(h('span', { class: 'profile-avatar-initials', text: initials(profile.fullName) }));
      });
      box.appendChild(img);
    } else {
      box.appendChild(h('span', { class: 'profile-avatar-initials', text: initials(profile.fullName) }));
    }
    return box;
  }

  async function load(userId) {
    if (!userId) throw new Error('طراح مشخص نیست.');
    if (cache.has(userId)) return cache.get(userId);
    const api = client();
    if (!api) throw new Error('اتصال به سرور برقرار نیست.');
    const profile = await api.get('/colleagues/' + encodeURIComponent(userId) + '/profile');
    cache.set(userId, profile);
    return profile;
  }

  function stat(value, label) {
    return h(
      'div',
      { class: 'designer-stat' },
      h('b', { text: U.faNum(value || 0) }),
      h('span', { text: label })
    );
  }

  function render(profile) {
    const stats = profile.stats || {};
    return h(
      'div',
      { class: 'designer-card' },
      avatar(profile, 76),
      h(
        'div',
        { style: 'flex:1;min-width:200px' },
        h('h3', { text: profile.fullName || 'معلم' }),
        h('p', {
          class: 'muted small',
          text: [profile.activityLabel, profile.lastSchool ? 'آخرین مدرسه: ' + profile.lastSchool : '']
            .filter(Boolean)
            .join(' · ') || 'اطلاعات تدریس ثبت نشده است.'
        }),
        profile.grades && profile.grades.length
          ? h('p', { class: 'muted small', text: 'پایه‌ها: ' + profile.grades.join('، ') })
          : null,
        profile.subjects && profile.subjects.length
          ? h('p', { class: 'muted small', text: 'درس‌ها: ' + profile.subjects.join('، ') })
          : null,
        h(
          'div',
          { class: 'designer-stats' },
          stat(stats.questions, 'سؤال منتشرشده'),
          stat(stats.exams, 'آزمون منتشرشده'),
          stat(stats.games, 'بازی منتشرشده')
        )
      )
    );
  }

  /** Opens the profile in a modal; a failure is shown in Persian, not thrown. */
  async function open(userId) {
    const modal = D.modal({
      title: 'پروفایل طراح',
      footer: [D.button('بستن', { onclick: () => modal.close() })]
    });
    D.append(modal.body, [h('p', { class: 'muted', text: 'در حال بارگذاری…' })]);
    try {
      const profile = await load(userId);
      modal.body.innerHTML = '';
      D.append(modal.body, [render(profile)]);
    } catch (error) {
      modal.body.innerHTML = '';
      D.append(modal.body, [h('p', { class: 'notice notice-error', text: (error && error.message) || 'پروفایل پیدا نشد.' })]);
    }
    return modal;
  }

  CM.colleagueProfile = {
    open: open,
    load: load,
    avatar: avatar,
    initials: initials
  };
})(typeof window !== 'undefined' ? window : globalThis);
