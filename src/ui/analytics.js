/*
 * Server mode — exam analytics dashboard.
 *
 * Every figure on this page is computed by the API from persisted attempts and
 * grading records; this module only draws it. Charts are plain inline SVG so
 * the dashboard needs no charting dependency and stays readable in RTL.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const A = CM.analytics;
  const h = D.h;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const LEVEL_TONES = { hard: 'red', medium: 'orange', easy: 'green', unknown: 'gray' };

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function workspaceId() {
    return state().workspaceId;
  }

  function fa(value) {
    return value == null || value === '' ? '—' : U.faNum(value);
  }

  function pct(value) {
    return value == null ? '—' : U.faNum(value) + '٪';
  }

  function svgEl(tag, attrs, children) {
    const el = root.document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach((key) => {
      if (attrs[key] === undefined || attrs[key] === null) return;
      el.setAttribute(key, String(attrs[key]));
    });
    (children || []).forEach((child) => child && el.appendChild(child));
    return el;
  }

  function svgText(x, y, value, attrs) {
    const node = svgEl('text', Object.assign({ x: x, y: y, 'font-size': 11, fill: 'var(--muted)' }, attrs || {}));
    node.textContent = String(value);
    return node;
  }

  function chart(title, note, body) {
    return h('div', { class: 'card analytics-chart' },
      h('div', { class: 'card-head' }, h('h3', { text: title }), note ? h('span', { class: 'muted small', text: note }) : null),
      body
    );
  }

  /** Vertical bars: the score distribution across percentage bands. */
  function distributionChart(bands) {
    const width = 480;
    const height = 200;
    const pad = { top: 18, bottom: 30, left: 30, right: 10 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const max = Math.max(1, ...bands.map((band) => band.count));
    const slot = plotWidth / Math.max(1, bands.length);
    const barWidth = Math.min(46, slot * 0.6);
    const svg = svgEl('svg', { viewBox: '0 0 ' + width + ' ' + height, class: 'chart-svg', role: 'img', 'aria-label': 'نمودار توزیع درصد نمره‌ها' });
    [0, 0.5, 1].forEach((ratio) => {
      const y = pad.top + plotHeight - plotHeight * ratio;
      svg.appendChild(svgEl('line', { x1: pad.left, x2: width - pad.right, y1: y, y2: y, stroke: 'var(--line)', 'stroke-dasharray': ratio === 0 ? '' : '3 4' }));
      svg.appendChild(svgText(pad.left - 6, y + 4, U.faNum(Math.round(max * ratio)), { 'text-anchor': 'end', 'font-size': 10 }));
    });
    bands.forEach((band, index) => {
      const x = pad.left + slot * index + (slot - barWidth) / 2;
      const barHeight = (band.count / max) * plotHeight;
      const y = pad.top + plotHeight - barHeight;
      svg.appendChild(svgEl('rect', {
        x: x,
        y: y,
        width: barWidth,
        height: Math.max(band.count ? 3 : 0, barHeight),
        rx: 5,
        fill: 'url(#analytics-bar)'
      }));
      svg.appendChild(svgText(x + barWidth / 2, y - 6, U.faNum(band.count), { 'font-size': 11, fill: 'var(--ink)', 'font-weight': 600 }));
      svg.appendChild(svgText(x + barWidth / 2, height - 10, band.label, { 'font-size': 10 }));
    });
    const defs = svgEl('defs', {}, [
      svgEl('linearGradient', { id: 'analytics-bar', x1: '0', y1: '0', x2: '0', y2: '1' }, [
        svgEl('stop', { offset: '0%', 'stop-color': '#a340e0' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#6d3bf5' })
      ])
    ]);
    svg.insertBefore(defs, svg.firstChild);
    return svg;
  }

  /** A line with an area under it: the average across the exam history. */
  function trendChart(points, label) {
    const width = 520;
    const height = 210;
    const pad = { top: 18, bottom: 34, left: 34, right: 14 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const svg = svgEl('svg', { viewBox: '0 0 ' + width + ' ' + height, class: 'chart-svg', role: 'img', 'aria-label': label || 'نمودار روند میانگین' });
    [0, 25, 50, 75, 100].forEach((value) => {
      const y = pad.top + plotHeight - (value / 100) * plotHeight;
      svg.appendChild(svgEl('line', { x1: pad.left, x2: width - pad.right, y1: y, y2: y, stroke: 'var(--line)', 'stroke-dasharray': value ? '3 4' : '' }));
      svg.appendChild(svgText(pad.left - 6, y + 4, U.faNum(value), { 'text-anchor': 'end', 'font-size': 10 }));
    });
    const step = points.length > 1 ? plotWidth / (points.length - 1) : 0;
    const coords = points.map((point, index) => ({
      x: pad.left + (points.length > 1 ? step * index : plotWidth / 2),
      y: pad.top + plotHeight - (U.clamp(point.percentage, 0, 100) / 100) * plotHeight,
      point: point
    }));
    const line = coords.map((entry, index) => (index ? 'L' : 'M') + entry.x.toFixed(1) + ' ' + entry.y.toFixed(1)).join(' ');
    const area = line + ' L' + coords[coords.length - 1].x.toFixed(1) + ' ' + (pad.top + plotHeight) + ' L' + coords[0].x.toFixed(1) + ' ' + (pad.top + plotHeight) + ' Z';
    svg.appendChild(svgEl('path', { d: area, fill: 'rgba(124, 77, 246, 0.12)' }));
    svg.appendChild(svgEl('path', { d: line, fill: 'none', stroke: '#7c4df6', 'stroke-width': 2.5, 'stroke-linecap': 'round' }));
    coords.forEach((entry, index) => {
      const dot = svgEl('circle', { cx: entry.x, cy: entry.y, r: entry.point.current ? 5.5 : 4, fill: '#fff', stroke: entry.point.current ? '#e64a8d' : '#7c4df6', 'stroke-width': 2.5 });
      dot.appendChild(svgEl('title', {}, [root.document.createTextNode(entry.point.title + ' — ' + pct(entry.point.percentage))]));
      svg.appendChild(dot);
      svg.appendChild(svgText(entry.x, entry.y - 11, pct(entry.point.percentage), { 'font-size': 10, fill: 'var(--ink)' }));
      svg.appendChild(svgText(entry.x, height - 12, U.faNum(index + 1), { 'font-size': 10 }));
    });
    return svg;
  }

  /** Participation ring: submitted answer sheets out of the eligible class. */
  function participationRing(value) {
    const size = 150;
    const radius = 56;
    const circumference = 2 * Math.PI * radius;
    const share = value == null ? 0 : U.clamp(value, 0, 100);
    const svg = svgEl('svg', { viewBox: '0 0 ' + size + ' ' + size, class: 'chart-ring', role: 'img', 'aria-label': 'نمودار مشارکت' });
    svg.appendChild(svgEl('circle', { cx: size / 2, cy: size / 2, r: radius, fill: 'none', stroke: 'var(--line)', 'stroke-width': 14 }));
    svg.appendChild(svgEl('circle', {
      cx: size / 2,
      cy: size / 2,
      r: radius,
      fill: 'none',
      stroke: 'url(#analytics-ring)',
      'stroke-width': 14,
      'stroke-linecap': 'round',
      'stroke-dasharray': circumference.toFixed(1),
      'stroke-dashoffset': (circumference * (1 - share / 100)).toFixed(1),
      transform: 'rotate(-90 ' + size / 2 + ' ' + size / 2 + ')'
    }));
    svg.appendChild(svgEl('defs', {}, [
      svgEl('linearGradient', { id: 'analytics-ring', x1: '0', y1: '0', x2: '1', y2: '1' }, [
        svgEl('stop', { offset: '0%', 'stop-color': '#6d3bf5' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#e64a8d' })
      ])
    ]));
    svg.appendChild(svgText(size / 2, size / 2 + 2, value == null ? '—' : U.faNum(value) + '٪', { 'text-anchor': 'middle', 'font-size': 22, 'font-weight': 700, fill: 'var(--ink)' }));
    svg.appendChild(svgText(size / 2, size / 2 + 22, 'مشارکت', { 'text-anchor': 'middle', 'font-size': 11 }));
    return svg;
  }

  /** A labelled bar used inside tables and cards. */
  function meter(value, tone) {
    const share = value == null ? 0 : U.clamp(value, 0, 100);
    return h('div', { class: 'meter' },
      h('span', { class: 'meter-fill' + (tone ? ' meter-' + tone : ''), style: { width: share + '%' } })
    );
  }

  function levelBadge(level) {
    return D.badge(A.levelLabel(level), LEVEL_TONES[level] || 'gray');
  }

  function scoreKpi(report) {
    const scores = report.class.scores;
    return h('div', { class: 'stats-grid' },
      D.statCard('میانگین', scores.mean == null ? '—' : pct(scores.mean), U.faNum(scores.count) + ' پاسخ‌برگ معتبر', 'chart', 'violet'),
      D.statCard('میانه', scores.median == null ? '—' : pct(scores.median), 'نیمی بالاتر، نیمی پایین‌تر', 'reports', 'blue'),
      D.statCard('بیشترین', scores.max == null ? '—' : pct(scores.max), 'بالاترین درصد', 'up', 'green'),
      D.statCard('کمترین', scores.min == null ? '—' : pct(scores.min), 'پایین‌ترین درصد', 'down', 'orange'),
      D.statCard('پراکندگی', scores.stdDev == null ? '—' : U.faNum(scores.stdDev), 'انحراف معیار درصدها', 'filter', 'gray'),
      D.statCard('شرکت‌کنندگان', U.faNum(report.class.participation.submitted), U.faNum(report.class.participation.eligible) + ' دانش‌آموز واجد شرایط', 'users', 'blue'),
      D.statCard('نرخ مشارکت', pct(report.class.participation.percent), 'پاسخ‌برگ ارسالی از کل کلاس', 'check', 'green'),
      D.statCard('در انتظار تصحیح', U.faNum(report.validity.pendingManual), 'پاسخ‌برگ با نمرهٔ دستی', 'clock', 'orange')
    );
  }

  function trendSummary(trend) {
    if (!trend.available) {
      const missing = trend.scope === 'workspace'
        ? 'برای مقایسه، دست‌کم دو آزمون منتشرشدهٔ همین فضای کاری با پاسخ‌برگ لازم است.'
        : 'برای مقایسه، دست‌کم دو آزمون منتشرشدهٔ همین کلاس با پاسخ‌برگ لازم است.';
      return D.notice(missing, 'info');
    }
    const direction = trend.direction;
    const tone = direction === 'up' ? 'green' : direction === 'down' ? 'red' : 'gray';
    const label = direction === 'up' ? 'پیشرفت' : direction === 'down' ? 'افت' : 'بدون تغییر محسوس';
    return h('div', { class: 'trend-summary' },
      D.badge(label, tone),
      h('span', { class: 'small muted', text: 'تغییر نسبت به آزمون قبلی: ' + (trend.delta == null ? '—' : U.faNum(trend.delta) + ' واحد درصد') })
    );
  }

  /**
   * Internal-consistency card. It draws only what the API computed; when the
   * sample is below the documented minimum it shows the reason and the counts
   * instead of a coefficient, never a placeholder number.
   */
  function reliabilityPanel(report) {
    const rel = report && report.reliability;
    const students = rel && rel.students != null ? rel.students : 0;
    const items = rel && rel.items != null ? rel.items : 0;
    const counts = h('p', { class: 'small muted', text: 'پاسخ‌برگ واجد شرایط: ' + U.faNum(students) + ' · سؤال واجد شرایط: ' + U.faNum(items) });
    if (!rel || !rel.available) {
      return h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'پایایی آزمون' }), D.badge('نامشخص', 'gray')),
        D.notice((rel && rel.reason) || 'دادهٔ کافی برای محاسبهٔ پایایی وجود ندارد.', 'info'),
        counts,
        rel && rel.caution ? h('p', { class: 'small muted', text: rel.caution }) : null
      );
    }
    const band = rel.interpretation || {};
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'پایایی آزمون' }),
        D.badge(
          rel.metricLabel + ' · ' + U.faNum(rel.coefficient, { maximumFractionDigits: 3 }),
          band.level === 'low' || band.level === 'borderline' ? 'orange' : 'green'
        )
      ),
      h('div', { class: 'stats-grid' },
        D.statCard('ضریب پایایی', U.faNum(rel.coefficient, { maximumFractionDigits: 3 }), rel.metricLabel, 'chart', 'violet'),
        D.statCard('پاسخ‌برگ واجد شرایط', U.faNum(rel.students), 'پاسخ‌برگ نهایی با نمرهٔ معتبر', 'users', 'blue'),
        D.statCard('سؤال واجد شرایط', U.faNum(rel.items), 'سؤال با نمرهٔ معتبر', 'bank', 'gray'),
        D.statCard('تفسیر', band.label || '—', band.note || '', 'check', band.level === 'low' ? 'orange' : 'green')
      ),
      rel.interpretation && rel.interpretation.note ? D.notice(rel.interpretation.note, 'info') : null,
      rel.caution ? h('p', { class: 'small muted', text: rel.caution }) : null
    );
  }

  function classPanel(report) {
    const byClass = report.class.byClass;
    const trend = report.class.trend;
    // Without a class filter the series spans the whole workspace, so the card
    // must not claim it is one class's history.
    const trendTitle = trend.scope === 'workspace' ? 'روند آزمون‌های فضای کاری' : 'روند کلاس';
    const trendNote = trend.scope === 'workspace'
      ? 'میانگین درصد پاسخ‌برگ‌های معتبر همهٔ کلاس‌ها در آزمون‌های منتشرشده'
      : 'میانگین درصد پاسخ‌برگ‌های همین کلاس در آزمون‌های تخصیص‌یافته به آن';
    return [
      h('div', { class: 'grid-2' },
        chart('توزیع درصد نمره‌ها', U.faNum(report.class.scores.count) + ' پاسخ‌برگ', distributionChart(report.class.distribution)),
        chart(trendTitle, trendNote, h('div', null, trendSummary(trend), trend.available ? trendChart(trend.points, 'نمودار ' + trendTitle) : null))
      ),
      h('div', { class: 'grid-2' },
        chart('مشارکت', U.faNum(report.class.participation.submitted) + ' از ' + U.faNum(report.class.participation.eligible),
          h('div', { class: 'ring-wrap' }, participationRing(report.class.participation.percent))),
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'عملکرد کلاس‌ها' })),
          byClass.length
            ? D.dataTable(['کلاس', 'شرکت‌کننده', 'واجد شرایط', 'مشارکت', 'میانگین'], byClass.map((row) => [
                row.className,
                U.faNum(row.submitted),
                U.faNum(row.eligible),
                h('div', null, h('span', { class: 'small', text: pct(row.participation) }), meter(row.participation, 'violet')),
                h('div', null, h('span', { class: 'small', text: pct(row.average) }), meter(row.average, 'green'))
              ]))
            : D.emptyState('کلاسی به این آزمون متصل نیست.', 'برای تحلیل کلاسی، آزمون را به یک کلاس تخصیص دهید.')
        )
      ),
      reliabilityPanel(report)
    ];
  }

  function heatmap(report) {
    const questions = report.questions.filter((question) => !question.requiresManual);
    if (!questions.length || !report.students.length) {
      return D.emptyState('ماتریس عملکرد آماده نیست.', 'برای رسم ماتریس، پاسخ خودکار تصحیح‌شده لازم است.');
    }
    const students = report.students.filter((student) => student.percentage != null);
    const grid = h('div', { class: 'heatmap' });
    grid.style.setProperty('--heat-questions', String(questions.length));
    grid.appendChild(h('div', { class: 'heat-cell heat-corner', text: 'دانش‌آموز' }));
    questions.forEach((question) => {
      grid.appendChild(h('div', { class: 'heat-head', title: question.text, text: U.faNum(question.order + 1) }));
    });
    students.forEach((student) => {
      grid.appendChild(h('div', { class: 'heat-name', title: student.studentName, text: student.studentName }));
      questions.forEach((question) => {
        const cell = (question.cells || []).find((entry) => entry.studentId === student.studentId);
        const state = !cell || !cell.answered ? 'blank' : cell.isCorrect === true ? 'ok' : cell.isCorrect === false ? 'bad' : 'manual';
        grid.appendChild(h('div', {
          class: 'heat-cell heat-' + state,
          title: student.studentName + ' · سؤال ' + U.faNum(question.order + 1) + ' · ' + (state === 'ok' ? 'درست' : state === 'bad' ? 'نادرست' : state === 'blank' ? 'بی‌پاسخ' : 'دستی'),
          text: state === 'ok' ? '✓' : state === 'bad' ? '✕' : state === 'blank' ? '–' : '…'
        }));
      });
    });
    return h('div', { class: 'heatmap-wrap' }, grid);
  }

  function questionCard(question) {
    const taxonomy = question.taxonomy || {};
    const chips = [taxonomy.subject, taxonomy.chapter, taxonomy.topic].filter(Boolean);
    return h('div', { class: 'analytics-question' },
      h('div', { class: 'analytics-question-head' },
        h('div', null,
          h('strong', { text: U.faNum(question.order + 1) + '. ' + question.text }),
          h('div', { class: 'chips' },
            levelBadge(question.difficulty),
            question.ambiguous ? D.badge('احتمال ابهام', 'orange') : null,
            question.requiresManual ? D.badge('تصحیح دستی', 'gray') : null,
            question.adjusted ? D.badge('اصلاح دستی: ' + U.faNum(question.adjusted), 'violet') : null,
            chips.length ? h('span', { class: 'small muted', text: chips.join(' · ') }) : h('span', { class: 'small muted', text: 'مبحث ثبت نشده' })
          )
        ),
        h('div', { class: 'analytics-question-score' },
          h('b', { text: pct(question.accuracy) }),
          h('small', { class: 'muted', text: 'دقت' })
        )
      ),
      meter(question.accuracy, question.accuracy != null && question.accuracy < 40 ? 'red' : question.accuracy != null && question.accuracy < 70 ? 'orange' : 'green'),
      h('div', { class: 'analytics-question-stats' },
        h('span', { text: 'درست: ' + U.faNum(question.correct) }),
        h('span', { text: 'نادرست: ' + U.faNum(question.incorrect) }),
        h('span', { text: 'بی‌پاسخ: ' + U.faNum(question.unanswered) }),
        h('span', { text: 'میانگین نمره: ' + fa(question.averageEarned) + ' از ' + fa(question.points) }),
        question.discrimination == null ? null : h('span', { text: 'تمایز: ' + U.faNum(question.discrimination) })
      ),
      // A grouped true/false question is reported statement by statement.
      Array.isArray(question.statements) && question.statements.length
        ? h('div', { class: 'analytics-wrong' },
            h('span', { class: 'small muted', text: 'دقت گزاره‌ها: ' }),
            h('span', { class: 'small', text: question.statements.map((row) => row.text + ' (' + pct(row.accuracy) + ')').join(' · ') })
          )
        : null,
      question.topWrong.length
        ? h('div', { class: 'analytics-wrong' },
            h('span', { class: 'small muted', text: 'گزینه‌های اشتباه پرتکرار: ' }),
            h('span', { class: 'small', text: question.topWrong.map((option) => option.label + ' (' + U.faNum(option.count) + ')').join(' · ') })
          )
        : null,
      question.ambiguityHints.length
        ? D.notice('نشانهٔ ابهام: ' + question.ambiguityHints.join(' '), 'warn')
        : null
    );
  }

  function questionsPanel(report) {
    return [
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'عملکرد دانش‌آموزان در هر سؤال' }),
          h('span', { class: 'muted small', text: '✓ درست · ✕ نادرست · – بی‌پاسخ' })
        ),
        heatmap(report)
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تحلیل سؤال‌به‌سؤال' }),
          h('span', { class: 'muted small', text: U.faNum(report.questions.length) + ' سؤال' })
        ),
        report.questions.length
          ? h('div', { class: 'analytics-questions' }, report.questions.map(questionCard))
          : D.emptyState('سؤالی برای تحلیل نیست.', 'این آزمون سؤالی ندارد یا پاسخ‌برگی ثبت نشده است.')
      )
    ];
  }

  async function openStudent(report, student) {
    const modal = D.modal({
      title: student.studentName,
      subtitle: report.exam.title + ' · ' + (student.className || 'بدون کلاس'),
      wide: true,
      body: h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' })
    });
    try {
      const data = await client().get('/analytics/exams/' + report.exam.id + '/students/' + student.studentId);
      ctx().setView(modal.body, [
        h('div', { class: 'stats-grid' },
          D.statCard('نمره', fa(data.score.score) + ' از ' + fa(data.score.total), 'نمرهٔ ثبت‌شده', 'exam', 'violet'),
          D.statCard('درصد', pct(data.score.percentage), 'نسبت به بارم کل', 'chart', 'blue'),
          D.statCard('تغییر نسبت به قبل', data.comparison.delta == null ? '—' : U.faNum(data.comparison.delta) + ' واحد', data.comparison.previous ? data.comparison.previous.title : 'سابقهٔ قبلی نیست', 'up', 'green')
        ),
        h('div', { class: 'grid-2' },
          h('div', { class: 'card' },
            h('div', { class: 'card-head' }, h('h3', { text: 'نقاط قوت' })),
            data.strengths.length
              ? h('div', { class: 'chips' }, data.strengths.map((row) => D.badge(row.topic + ' ' + pct(row.accuracy), 'green')))
              : h('p', { class: 'small muted', text: 'مبحثی با دقت ۷۵٪ یا بیشتر دیده نشد.' })
          ),
          h('div', { class: 'card' },
            h('div', { class: 'card-head' }, h('h3', { text: 'نقاط ضعف' })),
            data.weaknesses.length
              ? h('div', { class: 'chips' }, data.weaknesses.map((row) => D.badge(row.topic + ' ' + pct(row.accuracy), 'red')))
              : h('p', { class: 'small muted', text: 'مبحثی زیر ۶۰٪ دقت دیده نشد.' })
          )
        ),
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'پاسخ‌ها و کلید' })),
          D.dataTable(['سؤال', 'پاسخ دانش‌آموز', 'پاسخ صحیح', 'وضعیت', 'نمره'], data.questions.map((row) => [
            h('div', null, h('span', { class: 'row-title', text: U.faNum(row.order + 1) + '. ' + row.text }), h('span', { class: 'sub', text: [row.taxonomy.subject, row.taxonomy.chapter, row.taxonomy.topic].filter(Boolean).join(' · ') || 'بدون مبحث' })),
            row.answerText || '—',
            row.correctText || '—',
            row.requiresManual ? D.badge('دستی', 'gray') : row.isCorrect ? D.badge('درست', 'green') : D.badge('نادرست', 'red'),
            fa(row.earned) + ' از ' + fa(row.points)
          ]))
        ),
        h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'سابقهٔ خود دانش‌آموز' })),
          data.history.length > 1
            ? D.dataTable(['آزمون', 'تاریخ', 'درصد'], data.history.map((row) => [row.title, U.formatDateTime(row.date), pct(row.percentage)]))
            : h('p', { class: 'small muted', text: 'این نخستین آزمون ثبت‌شدهٔ این دانش‌آموز است؛ مقایسه‌ای وجود ندارد.' })
        )
      ]);
    } catch (error) {
      ctx().setView(modal.body, [ctx().errorBox(error.message)]);
    }
  }

  function studentsPanel(report) {
    if (!report.students.length) {
      return D.emptyState('پاسخ‌برگی برای تحلیل فردی نیست.', 'پس از شرکت دانش‌آموزان و تصحیح، تحلیل فردی اینجا نمایش داده می‌شود.');
    }
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'عملکرد دانش‌آموزان' }), h('span', { class: 'muted small', text: U.faNum(report.students.length) + ' نفر' })),
      D.dataTable(['رتبه', 'دانش‌آموز', 'کلاس', 'نمره', 'درصد', 'نقاط ضعف', 'جزئیات'], report.students.map((row) => [
        row.rank ? U.faNum(row.rank) : '—',
        h('div', null, h('span', { class: 'row-title', text: row.studentName }), h('span', { class: 'sub', text: row.studentCode || '—' })),
        row.className || '—',
        fa(row.score) + ' از ' + fa(row.total),
        h('div', null, h('span', { class: 'small', text: pct(row.percentage) }), meter(row.percentage, row.percentage != null && row.percentage < 50 ? 'red' : 'green')),
        row.weaknesses.length ? h('span', { class: 'small', text: row.weaknesses.map((topic) => topic.topic).join(' · ') }) : h('span', { class: 'small muted', text: '—' }),
        D.button('مشاهده', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openStudent(report, row) })
      ]))
    );
  }

  function teachingPanel(report) {
    const plan = report.teaching;
    return [
      plan.limitations.length ? D.notice(plan.limitations.join(' '), 'warn') : null,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'پیشنهاد جلسهٔ آینده' }),
          D.badge('اعتبار: ' + plan.confidence, plan.confidence === 'قابل اتکا' ? 'green' : plan.confidence === 'نمونهٔ کم' ? 'orange' : 'gray')
        ),
        plan.suggestions.length
          ? h('div', { class: 'analytics-suggestions' }, plan.suggestions.map((row) =>
              h('div', { class: 'analytics-suggestion' },
                h('div', { class: 'analytics-suggestion-head' },
                  h('strong', { text: row.topic }),
                  h('span', { class: 'small muted', text: [row.subject, row.chapter].filter(Boolean).join(' · ') })
                ),
                meter(row.accuracy, row.accuracy < 40 ? 'red' : row.accuracy < 60 ? 'orange' : 'violet'),
                h('p', { class: 'small', text: row.reason }),
                h('p', { class: 'small analytics-action', text: 'پیشنهاد: ' + row.action })
              )
            ))
          : D.emptyState('پیشنهاد داده‌محوری وجود ندارد.', 'با نمونهٔ فعلی هیچ مبحثی زیر آستانهٔ ضعف نیست.')
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'دقت به تفکیک مبحث' })),
        plan.topics.length
          ? D.dataTable(['مبحث', 'درس / فصل', 'پاسخ', 'درست', 'دقت'], plan.topics.map((row) => [
              row.topic,
              [row.subject, row.chapter].filter(Boolean).join(' · ') || '—',
              U.faNum(row.samples),
              U.faNum(row.correct),
              h('div', null, h('span', { class: 'small', text: pct(row.accuracy) }), meter(row.accuracy, row.accuracy != null && row.accuracy < 60 ? 'red' : 'green'))
            ]))
          : D.emptyState('تحلیل مبحثی ممکن نیست.', 'برای سؤال‌های این آزمون مبحث یا فصل ثبت نشده است.')
      )
    ];
  }

  async function render(body) {
    ctx().setView(body, [h('div', { class: 'loading', text: 'در حال بارگذاری تحلیل…' })]);
    let exams;
    let classes;
    try {
      [exams, classes] = await Promise.all([
        client().get('/workspaces/' + workspaceId() + '/exams'),
        client().get('/workspaces/' + workspaceId() + '/classes')
      ]);
    } catch (error) {
      ctx().setView(body, [ctx().errorBox(error.message)]);
      return;
    }
    const published = exams.filter((exam) => exam.status === 'published');
    if (!published.length) {
      ctx().setView(body, [
        ctx().pageHead('تحلیل آزمون', 'تحلیل کلاس، سؤال و دانش‌آموز بر پایهٔ پاسخ‌برگ‌های واقعی'),
        D.emptyState('آزمون منتشرشده‌ای برای تحلیل نیست.', 'ابتدا آزمون را بسازید، منتشر کنید و به کلاس تخصیص دهید.',
          D.button('رفتن به آزمون‌ها', { variant: 'primary', small: true, onclick: () => ctx().renderTeacher('exams') }))
      ]);
      return;
    }

    const filters = { examId: published[0].id, classId: '', subject: '', from: '', to: '' };
    let tab = 'class';
    const examSelect = D.select(published.map((exam) => ({
      value: exam.id,
      label: exam.title + ' · ' + (exam.grade || '—') + (exam.subject ? ' · ' + exam.subject : '')
    })), filters.examId);
    const classSelect = D.select([{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((row) => ({ value: row.id, label: row.name }))), '');
    const subjects = Array.from(new Set(published.map((exam) => exam.subject).filter(Boolean)));
    const subjectSelect = D.select([{ value: '', label: 'همه درس‌ها' }].concat(subjects.map((value) => ({ value: value, label: value }))), '');
    const fromPicker = CM.datepicker.create({ dateOnly: true, ariaLabel: 'از تاریخ', placeholder: 'از تاریخ', onChange: () => { filters.from = fromPicker.getValue(); load(); } });
    const toPicker = CM.datepicker.create({ dateOnly: true, ariaLabel: 'تا تاریخ', placeholder: 'تا تاریخ', onChange: () => { filters.to = toPicker.getValue(); load(); } });

    const filterRow = h('div', { class: 'filters' }, examSelect, classSelect, subjectSelect, fromPicker.el, toPicker.el);
    const reportHost = h('div');
    const tabHost = h('div', { class: 'analytics-tabs', role: 'tablist' });
    let panelHost = h('div');

    function renderTabs(report) {
      const tabs = [
        ['class', 'تحلیل کلاس', 'chart'],
        ['questions', 'سؤال‌به‌سؤال', 'bank'],
        ['students', 'تحلیل فردی', 'users'],
        ['teaching', 'پیشنهاد تدریس', 'star']
      ];
      ctx().setView(tabHost, tabs.map(([id, label, icon]) =>
        h('button', {
          type: 'button',
          class: 'analytics-tab' + (tab === id ? ' active' : ''),
          role: 'tab',
          'aria-selected': tab === id ? 'true' : 'false',
          onclick: () => {
            tab = id;
            renderTabs(report);
          }
        }, D.icon(icon, 16), h('span', { text: label }))
      ));
      renderPanel(report);
    }

    function renderPanel(report) {
      const children =
        tab === 'questions' ? questionsPanel(report)
        : tab === 'students' ? [studentsPanel(report)]
        : tab === 'teaching' ? teachingPanel(report)
        : classPanel(report);
      ctx().setView(panelHost, children);
    }

    async function load() {
      const query = [];
      if (filters.classId) query.push('classId=' + encodeURIComponent(filters.classId));
      if (filters.subject) query.push('subject=' + encodeURIComponent(filters.subject));
      if (filters.from) query.push('from=' + encodeURIComponent(filters.from));
      if (filters.to) query.push('to=' + encodeURIComponent(filters.to));
      const url = '/analytics/exams/' + filters.examId + (query.length ? '?' + query.join('&') : '');
      ctx().setView(reportHost, [h('div', { class: 'loading', text: 'در حال محاسبهٔ تحلیل…' })]);
      let report;
      try {
        report = await client().get(url);
      } catch (error) {
        ctx().setView(reportHost, [ctx().errorBox(error.message)]);
        return;
      }
      const notes = report.validity.notes || [];
      const aiLearningHost = h('div');
      let aiLearningRequest = 0;
      function renderAiLearningResult(result) {
        const analysis = result.analysis || {};
        const priorityLabel = (value) => value === 'high' ? 'زیاد' : value === 'medium' ? 'متوسط' : 'کم';
        const sections = [
          h('div', { class: 'card-head' },
            h('h3', { text: 'نتیجهٔ تحلیل هوشمند کلاس' }),
            D.badge('نیازمند تأیید معلم', 'orange')
          ),
          h('p', { class: 'small muted', text: 'نمونه: ' + U.faNum(result.sampleSize) + ' پاسخ‌برگ · ' + U.faNum(result.questionCount) + ' سؤال · مدل: ' + (result.model || '—') }),
          h('p', { text: analysis.summary || '—' })
        ];
        if (analysis.strengths && analysis.strengths.length) {
          sections.push(h('div', { class: 'card' },
            h('h4', { text: 'نقاط قوت کلاس' }),
            analysis.strengths.map((row) => h('div', { class: 'analytics-suggestion' },
              h('strong', { text: row.topic }),
              h('p', { class: 'small muted', text: row.evidence })
            ))
          ));
        }
        if (analysis.learningGaps && analysis.learningGaps.length) {
          sections.push(h('div', { class: 'card' },
            h('h4', { text: 'شکاف‌های یادگیری' }),
            analysis.learningGaps.map((row) => h('div', { class: 'analytics-suggestion' },
              h('div', { class: 'inline' }, h('strong', { text: row.topic }), D.badge('اولویت ' + priorityLabel(row.priority), row.priority === 'high' ? 'red' : 'orange')),
              h('p', { class: 'small muted', text: row.evidence })
            ))
          ));
        }
        if (analysis.nextLesson) {
          sections.push(h('div', { class: 'card' },
            h('h4', { text: 'پیشنهاد موضوع جلسهٔ بعد' }),
            h('strong', { text: analysis.nextLesson.topic }),
            h('p', { text: analysis.nextLesson.objective }),
            h('p', { class: 'small muted', text: 'پیش‌نیازها: ' + ((analysis.nextLesson.prerequisites || []).join('، ') || 'ثبت نشده') })
          ));
        }
        if (analysis.practiceRecommendations && analysis.practiceRecommendations.length) {
          sections.push(h('div', { class: 'card' },
            h('h4', { text: 'تمرین‌های پیشنهادی' }),
            analysis.practiceRecommendations.map((row) => h('div', { class: 'analytics-suggestion' },
              h('strong', { text: row.skill + ' · ' + row.exerciseType }),
              h('p', { class: 'small muted', text: 'تعداد: ' + U.faNum(row.quantity) + ' · سطح: ' + row.difficulty }),
              h('p', { class: 'small', text: row.rationale })
            ))
          ));
        }
        if (analysis.remedialPath && analysis.remedialPath.length) {
          sections.push(h('div', { class: 'card' },
            h('h4', { text: 'مسیر جبرانی پیشنهادی کلاس' }),
            D.dataTable(['گام', 'فعالیت', 'معیار موفقیت'], analysis.remedialPath.map((row) => [row.step, row.activity, row.successCriterion]))
          ));
        }
        if (analysis.limitations && analysis.limitations.length) {
          sections.push(D.notice('محدودیت‌ها: ' + analysis.limitations.join(' '), 'warn'));
        }
        sections.push(D.notice('این موارد صرفاً پیشنهاد هوش مصنوعی هستند؛ هیچ برنامهٔ تدریس، تمرین، نمره یا نتیجه‌ای خودکار تغییر نکرده است.', 'info'));
        ctx().setView(aiLearningHost, sections);
      }
      const runAiLearning = D.button('اجرای تحلیل هوشمند کلاس', {
        variant: 'secondary',
        icon: 'sparkles',
        onclick: async () => {
          const requestId = ++aiLearningRequest;
          ctx().setView(aiLearningHost, [h('div', { class: 'loading', text: 'در حال تحلیل داده‌های تجمیعی کلاس…' })]);
          D.setBusy(runAiLearning, true);
          try {
            const result = await client().post('/exams/' + filters.examId + '/ai-learning-analysis', {});
            if (requestId === aiLearningRequest) renderAiLearningResult(result);
          } catch (error) {
            if (requestId === aiLearningRequest) {
              ctx().setView(aiLearningHost, [ctx().errorBox(error.message || 'تحلیل هوشمند کلاس انجام نشد.')]);
            }
          } finally {
            D.setBusy(runAiLearning, false);
          }
        }
      });
      const aiLearningCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تحلیل هوشمند یادگیری کلاس' }),
          D.badge('پیشنهادی؛ با بازبینی معلم', 'violet')
        ),
        h('p', { class: 'small muted', text: 'با استفاده از داده‌های تجمیعی پاسخ‌برگ‌های تصحیح‌شده، نقاط قوت و ضعف، موضوع جلسهٔ بعد، تمرین و مسیر جبرانی پیشنهاد می‌شود. پاسخ‌های خام و مشخصات دانش‌آموزان برای این تحلیل ارسال نمی‌شوند.' }),
        runAiLearning,
        aiLearningHost
      );
      panelHost = h('div');
      ctx().setView(reportHost, [
        h('div', { class: 'analytics-head' },
          h('div', null,
            h('h2', { class: 'analytics-title', text: report.exam.title }),
            h('p', { class: 'small muted', text: [report.exam.grade, report.exam.subject, U.faNum(report.exam.questionCount) + ' سؤال', 'بارم ' + fa(report.exam.totalScore)].filter(Boolean).join(' · ') })
          ),
          D.badge(U.faNum(report.validity.validAttempts) + ' پاسخ‌برگ معتبر', report.validity.lowSample ? 'orange' : 'green')
        ),
        notes.length ? D.notice(notes.join(' '), 'info') : null,
        aiLearningCard,
        scoreKpi(report),
        tabHost,
        panelHost
      ]);
      renderTabs(report);
    }

    examSelect.addEventListener('change', () => { filters.examId = examSelect.value; load(); });
    classSelect.addEventListener('change', () => { filters.classId = classSelect.value; load(); });
    subjectSelect.addEventListener('change', () => { filters.subject = subjectSelect.value; load(); });

    ctx().setView(body, [
      ctx().pageHead('تحلیل آزمون', 'تحلیل کلاس، سؤال و دانش‌آموز بر پایهٔ پاسخ‌برگ‌های ثبت‌شده'),
      h('div', { class: 'card analytics-filters' }, filterRow),
      reportHost
    ]);
    await load();
  }

  CM.analyticsPage = { render: render, reliabilityPanel: reliabilityPanel };
})(typeof window !== 'undefined' ? window : globalThis);
