/*
 * Xdars — single source of truth for the application version.
 * The build tooling and the backend mirror this value; tests/version.test.js
 * fails when any of them drift, so a release only has to be bumped here and in
 * package.json (which the build reads and cross-checks).
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  CM.VERSION = '2.2.1';
})(typeof window !== 'undefined' ? window : globalThis);
