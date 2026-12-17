#!/usr/bin/env node
/*
 * Which source modules the published production bundle carries.
 *
 * The development page (index.html, served by tools/dev-server.mjs) loads every
 * module listed there — including the client-only demonstration workspace, which
 * a developer needs. The production page is built from that same page minus every
 * module marked `data-local-preview`, so the deployed site carries no
 * local-workspace code at all: nothing to call, not merely a flag to flip.
 *
 * The standalone artifact (build.mjs) inlines every module, because the local
 * workspace is the whole product there.
 *
 * The marker check below is the build's own proof: if a marked module ever leaks
 * back into the bundle, its API names reappear and the build fails instead of
 * publishing a page the audit already refused.
 */

/** The attribute index.html uses to mark a module as local-preview only. */
export const LOCAL_PREVIEW_ATTRIBUTE = 'data-local-preview';

const SCRIPT_PATTERN = /<script src="([^"]+)"([^>]*)><\/script>/g;

/**
 * Splits the page's script tags into the modules the production bundle carries
 * and the ones it leaves out.
 */
export function selectProductionSources(html) {
  const selected = [];
  const excluded = [];
  for (const match of String(html).matchAll(SCRIPT_PATTERN)) {
    const source = match[1];
    const attributes = match[2] || '';
    if (attributes.includes(LOCAL_PREVIEW_ATTRIBUTE)) excluded.push(source);
    else selected.push(source);
  }
  return { selected, excluded };
}

/**
 * Identifiers that exist only in the local workspace and its browser-local data
 * layer. None of them may survive into the published bundle.
 *
 * They are written the way terser leaves them: property names and string
 * literals are never mangled here (`mangle.properties` is off and must stay
 * off), so a leaked module brings these names with it even after minification.
 * `CM.` prefixes are deliberately not used — the `CM` binding is mangled.
 */
export const LOCAL_PREVIEW_MARKERS = [
  'localModeAllowed', // src/core/runtime.js
  'createStore', // src/core/store.js
  'getDiagnostics', // src/core/store.js and the workspace screens
  'ImportService', // src/core/import-service.js
  'uiState', // src/ui/shell.js
  'addNotice', // src/ui/shell.js
  'parseHash', // src/ui/shell.js
  'refreshChrome', // src/ui/shell.js
  'handleExternalChange', // src/ui/shell.js
  'PRIMARY_MOBILE', // src/ui/shell.js
  'cmec_nav_collapsed', // src/ui/shell.js
  'نسخه نمایشی محلی', // the demo entry the workspace owns
  'حالت نمایشی محلی',
  'ورود نمایشی'
];

/** Every marker still present in `code` — an empty list means the bundle is clean. */
export function findLocalPreviewLeaks(code) {
  const text = String(code);
  return LOCAL_PREVIEW_MARKERS.filter((marker) => text.includes(marker));
}

/**
 * The starter the bootstrapper reads is never assigned by published code: the
 * bundle may mention the name, but only the excluded module ever sets it.
 */
const STARTER_ASSIGNMENT = /\bstartLocal\s*=(?!=)/;

export function assignsLocalPreviewStarter(code) {
  return STARTER_ASSIGNMENT.test(String(code));
}
