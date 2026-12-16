/*
 * Which build is running.
 *
 * The same sources produce two very different pages:
 *
 *  - the server workspace (`tools/build-frontend.mjs`), served by the API for
 *    every visitor of the deployed site: authentication is mandatory and there
 *    is no client-only workspace at all;
 *  - the standalone single-file build (`build.mjs`), a distributable offline
 *    copy that runs from `file://` with no server, so its demonstration
 *    workspace IS the product.
 *
 * The production build marks its page with `data-runtime="server"` on `<html>`;
 * the standalone build does not touch that attribute. Reading it at call time
 * (never cached) means a single flag decides every entry point, and the client
 * modules cannot disagree with each other about which mode they are in.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function attribute() {
    const el = root.document && root.document.documentElement;
    if (!el || typeof el.getAttribute !== 'function') return '';
    return String(el.getAttribute('data-runtime') || '');
  }

  /** True only for the page the production build emits. */
  function isServerBuild() {
    return attribute() === 'server';
  }

  /**
   * The client-only demonstration workspace ("local offline preview") stores
   * everything in this browser and has no real authentication, so it is only
   * available where it is the whole product: the standalone offline build.
   * On a served page it is closed — there is no route, query parameter or
   * global that re-opens it.
   */
  function localModeAllowed() {
    return !isServerBuild();
  }

  CM.runtime = {
    attribute: attribute,
    isServerBuild: isServerBuild,
    localModeAllowed: localModeAllowed
  };
})(typeof window !== 'undefined' ? window : globalThis);
