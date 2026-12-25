'use strict';
/*
 * Accessibility contract of the served screens that the 3.0.1 pass changed:
 * the sign-in stage, the teacher workspace shell, the dashboard headings and
 * definition list, the mobile «بیشتر» control, and the focus-ring contrast.
 *
 * The DOM shim is the one the other UI tests already use; no new dependency is
 * introduced. Assertions are made against the rendered tree, not the source.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
const { CM } = require('./support/harness');
const { findAll, byClass } = shim;

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'ui', 'dom.js'));
require(path.join(root, 'src', 'ui', 'auth-screen.js'));
require(path.join(root, 'src', 'ui', 'teacher-dashboard-shared.js'));
require(path.join(root, 'src', 'ui', 'server-teacher.js'));

const A = CM.authScreen;

function headings(node) {
  return findAll(node, (child) => /^H[1-6]$/.test(child.tagName));
}

function textOf(node) {
  return findAll(node, (child) => child.tagName === 'SPAN' || child.tagName === 'B')
    .map((child) => child.textContent)
    .join(' ')
    .trim();
}

// ---------------------------------------------------------------- sign-in

test('the sign-in stage has exactly one main landmark and one top-level heading', () => {
  const shell = A.shell({ content: A.head('ورود معلم', 'با ایمیل وارد شوید.', 'پنل معلم') });
  assert.equal(findAll(shell, (node) => node.tagName === 'MAIN').length, 1);
  const main = findAll(shell, (node) => node.tagName === 'MAIN')[0];
  assert.ok(main.classList.contains('auth-form-panel'));
  assert.ok(findAll(main, (node) => node.classList.contains('auth-form-title')).length === 1);
  const hs = headings(shell);
  assert.equal(hs.filter((node) => node.tagName === 'H1').length, 1, 'one h1 per page');
  assert.equal(hs.filter((node) => node.tagName === 'H3').length, 0, 'no heading level is skipped');
  // The brand column is complementary, not a second main landmark.
  assert.equal(findAll(shell, (node) => node.tagName === 'ASIDE').length, 1);
});

// -------------------------------------------------------- teacher workspace

async function renderTeacherOverview() {
  const host = shim.renderHost();
  let bodyNode = null;
  CM.serverCtx = {
    state: {
      view: 'overview',
      workspace: { id: 'ws-1', name: 'Workspace One', role: 'owner' },
      workspaceId: 'ws-1',
      session: { kind: 'user', user: { name: 'Teacher One' } },
      client: {
        get: async () => ({
          counts: { classes: 2, students: 3, questions: 4, exams: 1, assignments: 1, attempts: 1, publishedExams: 1, pendingGrading: 2 },
          recentExams: [],
          recentSubmissions: []
        })
      }
    },
    app: () => host,
    setView: (el, children) => {
      el.textContent = '';
      (Array.isArray(children) ? children : [children]).forEach((child) => child && el.appendChild(child));
    },
    errorBox: (message) => CM.dom.h('div', { role: 'alert', text: message }),
    infoBox: (message) => CM.dom.h('div', { text: message }),
    label: (text, control) => CM.dom.h('label', null, text, control),
    withBusy: () => (fn) => fn,
    shellHeader: () => CM.dom.h('header'),
    pageHead: () => CM.dom.h('div'),
    logout: () => {},
    renderTeacher: async () => {},
    enterSession: async () => {},
    renderAuth: () => {}
  };
  await CM.serverTeacher.render('overview');
  // The main landmark is the body the shell built, inside the host tree.
  bodyNode = findAll(host, (node) => node.tagName === 'MAIN')[0];
  return { host, bodyNode };
}

test('the teacher workspace has exactly one main landmark and a named mobile control', async () => {
  const { host, bodyNode } = await renderTeacherOverview();
  assert.ok(bodyNode, 'the page content is a main landmark');
  assert.equal(findAll(host, (node) => node.tagName === 'MAIN').length, 1, 'only one main landmark');
  assert.ok(bodyNode.classList.contains('view'));

  const navs = findAll(host, (node) => node.tagName === 'NAV');
  navs.forEach((nav) => assert.ok(nav.getAttribute('aria-label'), 'every navigation landmark has a name'));

  const more = findAll(host, (node) => node.tagName === 'BUTTON' && node.classList.contains('more-btn'))[0];
  assert.ok(more, 'the mobile «بیشتر» control exists');
  const visibleLabel = more.children.find((child) => child.tagName === 'SPAN');
  assert.equal(visibleLabel.textContent, 'بیشتر');
  const accessibleName = more.getAttribute('aria-label') || '';
  assert.ok(accessibleName.includes(visibleLabel.textContent), 'the accessible name contains the visible label');
  assert.match(accessibleName, /بیشتر/);
  assert.equal(more.getAttribute('aria-controls'), 'server-nav-drawer');
  assert.equal(more.getAttribute('aria-expanded'), 'false');
});

test('the teacher dashboard keeps one h1 and uses h2 for card titles', async () => {
  const { host, bodyNode } = await renderTeacherOverview();
  const hs = headings(bodyNode);
  assert.equal(hs.filter((node) => node.tagName === 'H1').length, 1, 'the hero is the only h1');
  assert.equal(hs[0].tagName, 'H1');
  const afterHero = hs.slice(1);
  assert.ok(afterHero.length >= 3, 'card titles are headings');
  afterHero.forEach((node) => assert.equal(node.tagName, 'H2', 'card titles follow the h1 at the next level'));
  assert.equal(hs.filter((node) => node.tagName === 'H3').length, 0);
  // No heading level is skipped in document order.
  let previous = 0;
  hs.forEach((node) => {
    const level = Number(node.tagName.slice(1));
    if (previous) assert.ok(level <= previous + 1, `heading level jumps from h${previous} to h${level}`);
    previous = level;
  });
});

test('dashboard definition lists wrap every dt/dd in a dl', async () => {
  const { bodyNode } = await renderTeacherOverview();
  const dls = findAll(bodyNode, (node) => node.tagName === 'DL');
  assert.ok(dls.length >= 1, 'the mode card renders a real definition list');
  dls.forEach((dl) => {
    const terms = dl.children.filter((child) => child.tagName === 'DT');
    const defs = dl.children.filter((child) => child.tagName === 'DD');
    assert.ok(terms.length > 0, 'a dl carries terms');
    assert.equal(terms.length, defs.length, 'every term has one definition');
    dl.children.forEach((child) => {
      assert.ok(child.tagName === 'DT' || child.tagName === 'DD', 'a dl contains only dt/dd');
    });
  });
  // Every dt/dd in the page belongs to a dl (never a bare div.kv).
  const allTerms = findAll(bodyNode, (node) => node.tagName === 'DT' || node.tagName === 'DD');
  const insideDl = dls.reduce((count, dl) => count + dl.children.filter((c) => c.tagName === 'DT' || c.tagName === 'DD').length, 0);
  assert.equal(allTerms.length, insideDl);
  const bareKv = findAll(bodyNode, (node) => node.classList.contains('kv') && node.tagName !== 'DL');
  assert.equal(bareKv.length, 0, 'no dt/dd sits in a non-dl .kv container');
});

// ------------------------------------------------------- focus and contrast

test('focus indicators are visible and meet contrast against the page surface', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');
  const token = (name) => {
    const match = new RegExp('--' + name + ':\\s*(#[0-9a-fA-F]{6})').exec(css);
    assert.ok(match, `--${name} is defined`);
    return match[1];
  };
  const luminance = (hex) => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const contrast = (a, b) => {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const surface = token('surface');
  const bg = token('bg');
  // Every focus-visible rule names a brand token, not the old pale lilac.
  const focusRules = css.split('\n').filter((line) => line.includes(':focus-visible') && line.includes('outline'));
  assert.ok(focusRules.length >= 5);
  focusRules.forEach((rule) => {
    assert.match(rule, /outline:\s*\d+px solid var\(--(?:brand-\d+|blue)\)/, rule);
    assert.doesNotMatch(rule, /#c4b0fb/i, 'the pale focus colour that failed contrast is gone');
  });
  assert.doesNotMatch(css, /#c4b0fb/i);

  for (const name of ['brand-500', 'brand-600', 'brand-700']) {
    const color = token(name);
    assert.ok(contrast(color, surface) >= 3, `--${name} reaches 3:1 against --surface`);
    assert.ok(contrast(color, bg) >= 3, `--${name} reaches 3:1 against --bg`);
  }
  // The outline is at least 2px everywhere, so it is not a hairline.
  focusRules.forEach((rule) => {
    const width = Number(/outline:\s*(\d+)px/.exec(rule)[1]);
    assert.ok(width >= 2, rule);
  });
});
