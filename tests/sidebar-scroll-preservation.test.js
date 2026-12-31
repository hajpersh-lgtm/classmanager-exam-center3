'use strict';
/*
 * Teacher workspace — the sidebar keeps its scroll offset across navigation.
 *
 * Every navigation rebuilds the whole shell, so without carrying the offset the
 * menu snaps back to its first row and a teacher working from an item near the
 * bottom loses their place on every click. What this file pins is *which*
 * element carries that offset: the stylesheet makes `.sidebar` the scroll
 * container (`height: 100vh; overflow-y: auto`) and `.nav` inside it is a plain
 * flex column, so reading `.nav` would always yield 0 and the restore would
 * silently do nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'ui', 'server-teacher.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');

/** The `render(view)` function body of the teacher shell. */
function renderSource() {
  const start = source.indexOf('async function render(view) {');
  assert.ok(start > 0, 'the teacher shell render function exists');
  const end = source.indexOf('function isCollapsed()', start);
  assert.ok(end > start, 'render is defined before the sidebar helpers');
  return source.slice(start, end);
}

/** The `.sidebar` rule block from the stylesheet. */
function sidebarRule() {
  const start = css.indexOf('.sidebar {');
  assert.ok(start > 0, 'the sidebar rule exists');
  return css.slice(start, css.indexOf('}', start) + 1);
}

test('the sidebar is the element that actually scrolls', () => {
  const rule = sidebarRule();
  assert.match(rule, /height:\s*100vh/, 'the sidebar is bounded to the viewport');
  assert.match(rule, /overflow-y:\s*auto/, 'the sidebar owns the vertical scroll');
});

test('the shell carries the sidebar offset across the rebuild', () => {
  const body = renderSource();
  assert.match(
    body,
    /const navScroll = \(root\.document\.querySelector\('\.sidebar'\) \|\| \{\}\)\.scrollTop \|\| 0;/,
    'the offset is read from the scrolling sidebar'
  );
  assert.doesNotMatch(
    body,
    /querySelector\('\.sidebar \.nav'\)/,
    'the non-scrolling .nav element is not used as the scroll source'
  );
  assert.match(
    body,
    /const freshNav = root\.document\.querySelector\('\.sidebar'\);\s*\n\s*if \(freshNav && navScroll\) freshNav\.scrollTop = navScroll;/,
    'the rebuilt sidebar receives the offset it had'
  );
});

test('the offset is restored after the new shell is in the document', () => {
  const body = renderSource();
  const setView = body.indexOf('ctx().setView(host, [');
  const restore = body.indexOf('freshNav.scrollTop = navScroll');
  assert.ok(setView > 0, 'the shell is replaced through setView');
  assert.ok(restore > setView, 'the offset is written after the rebuilt shell exists');
});
