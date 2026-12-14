'use strict';
/*
 * The reliability section of the teacher analytics dashboard (R4). The panel
 * only formats what the API computed: a real coefficient with its metric and
 * counts when the sample qualifies, and the Persian reason with the eligible
 * counts when it does not. It never shows a placeholder number.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'core', 'analytics.js'));
require(path.join(root, 'src', 'ui', 'analytics.js'));

const P = shim.CM.analyticsPage;

test('an available coefficient shows the metric, value and eligible counts', () => {
  const panel = P.reliabilityPanel({
    reliability: {
      available: true,
      metric: 'kr20',
      metricLabel: 'KR-20',
      coefficient: 0.55,
      students: 12,
      items: 4,
      reason: null,
      interpretation: { level: 'low', label: 'کم', note: 'همسانی درونی پایین است.' },
      caution: 'ضریب پایایی همسانی درونی سؤال‌ها را می‌سنجد.'
    }
  });
  assert.match(panel.textContent, /پایایی آزمون/);
  assert.match(panel.textContent, /KR-20/);
  assert.match(panel.textContent, /کم/);
  assert.match(panel.textContent, /۱۲/);
  assert.match(panel.textContent, /۴/);
  assert.match(panel.textContent, /همسانی درونی/);
});

test('an unavailable coefficient shows the reason and the counts, never a value', () => {
  const panel = P.reliabilityPanel({
    reliability: {
      available: false,
      metric: null,
      metricLabel: null,
      coefficient: null,
      students: 4,
      items: 3,
      reason: 'برای محاسبهٔ پایایی دست‌کم ۱۰ پاسخ‌برگ واجد شرایط لازم است؛ اکنون ۴ پاسخ‌برگ در دسترس است.',
      interpretation: null,
      caution: 'ضریب پایایی همسانی درونی سؤال‌ها را می‌سنجد.'
    }
  });
  assert.match(panel.textContent, /نامشخص/);
  assert.match(panel.textContent, /۱۰ پاسخ‌برگ/);
  assert.match(panel.textContent, /۴ پاسخ‌برگ/);
  assert.doesNotMatch(panel.textContent, /۰٫/);
});

test('a missing reliability block falls back to an explanatory empty state', () => {
  const panel = P.reliabilityPanel({});
  assert.match(panel.textContent, /دادهٔ کافی برای محاسبهٔ پایایی/);
});

test('the reliability card is mounted in the class analytics panel', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'analytics.js'), 'utf8');
  const classPanel = source.slice(source.indexOf('function classPanel'), source.indexOf('function heatmap'));
  assert.match(classPanel, /reliabilityPanel\(report\)/);
});
