/*
 * Captures the one-time teacher recovery token from the URL fragment
 * (`/reset#token=…`) as early as the page can run script, then removes the
 * fragment from the address bar and the current history entry.
 *
 * A fragment is the only part of a URL the browser never sends anywhere: it is
 * not part of the request line, not part of a `Referer` header and not part of
 * a proxy's access log. The token therefore travels in the fragment, is read
 * once here, and lives only in this closure until the reset page consumes it.
 *
 * This module is loaded first, ahead of every other subresource, so the
 * fragment is stripped before the page renders or starts its own requests. It
 * deliberately has no dependencies, logs nothing and never touches storage, so
 * no telemetry can observe the token.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /**
   * Reads the token from a `/reset` fragment and strips the fragment.
   *
   * Returns `null` when the window is not on `/reset` (a different route),
   * `''` when the route has no fragment token, and the token otherwise. A
   * `?token=…` query string is never read: it would reach the server, the
   * referrer and the access log.
   */
  function capture(win) {
    const w = win || root;
    const loc = w.location || {};
    const pathname = String(loc.pathname || '/');
    const route = pathname.replace(/\/+$/, '') || '/';
    if (route !== '/reset') return null;

    const hash = String(loc.hash || '');
    let token = '';
    if (hash.length > 1) {
      try {
        token = new URLSearchParams(hash.slice(1)).get('token') || '';
      } catch (error) {
        token = '';
      }
    }

    // Drop the fragment from the visible URL and from the current history
    // entry. `replaceState` (not `pushState`) so the token never becomes a
    // history entry the back button can return to.
    if (hash) {
      const history = w.history;
      if (history && typeof history.replaceState === 'function') {
        try {
          history.replaceState(history.state === undefined ? null : history.state, '', pathname + String(loc.search || ''));
        } catch (error) {
          /* a sandboxed frame may refuse; the fragment still never leaves the browser */
        }
      }
    }
    return token;
  }

  // Captured at load, before anything else on the page runs.
  let captured = capture(root);

  CM.recoveryToken = {
    capture: capture,
    isResetRoute: () => captured !== null,
    token: () => (captured === null ? '' : captured),
    /** Forgets the token once it has been spent. */
    clear: () => {
      captured = null;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
