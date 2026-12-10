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
    RATE_LIMITED: 'تلاش‌های بیش از حد. کمی بعد دوباره امتحان کنید.',
    NETWORK: 'اتصال به سرور برقرار نیست. تنظیمات سرور را بررسی کنید.'
  };

  function createClient(options) {
    const opts = options || {};
    const fetchImpl = opts.fetch || (root.fetch ? root.fetch.bind(root) : null);
    const base = opts.base || baseUrl();
    const listeners = new Set();
    let csrfToken = '';

    function notify(event) {
      listeners.forEach((fn) => {
        try {
          fn(event);
        } catch (err) {
          /* listener errors never break the request */
        }
      });
    }

    async function request(method, path, body) {
      if (!fetchImpl) throw new Error(MESSAGES.NETWORK);
      const headers = { Accept: 'application/json' };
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
      get: (path) => request('GET', path),
      post: (path, body) => request('POST', path, body === undefined ? {} : body),
      put: (path, body) => request('PUT', path, body),
      patch: (path, body) => request('PATCH', path, body),
      del: (path) => request('DELETE', path),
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
