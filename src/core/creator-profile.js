/*
 * Xdars — creator profile rules shared by the teacher settings screen, the
 * public page and the tests.
 *
 * The server is the control: it re-validates the username, the public slug and
 * every professional field. These helpers only make the same contract visible in
 * the browser (normalize what a person typed, label a status, build the
 * shareable address) and are pure functions with no network access.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** The closed province list, identical to the server's `PROVINCES`. */
  const PROVINCES = [
    'آذربایجان شرقی',
    'آذربایجان غربی',
    'اردبیل',
    'اصفهان',
    'البرز',
    'ایلام',
    'بوشهر',
    'تهران',
    'چهارمحال و بختیاری',
    'خراسان جنوبی',
    'خراسان رضوی',
    'خراسان شمالی',
    'خوزستان',
    'زنجان',
    'سمنان',
    'سیستان و بلوچستان',
    'فارس',
    'قزوین',
    'قم',
    'کردستان',
    'کرمان',
    'کرمانشاه',
    'کهگیلویه و بویراحمد',
    'گلستان',
    'گیلان',
    'لرستان',
    'مازندران',
    'مرکزی',
    'هرمزگان',
    'همدان',
    'یزد'
  ];

  /** Identifiers that would collide with an application route. */
  const RESERVED_SLUGS = [
    'admin',
    'api',
    'auth',
    'c',
    'creator',
    'creators',
    'dashboard',
    'login',
    'public',
    'settings',
    'support',
    'teacher',
    'www',
    'xdars'
  ];

  const RESERVED_USERNAMES = ['admin', 'administrator', 'root', 'support', 'xdars', 'teacher', 'system', 'api'];

  const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,39}$/;
  const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,39}$/;

  function grades() {
    return (CM.schema && CM.schema.GRADES) || [];
  }

  /** Lower-case ASCII words joined by dashes — the shape the server accepts. */
  function slugify(value) {
    return String(value == null ? '' : value)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
  }

  function isValidSlug(value) {
    const slug = String(value == null ? '' : value).trim().toLowerCase();
    return SLUG_PATTERN.test(slug) && RESERVED_SLUGS.indexOf(slug) < 0;
  }

  function normalizeUsername(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  function isValidUsername(value) {
    const username = normalizeUsername(value);
    return USERNAME_PATTERN.test(username) && RESERVED_USERNAMES.indexOf(username) < 0;
  }

  const STATUS = {
    draft: { label: 'پیش‌نویس', tone: 'gray' },
    published: { label: 'منتشرشده', tone: 'green' },
    disabled: { label: 'غیرفعال', tone: 'orange' }
  };

  function statusLabel(status) {
    return (STATUS[status] && STATUS[status].label) || 'نامشخص';
  }

  function statusTone(status) {
    return (STATUS[status] && STATUS[status].tone) || 'gray';
  }

  const KINDS = {
    exam: 'آزمون',
    game: 'بازی آموزشی',
    note: 'محتوای آزاد'
  };

  function kindLabel(kind) {
    return KINDS[kind] || 'محتوا';
  }

  /**
   * The slug of a `/c/<slug>` path or `#/c/<slug>` hash, or null. Kept pure so
   * the boot router and the tests share exactly one rule.
   */
  function slugFromLocation(win) {
    const w = win || root;
    const path = String((w.location && w.location.pathname) || '');
    const pathMatch = /^\/c\/([^/]+)\/?$/.exec(path);
    if (pathMatch) {
      try {
        return decodeURIComponent(pathMatch[1]);
      } catch (err) {
        return pathMatch[1];
      }
    }
    const hash = String((w.location && w.location.hash) || '');
    const hashMatch = /^#\/c\/([^/?#]+)/.exec(hash);
    if (hashMatch) {
      try {
        return decodeURIComponent(hashMatch[1]);
      } catch (err) {
        return hashMatch[1];
      }
    }
    return null;
  }

  /** The shareable path of the public page; the slug is the only identifier. */
  function publicPath(slug) {
    const value = String(slug == null ? '' : slug).trim();
    return value ? '/c/' + encodeURIComponent(value) : '';
  }

  function publicUrl(slug, origin) {
    const path = publicPath(slug);
    if (!path) return '';
    return String(origin == null ? '' : origin).replace(/\/+$/, '') + path;
  }

  CM.creatorProfile = {
    PROVINCES: PROVINCES,
    RESERVED_SLUGS: RESERVED_SLUGS,
    RESERVED_USERNAMES: RESERVED_USERNAMES,
    grades: grades,
    slugify: slugify,
    isValidSlug: isValidSlug,
    normalizeUsername: normalizeUsername,
    isValidUsername: isValidUsername,
    statusLabel: statusLabel,
    statusTone: statusTone,
    kindLabel: kindLabel,
    slugFromLocation: slugFromLocation,
    publicPath: publicPath,
    publicUrl: publicUrl
  };
})(typeof window !== 'undefined' ? window : globalThis);
