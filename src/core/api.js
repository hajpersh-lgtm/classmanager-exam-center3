/*
 * API client for the Xdars backend.
 *
 * Session tokens live in httpOnly cookies set by the server; the browser never
 * stores an access token, and this module never writes credentials to
 * localStorage. Mutating requests echo the readable CSRF cookie in a header.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function baseUrl() {
    const configured = root.CMEC_API_BASE || (root.document && root.document.documentElement.getAttribute('data-api-base'));
    return String(configured || '/api/v1').replace(/\/+$/, '');
  }

  function readCookie(name) {
    try {
      const match = String(root.document.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      return match ? decodeURIComponent(match[1]) : '';
    } catch (err) {
      return '';
    }
  }

  const MESSAGES = {
    UNAUTHORIZED: 'نشست شما منقضی شده است. دوباره وارد شوید.',
    FORBIDDEN: 'اجازه انجام این عملیات را ندارید.',
    NOT_FOUND: 'موردی پیدا نشد.',
    CONFLICT: 'این عملیات با وضعیت فعلی سازگار نیست.',
    VALIDATION_FAILED: 'اطلاعات ارسال‌شده معتبر نیست.',
    EXPIRED: 'زمان آزمون به پایان رسیده است.',
    REAUTH_REQUIRED: 'برای این عملیات حساس، گذرواژه مدیر کل را دوباره تأیید کنید.',
    RATE_LIMITED: 'تلاش‌های بیش از حد. کمی بعد دوباره امتحان کنید.',
    NETWORK: 'اتصال به سرور برقرار نیست. تنظیمات سرور را بررسی کنید.'
  };

  function createClient(options) {
    const opts = options || {};
    const fetchImpl = opts.fetch || (root.fetch ? root.fetch.bind(root) : null);
    const base = opts.base || baseUrl();
    const listeners = new Set();
    let csrfToken = '';
    // One in-flight refresh shared by every request that hits an expired
    // access token at the same moment (a dashboard loads several at once).
    let refreshing = null;

    function notify(event) {
      listeners.forEach((fn) => {
        try {
          fn(event);
        } catch (err) {
          /* listener errors never break the request */
        }
      });
    }

    /**
     * The calls that prove credentials: a rejected sign-in or a failed renewal
     * is the answer, never a stale token to replay. Everything else — including
     * the `/auth/me` session probe on page load — may be renewed and retried.
     */
    function isSignInPath(path) {
      return /(^|\/)(login|register|refresh)$/.test(String(path));
    }

    /**
     * Trades the refresh cookie for a new session. The cookie is scoped to
     * `/api/v1/auth`, so this is the only call that can renew an expired
     * access token; the new CSRF token is kept for the replay.
     */
    async function refreshSession() {
      if (!fetchImpl) return false;
      try {
        const response = await fetchImpl(base + '/auth/refresh', {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          credentials: 'include',
          body: '{}'
        });
        if (!response.ok) return false;
        const text = await response.text();
        const payload = text ? JSON.parse(text) : null;
        if (payload && payload.csrfToken) csrfToken = payload.csrfToken;
        return true;
      } catch (err) {
        return false;
      }
    }

    async function request(method, path, body, options) {
      if (!fetchImpl) throw new Error(MESSAGES.NETWORK);
      const headers = Object.assign({ Accept: 'application/json' }, (options && options.headers) || {});
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (method !== 'GET' && method !== 'HEAD') {
        // The readable cookie is the primary source; the token returned by
        // /auth/me keeps the flow working when a proxy drops non-HttpOnly
        // cookies between page loads.
        const csrf = readCookie('cmec_csrf') || csrfToken;
        if (csrf) headers['X-CSRF-Token'] = csrf;
      }
      let response;
      try {
        response = await fetchImpl(base + path, {
          method: method,
          headers: headers,
          credentials: 'include',
          body: body === undefined ? undefined : JSON.stringify(body)
        });
      } catch (err) {
        const error = new Error(MESSAGES.NETWORK);
        error.code = 'NETWORK';
        throw error;
      }

      let payload = null;
      const text = await response.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch (err) {
          payload = null;
        }
      }

      if (!response.ok) {
        // An expired access token is recoverable: renew the session once and
        // replay the request, instead of dropping the teacher to the sign-in
        // screen (and losing the open form) in the middle of a task. Auth
        // calls themselves are never replayed — a rejected sign-in is final.
        if (response.status === 401 && !(options && options.retried) && !isSignInPath(path)) {
          if (!refreshing) {
            refreshing = refreshSession().finally(() => {
              refreshing = null;
            });
          }
          if (await refreshing) return request(method, path, body, Object.assign({}, options, { retried: true }));
        }
        const code = (payload && payload.error && payload.error.code) || 'REQUEST_FAILED';
        const message = (payload && payload.error && payload.error.message) || MESSAGES[code] || 'درخواست انجام نشد.';
        const error = new Error(message);
        error.code = code;
        error.status = response.status;
        error.details = payload && payload.error ? payload.error.details : undefined;
        if (response.status === 401) notify({ type: 'unauthorized' });
        // The API refuses workspace routes until the teacher profile is
        // complete; the shell answers by showing the completion form.
        if (code === 'PROFILE_INCOMPLETE') notify({ type: 'profile-incomplete', message: message });
        throw error;
      }
      return payload;
    }

    return {
      base: base,
      get: (path, options) => request('GET', path, undefined, options),
      post: (path, body, options) => request('POST', path, body === undefined ? {} : body, options),
      put: (path, body, options) => request('PUT', path, body, options),
      patch: (path, body, options) => request('PATCH', path, body, options),
      // A destructive admin action may carry a required reason in the body;
      // the third argument keeps existing `del(path, options)` calls intact.
      del: (path, options, body) => request('DELETE', path, body, options),
      /**
       * Downloads a server-generated CSV as a Blob. Unlike a bare link, this
       * surfaces an API error (for example a lost session) as a normal error
       * object instead of saving an HTML error page as a .csv file.
       */
      download: async (path) => {
        if (!fetchImpl) throw new Error(MESSAGES.NETWORK);
        let response;
        try {
          response = await fetchImpl(base + path, {
            method: 'GET',
            headers: { Accept: 'text/csv' },
            credentials: 'include'
          });
        } catch (err) {
          const error = new Error(MESSAGES.NETWORK);
          error.code = 'NETWORK';
          throw error;
        }
        if (!response.ok) {
          let payload = null;
          try {
            payload = JSON.parse(await response.text());
          } catch (err) {
            payload = null;
          }
          const code = (payload && payload.error && payload.error.code) || 'REQUEST_FAILED';
          const message = (payload && payload.error && payload.error.message) || MESSAGES[code] || 'دریافت فایل انجام نشد.';
          const error = new Error(message);
          error.code = code;
          error.status = response.status;
          if (response.status === 401) notify({ type: 'unauthorized' });
          throw error;
        }
        const blob = await response.blob();
        const disposition = response.headers && response.headers.get ? response.headers.get('content-disposition') || '' : '';
        const match = /filename="?([^";]+)"?/.exec(disposition);
        return { blob: blob, filename: match ? match[1] : 'export.csv' };
      },
      on: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setCsrf: (token) => {
        csrfToken = token || '';
      },
      health: async () => {
        try {
          const result = await request('GET', '/health/db');
          return !!(result && result.status === 'ok');
        } catch (err) {
          return false;
        }
      }
    };
  }

  CM.api = { createClient: createClient, baseUrl: baseUrl, messages: MESSAGES };
  if (typeof module !== 'undefined' && module.exports) module.exports = CM.api;
})(typeof window !== 'undefined' ? window : globalThis);
