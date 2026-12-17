/*
 * Bootstraps storage, auth, the server connection and the router.
 *
 * When the API answers, the app opens the secure server workspace (login is
 * required). When it does not, the standalone offline build may open the local
 * demonstration workspace — explicitly, never as a silent fallback for
 * authentication. That workspace is not part of the production bundle at all:
 * `src/ui/local-preview.js` is marked `data-local-preview` in index.html and
 * `tools/build-frontend.mjs` leaves every marked module out of the published
 * bundle, so the deployed page carries no local-workspace code, no global that
 * exposes it and no callback that reaches it.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /**
   * The local workspace starter, when this build ships it (the standalone
   * artifact and the development page): `src/ui/local-preview.js` registers it
   * on `CM.app` before this module loads. The production bundle carries no such
   * module and no such assignment, so this is null there — a missing capability,
   * not a check that can be flipped from the console or the DOM.
   */
  function localPreview() {
    const start = CM.app && CM.app.startLocal;
    return typeof start === 'function' ? start : null;
  }

  function boot() {
    if (CM.booted) return;
    CM.booted = true;
    // A public creator page is anonymous: it renders from its own public API
    // route and never boots the authenticated workspace or the local demo.
    const publicSlug = CM.publicCreator && CM.publicCreator.slugFromLocation(root);
    if (publicSlug) {
      CM.publicCreator.render(publicSlug);
      return;
    }
    // The teacher recovery page is anonymous too: it renders from its own
    // public reset route and never boots the authenticated workspace. The
    // one-time token was captured from the URL fragment and the fragment was
    // stripped by recovery-token.js before this script ran.
    const recovery = CM.recoveryToken;
    if (CM.teacherRecovery && recovery && recovery.isResetRoute()) {
      CM.teacherRecovery.render(recovery.token());
      return;
    }
    if (CM.server) {
      // The server screens ask CM.localDemo for the local workspace's entry
      // points; the published bundle carries neither module.
      CM.server.start();
      return;
    }
    const local = localPreview();
    if (local) local();
  }

  // `CM.app` may already exist: the local-preview module (present only in builds
  // that carry it) registers its starter here before this module loads.
  CM.app = CM.app || {};
  CM.app.boot = boot;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(typeof window !== 'undefined' ? window : globalThis);
