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

    /**
     * One error shape for every path: the API's code and message, the status,
     * its details, and the notices the shell reacts to (sign-out, incomplete
     * profile). A caller can then treat a fetch and an upload identically.
     */
    function apiFailure(status, payload, fallback) {
      const code = (payload && payload.error && payload.error.code) || 'REQUEST_FAILED';
      const message = (payload && payload.error && payload.error.message) || MESSAGES[code] || fallback || 'درخواست انجام نشد.';
      const error = new Error(message);
      error.code = code;
      error.status = status;
      error.details = payload && payload.error ? payload.error.details : undefined;
      if (status === 401) notify({ type: 'unauthorized' });
      // The API refuses workspace routes until the teacher profile is
      // complete; the shell answers by showing the completion form.
      if (code === 'PROFILE_INCOMPLETE') notify({ type: 'profile-incomplete', message: message });
      return error;
    }

    function networkError() {
      const error = new Error(MESSAGES.NETWORK);
      error.code = 'NETWORK';
      return error;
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
        throw apiFailure(response.status, payload);
      }
      return payload;
    }

    /**
     * Sends a JSON body and reports the bytes the browser really transferred.
     *
     * `fetch` cannot report upload progress, so this path uses XMLHttpRequest
     * and its `upload.onprogress` event — the only source of a real percentage.
     * Everything that makes the request safe and recoverable is identical to
     * `request()`: cookies travel with it, the CSRF cookie is echoed, an expired
     * access token is renewed once and the body replayed, and a failure becomes
     * the same Error (code, status, details). The promise settles only after the
     * server answered: reaching 100% is not success.
     */
    function upload(method, path, body, options) {
      const opts = options || {};
      const Xhr = opts.XMLHttpRequest || root.XMLHttpRequest;
      const control = { aborted: false, xhr: null };
      const aborted = () => {
        const error = new Error('بارگذاری لغو شد.');
        error.code = 'ABORTED';
        return error;
      };
      const abort = () => {
        control.aborted = true;
        if (control.xhr && typeof control.xhr.abort === 'function') control.xhr.abort();
      };

      /** One request; resolves with the status and the parsed body. */
      const once = () =>
        new Promise((resolve, reject) => {
          if (!Xhr) {
            reject(networkError());
            return;
          }
          let xhr;
          try {
            xhr = new Xhr();
          } catch (err) {
            reject(networkError());
            return;
          }
          control.xhr = xhr;
          xhr.open(method, base + path, true);
          xhr.withCredentials = true;
          if (xhr.setRequestHeader) {
            xhr.setRequestHeader('Accept', 'application/json');
            xhr.setRequestHeader('Content-Type', 'application/json');
            const csrf = readCookie('cmec_csrf') || csrfToken;
            if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf);
          }
          const sender = xhr.upload || xhr;
          sender.onprogress = (event) => {
            if (typeof opts.onProgress !== 'function' || !event) return;
            opts.onProgress({
              loaded: Number(event.loaded) || 0,
              total: Number(event.total) || 0,
              lengthComputable: event.lengthComputable !== false
            });
          };
          sender.onload = () => {
            if (typeof opts.onUploadComplete === 'function') opts.onUploadComplete();
          };
          xhr.onerror = () => reject(networkError());
          xhr.ontimeout = () => reject(networkError());
          xhr.onabort = () => reject(aborted());
          xhr.onload = () => {
            let payload = null;
            const text = xhr.responseText || '';
            if (text) {
              try {
                payload = JSON.parse(text);
              } catch (err) {
                payload = null;
              }
            }
            resolve({ status: Number(xhr.status) || 0, payload: payload });
          };
          try {
            xhr.send(JSON.stringify(body));
          } catch (err) {
            reject(networkError());
          }
        });

      const settle = async (retried) => {
        if (control.aborted) throw aborted();
        const result = await once();
        if (result.status === 401 && !retried && !isSignInPath(path)) {
          if (!refreshing) {
            refreshing = refreshSession().finally(() => {
              refreshing = null;
            });
          }
          if (await refreshing) return settle(true);
        }
        if (result.status >= 200 && result.status < 300) return result.payload;
        throw apiFailure(result.status, result.payload, 'بارگذاری انجام نشد.');
      };

      const promise = settle(false);
      // The caller may cancel an upload in flight (a 5 MB photo on a slow link).
      promise.abort = abort;
      return promise;
    }

    return {
      base: base,
      get: (path, options) => request('GET', path, undefined, options),
      post: (path, body, options) => request('POST', path, body === undefined ? {} : body, options),
      put: (path, body, options) => request('PUT', path, body, options),
      /** `put` with real upload progress; the returned promise has `.abort()`. */
      putWithProgress: (path, body, options) => upload('PUT', path, body, options),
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
