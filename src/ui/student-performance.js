/*
 * «عملکرد من» — the student's own performance overview.
 *
 * Every number on this page is computed by the server from released results
 * only; this module draws what the API returned and never derives a statistic
 * itself. When the data cannot support a claim (too few exams, a question with
 * no taxonomy, a manually graded question) the API says so and the page shows
 * that limitation instead of a guess.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach((key) => node.setAttribute(key, attrs[key]));
    (children || []).forEach((child) => {
      if (child) node.appendChild(child);
    });
    return node;
  }

  function fa(value) {
    return value == null ? '—' : U.faNum(value);
  }

  function pct(value) {
    return value == null ? '—' : U.faNum(value) + '٪';
  }

  function shortDate(value) {
    const full = U.formatDate(value);
    const parts = String(full).split('/');
    return parts.length >= 3 ? parts.slice(1).join('/') : full;
  }

  // ------------------------------------------------------------- 1. summary

  function summarySection(data) {
    const s = data.summary;
    return h('div', { class: 'stat-grid', 'data-testid': 'performance-summary' },
      D.statCard(
        'آزمون‌های شرکت‌کرده',
        fa(s.attempts),
        s.inProgress ? fa(s.inProgress) + ' آزمون ناتمام' : 'همهٔ تلاش‌های ثبت‌شده',
        'exam',
        'violet'
      ),
      D.statCard(
        'تکمیل‌شده و تصحیح‌شده',
        fa(s.graded),
        s.pendingManual ? fa(s.pendingManual) + ' در انتظار تصحیح دستی' : 'نهایی‌شده توسط معلم',
        'check',
        'green'
      ),
      D.statCard(
        'میانگین درصد نمره',
        pct(s.averagePercentage),
        s.analyzable ? 'از ' + fa(s.analyzable) + ' آزمون منتشرشده' : 'نتیجهٔ منتشرشده‌ای نیست',
        'chart',
        'violet'
      ),
      D.statCard(
        'میانگین درصد پاسخ صحیح',
        pct(s.averageSuccessRate),
        s.questions ? 'از ' + fa(s.questions) + ' سؤال بررسی‌شده' : 'سؤالی بررسی نشده',
        'reports',
        'orange'
      )
    );
  }

  // ---------------------------------------------------------- 2. trend chart

  function trendChart(points, onPick) {
    const width = 640;
    const height = 240;
    const pad = { top: 22, right: 46, bottom: 34, left: 14 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const svg = svgEl('svg', {
      viewBox: '0 0 ' + width + ' ' + height,
      class: 'chart-svg',
      role: 'img',
      'aria-label': 'نمودار روند درصد نمرهٔ آزمون‌ها',
      'data-testid': 'performance-trend'
    });

    [0, 25, 50, 75, 100].forEach((value) => {
      const y = pad.top + plotHeight * (1 - value / 100);
      svg.appendChild(
        svgEl('line', {
          x1: pad.left,
          x2: width - pad.right,
          y1: y,
          y2: y,
          stroke: 'var(--line)',
          'stroke-dasharray': value === 0 ? '' : '3 4'
        })
      );
      const label = svgEl('text', {
        x: width - pad.right + 8,
        y: y + 4,
        'font-size': 10,
        fill: 'var(--muted)'
      });
      label.textContent = U.faNum(value) + '٪';
      svg.appendChild(label);
    });

    const count = points.length;
    const xOf = (index) => (count === 1 ? pad.left + plotWidth / 2 : pad.left + (plotWidth * index) / (count - 1));
    const yOf = (value) => pad.top + plotHeight * (1 - U.clamp(Number(value) || 0, 0, 100) / 100);

    const coords = points.map((point, index) => ({ point: point, x: xOf(index), y: yOf(point.percentage) }));
    if (coords.length > 1) {
      const line = coords.map((entry, index) => (index === 0 ? 'M' : 'L') + entry.x + ' ' + entry.y).join(' ');
      const area =
        'M' + coords[0].x + ' ' + (pad.top + plotHeight) + ' ' +
        coords.map((entry) => 'L' + entry.x + ' ' + entry.y).join(' ') +
        ' L' + coords[coords.length - 1].x + ' ' + (pad.top + plotHeight) + ' Z';
      svg.appendChild(svgEl('path', { d: area, fill: 'rgba(124, 77, 246, 0.12)' }));
      svg.appendChild(
        svgEl('path', { d: line, fill: 'none', stroke: '#7c4df6', 'stroke-width': 2.5, 'stroke-linecap': 'round' })
      );
    }

    const labelEvery = count > 7 ? Math.ceil(count / 7) : 1;
    coords.forEach((entry, index) => {
      const dot = svgEl('g', {
        class: 'perf-point',
        'data-attempt-id': entry.point.attemptId,
        tabindex: '0',
        role: 'button',
        'aria-label': entry.point.examTitle + ' — ' + pct(entry.point.percentage)
      });
      dot.appendChild(
        svgEl('circle', {
          cx: entry.x,
          cy: entry.y,
          r: 5,
          fill: '#fff',
          stroke: index === coords.length - 1 ? '#e64a8d' : '#7c4df6',
          'stroke-width': 2.5
        })
      );
      const value = svgEl('text', {
        x: entry.x,
        y: entry.y - 11,
        'font-size': 10,
        fill: 'var(--ink)',
        'text-anchor': 'middle'
      });
      value.textContent = U.faNum(entry.point.percentage) + '٪';
      dot.appendChild(value);
      const title = svgEl('title');
      title.textContent = entry.point.examTitle + ' — ' + U.formatDateTime(entry.point.date) + ' — ' + pct(entry.point.percentage);
      dot.appendChild(title);
      dot.addEventListener('click', () => onPick(entry.point));
      dot.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onPick(entry.point);
        }
      });
      svg.appendChild(dot);

      if (index % labelEvery === 0 || index === count - 1) {
        const dateLabel = svgEl('text', {
          x: entry.x,
          y: height - 12,
          'font-size': 9,
          fill: 'var(--muted)',
          'text-anchor': 'middle'
        });
        dateLabel.textContent = shortDate(entry.point.date);
        svg.appendChild(dateLabel);
      }
    });

    return svg;
  }

  function openPoint(point, onOpenResult) {
    const modal = D.modal({ title: point.examTitle || 'آزمون', subtitle: 'نتیجهٔ منتشرشده' });
    D.append(modal.body, [
      h('div', { class: 'stat-grid' },
        D.statCard('نمره', fa(point.score) + ' از ' + fa(point.total), '', 'chart', 'violet'),
        D.statCard('درصد', pct(point.percentage), '', 'reports', 'green'),
        D.statCard('تاریخ شرکت', U.formatDateTime(point.date), point.workspaceName || '', 'calendar', 'orange')
      ),
      h('div', { class: 'chip-row' },
        D.badge('صحیح: ' + fa(point.correct), 'green'),
        D.badge('نادرست: ' + fa(point.wrong), 'red'),
        D.badge('بی‌پاسخ: ' + fa(point.blank), 'gray'),
        point.manual ? D.badge('تشریحی: ' + fa(point.manual), 'orange') : null
      )
    ]);
    if (onOpenResult) {
      modal.body.appendChild(
        D.button('مشاهدهٔ پاسخ‌برگ', {
          variant: 'secondary',
          small: true,
          onclick: () => {
            modal.close();
            onOpenResult(point.attemptId);
          }
        })
      );
    }
  }

  function trendSection(data, onPick) {
    const trend = data.trend;
    const card = h('div', { class: 'card analytics-chart perf-chart' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'روند نمره‌ها' }),
        h('span', { class: 'tiny muted', text: fa(data.timeline.length) + ' آزمون منتشرشده' })
      )
    );
    if (!data.timeline.length) {
      card.appendChild(D.emptyState('نمودار روند هنوز آماده نیست', 'پس از انتشار نتیجهٔ آزمون‌ها، روند نمره‌های شما اینجا رسم می‌شود.'));
      return card;
    }
    const wrap = h('div', { class: 'perf-chart-wrap' });
    wrap.appendChild(trendChart(data.timeline, onPick));
    card.appendChild(wrap);
    card.appendChild(
      h('p', { class: 'muted small', text: 'هر نقطه یک آزمون است؛ با انتخاب آن، عنوان، تاریخ و شمار پاسخ‌ها را می‌بینید.' })
    );
    card.appendChild(
      D.notice(
        trend.message,
        trend.available ? (trend.direction === 'up' ? 'ok' : trend.direction === 'down' ? 'warn' : 'info') : 'info'
      )
    );
    if (trend.available) {
      card.appendChild(
        h('div', { class: 'chip-row' },
          D.badge('اولین آزمون: ' + pct(trend.first), 'gray'),
          D.badge('آخرین آزمون: ' + pct(trend.last), 'violet'),
          D.badge('میانگین: ' + pct(trend.average), 'gray')
        )
      );
    }
    return card;
  }

  // ------------------------------------------------- 3. strengths & weakness

  function barRow(row) {
    const width = row.accuracy == null ? 0 : U.clamp(row.accuracy, 0, 100);
    return h('div', { class: 'perf-bar-row' },
      h('div', { class: 'perf-bar-label' },
        h('b', { text: row.name }),
        h('span', { class: 'tiny muted', text: (row.subject && row.subject !== row.name ? row.subject + ' · ' : '') + fa(row.samples) + ' سؤال' })
      ),
      h('div', { class: 'perf-bar-value' }, h('span', { class: 'tiny', text: pct(row.accuracy) })),
      h('div', { class: 'perf-bar-track' }, h('div', { class: 'perf-bar-fill', style: { width: width + '%' } }))
    );
  }

  function bucketCard(title, rows, emptyText, tone) {
    const card = h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: title })));
    if (!rows.length) {
      card.appendChild(h('p', { class: 'muted small', text: emptyText }));
      return card;
    }
    const list = h('div', { class: 'perf-bars' });
    rows.forEach((row) => list.appendChild(barRow(row)));
    card.appendChild(list);
    if (tone) card.appendChild(h('p', { class: 'tiny muted', text: tone }));
    return card;
  }

  function analysisSection(data) {
    const buckets = data.taxonomy;
    const sampleNote = 'تحلیل‌ها بر پایهٔ ' + fa(buckets.questions) + ' سؤال از نتایج منتشرشده است.';
    const host = h('div', { 'data-testid': 'performance-taxonomy' },
      D.pageHead('نقاط قوت و ضعف', sampleNote),
      h('div', { class: 'grid-2' },
        bucketCard(
          'درس‌ها و مباحث قوی',
          data.strengths.subjects.concat(data.strengths.topics).slice(0, 6),
          'هنوز مبحثی با نمونهٔ کافی و دقت ۷۵٪ یا بیشتر پیدا نشده است.'
        ),
        bucketCard(
          'نیاز به تمرین بیشتر',
          data.weaknesses.topics.concat(data.weaknesses.subjects).slice(0, 6),
          'با دادهٔ فعلی مبحثی با نمونهٔ کافی زیر ۶۰٪ نیست.'
        )
      )
    );

    if (buckets.topics.length) {
      const rows = buckets.topics.slice(0, 12);
      const table = h('table', { class: 'data-table' },
        h('thead', null,
          h('tr', null,
            h('th', { text: 'مبحث' }),
            h('th', { text: 'فصل' }),
            h('th', { text: 'درس' }),
            h('th', { text: 'سؤال' }),
            h('th', { text: 'صحیح' }),
            h('th', { text: 'نادرست' }),
            h('th', { text: 'بی‌پاسخ' }),
            h('th', { text: 'دقت' })
          )
        ),
        h('tbody', null,
          rows.map((row) =>
            h('tr', null,
              h('td', { text: row.name }),
              h('td', { text: row.chapter || '—' }),
              h('td', { text: row.subject || '—' }),
              h('td', { text: fa(row.samples) }),
              h('td', { text: fa(row.correct) }),
              h('td', { text: fa(row.wrong) }),
              h('td', { text: fa(row.blank) }),
              h('td', null, D.badge(pct(row.accuracy), row.accuracy >= 75 ? 'green' : row.accuracy < 60 ? 'red' : 'orange'))
            )
          )
        )
      );
      host.appendChild(
        h('div', { class: 'card' },
          h('div', { class: 'card-head' },
            h('h3', { text: 'جزئیات مبحثی' }),
            h('span', { class: 'tiny muted', text: 'کمترین دقت در ابتدا' })
          ),
          h('div', { class: 'table-wrap' }, table)
        )
      );
    }

    if (buckets.limitations.length) {
      buckets.limitations.forEach((text) => host.appendChild(D.notice(text, 'warn')));
    }
    return host;
  }

  // ------------------------------------------------------ 4. recommendations

  function recommendationSection(data) {
    const card = h('div', { class: 'card', 'data-testid': 'performance-recommendations' },
      h('div', { class: 'card-head' }, h('h3', { text: 'پیشنهاد برای پیشرفت' }))
    );
    const items = data.recommendations.items || [];
    if (!items.length) {
      card.appendChild(h('p', { class: 'muted small', text: data.recommendations.note }));
      return card;
    }
    const list = h('div', { class: 'perf-advice' });
    items.forEach((item) => {
      list.appendChild(
        h('div', { class: 'perf-advice-item' },
          h('div', { class: 'list-icon' }, D.icon(item.kind === 'subject' || item.kind === 'strength' ? 'star' : 'reports', 17)),
          h('div', { class: 'grow' },
            h('b', { text: item.title }),
            h('p', { class: 'small muted', text: item.detail })
          ),
          D.badge(fa(item.samples) + ' سؤال', 'gray')
        )
      );
    });
    card.appendChild(list);
    card.appendChild(
      h('p', { class: 'tiny muted', text: 'این پیشنهادها فقط از درصد پاسخ صحیح همان مبحث ساخته می‌شوند و بر پایهٔ دادهٔ کافی‌اند.' })
    );
    return card;
  }

  // --------------------------------------------------------- 5. exam details

  function examRow(exam, onOpenResult) {
    const taxonomyChips = []
      .concat((exam.taxonomy.subjects || []).map((name) => D.badge(name, 'violet')))
      .concat((exam.taxonomy.chapters || []).map((name) => D.badge('فصل: ' + name, 'gray')))
      .concat((exam.taxonomy.topics || []).slice(0, 3).map((name) => D.badge(name, 'gray')));
    return h('div', { class: 'card perf-exam', 'data-attempt-id': exam.attemptId },
      h('div', null,
        h('div', { class: 'inline' },
          h('b', { text: exam.examTitle }),
          exam.examType === 'practice' ? D.badge('تمرینی', 'gray') : null,
          exam.workspaceName ? D.badge(exam.workspaceName, 'gray') : null
        ),
        h('div', { class: 'tiny muted', text: U.formatDateTime(exam.date) }),
        h('div', { class: 'chip-row', style: { marginTop: '6px' } },
          D.badge('صحیح: ' + fa(exam.correct), 'green'),
          D.badge('نادرست: ' + fa(exam.wrong), 'red'),
          D.badge('بی‌پاسخ: ' + fa(exam.blank), 'gray'),
          exam.manual ? D.badge('تشریحی: ' + fa(exam.manual), 'orange') : null
        ),
        taxonomyChips.length ? h('div', { class: 'chip-row', style: { marginTop: '6px' } }, taxonomyChips) : null
      ),
      h('div', { class: 'perf-exam-score' },
        h('strong', { text: fa(exam.score) + ' / ' + fa(exam.total) }),
        h('span', { class: 'tiny muted', text: pct(exam.percentage) }),
        onOpenResult
          ? D.button('جزئیات', { variant: 'ghost', small: true, onclick: () => onOpenResult(exam.attemptId) })
          : null
      )
    );
  }

  function examsSection(data, onOpenResult) {
    const card = h('div', { class: 'card', 'data-testid': 'performance-exams' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'آزمون‌های تحلیل‌شده' }),
        h('span', { class: 'tiny muted', text: fa(data.exams.length) + ' آزمون' })
      )
    );
    if (!data.exams.length) {
      card.appendChild(
        D.emptyState('هنوز نتیجهٔ منتشرشده‌ای ندارید', 'پس از تصحیح و انتشار نتیجه توسط معلم، جزئیات هر آزمون اینجا نمایش داده می‌شود.')
      );
      return card;
    }
    const list = h('div', { class: 'perf-exam-list' });
    data.exams.forEach((exam) => list.appendChild(examRow(exam, onOpenResult)));
    card.appendChild(list);
    return card;
  }

  // ---------------------------------------------------------------- render

  async function render(options) {
    const opts = options || {};
    const host = opts.host;
    const client = opts.client;
    const workspaceId = opts.workspaceId;
    if (!host || !client) return;
    host.textContent = '';
    host.appendChild(h('div', { class: 'loading', text: 'در حال محاسبهٔ عملکرد…' }));

    let data;
    try {
      const query = workspaceId ? '?workspaceId=' + encodeURIComponent(workspaceId) : '';
      data = await client.get('/student/performance' + query);
    } catch (error) {
      host.textContent = '';
      host.appendChild(D.notice((error && error.message) || 'دریافت عملکرد ممکن نشد.', 'error'));
      return;
    }

    host.textContent = '';
    const onOpenResult = opts.onOpenResult || null;
    const pick = (point) => openPoint(point, onOpenResult);
    host.appendChild(
      D.pageHead(
        'عملکرد من',
        'تحلیل آزمون‌های آنلاین شما بر پایهٔ نتایجی که معلم منتشر کرده است — بدون آزمون ناتمام و نتیجهٔ منتشرنشده'
      )
    );
    host.appendChild(summarySection(data));

    if (!data.summary.analyzable) {
      host.appendChild(
        D.emptyState(
          'هنوز آزمون قابل تحلیلی ندارید',
          data.summary.attempts
            ? 'آزمون‌های شما ثبت شده‌اند؛ به‌محض انتشار نتیجه توسط معلم، نمودار و تحلیل‌ها اینجا ساخته می‌شود.'
            : 'وقتی در اولین آزمون شرکت کنید و معلم نتیجه را منتشر کند، عملکرد شما اینجا تحلیل می‌شود.'
        )
      );
    } else {
      host.appendChild(trendSection(data, pick));
      host.appendChild(analysisSection(data));
      host.appendChild(recommendationSection(data));
    }
    host.appendChild(examsSection(data, onOpenResult));

    if (data.notes && data.notes.length) {
      const notes = h('div', { class: 'perf-notes' });
      data.notes.forEach((text) => notes.appendChild(D.notice(text, 'info')));
      host.appendChild(notes);
    }
  }

  CM.studentPerformance = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
