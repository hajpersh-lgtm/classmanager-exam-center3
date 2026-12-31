/*
 * Exam-schedule poster — layer 3, the exam list.
 *
 * The class can have one exam or forty: the list is one column of rows whose
 * height the layer computes from the number of exams, so a longer schedule makes
 * a taller sheet rather than a cropped, clipped or overlapping one. Rows are laid
 * at cumulative steps from the block's own top, so no row can ever be drawn over
 * another, and the block's height is exactly its head plus its rows — the last
 * row always ends on the block's bottom edge.
 *
 * A title that does not fit its column even at the smallest size takes a second
 * line, and that row is taller by exactly one line: the block is measured before
 * it is drawn, so a long title is never cut and never pushes into its neighbour.
 *
 * Every row draws its own title, Jalali date, start time and duration as Persian
 * type on the canvas. Nothing here is an image, and nothing here is optional:
 * an exam without a title never reaches this layer (the model drops it).
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function kit() {
    return (CM && CM.examPosterKit) || {};
  }

  const SECTION_HEAD_H = 76;
  const ROW_H = 132;
  const ROW_H_COMPACT = 116;
  /** Above this many exams the rows switch to the tighter rhythm. */
  const COMPACT_AFTER = 8;
  /** The height one extra title line adds to a row, at the design width. */
  const EXTRA_LINE = 38;
  /** The height of one title line, at the design width. */
  const LINE_H = 36;
  /**
   * A row never shrinks below the first value nor grows past the second: the
   * rhythm stays even whether the panel is short of rows or has room to spare.
   */
  const ROW_MIN = 90;
  const ROW_MAX = 152;

  function scaleOf(area) {
    const K = kit();
    const reference = K.REFERENCE_WIDTH || 952;
    const width = Number(area && area.width) || 0;
    return width > 0 ? width / reference : 1;
  }

  function compactFor(count) {
    return count > COMPACT_AFTER;
  }

  /** The base height of one row, before any extra title line. */
  function rowHeight(count, k) {
    return (compactFor(count) ? ROW_H_COMPACT : ROW_H) * k;
  }

  /** The width a title may use inside a row of this width. */
  function titleWidth(width, k, compact) {
    const gutter = (compact ? 64 : 78) * k;
    const timeW = (compact ? 160 : 186) * k;
    return Math.max(80, width - 28 * k - gutter - (timeW + 20 * k));
  }

  /** The title of one exam as one line, or as two when it cannot fit. */
  function titleLinesOf(ctx, exam, width, k, compact) {
    const K = kit();
    const maxWidth = titleWidth(width, k, compact);
    const maxSize = Math.round((compact ? 28 : 32) * k);
    const minSize = Math.round((compact ? 20 : 22) * k);
    if (ctx && typeof K.titleLines === 'function') {
      return K.titleLines(ctx, exam.title, maxWidth, 700, maxSize, minSize, compact ? 2 : 3);
    }
    // No canvas to measure with: allocate the second line from the character
    // count, which can only over-estimate the room a title needs.
    const capacity = Math.max(10, Math.floor(maxWidth / (minSize * 0.52)));
    return String(exam.title).length <= capacity ? [exam.title] : [exam.title, ''];
  }

  /**
   * The block's own geometry: how many rows, how tall each one is, and therefore
   * how tall the block is. `height` is exact, so the engine can stack blocks
   * without measuring a canvas.
   *
   * `options.width` is the content width the art layer allows; `options.measure`
   * is a canvas context when one is available, so a title's second line is
   * decided by real text measurement. `options.available` is the height the
   * panel leaves for this block: the rows share it evenly, so a short schedule
   * fills the panel instead of leaving a hole above the signature.
   */
  function measure(m, options) {
    const opts = options || {};
    const width = Number(opts.width) || (kit().REFERENCE_WIDTH || 952);
    const k = width / (kit().REFERENCE_WIDTH || 952);
    const list = m && Array.isArray(m.exams) ? m.exams : [];
    const compact = compactFor(list.length);
    const extraLine = Math.round(EXTRA_LINE * k);
    const headH = Math.round(SECTION_HEAD_H * k);

    const lines = list.map((exam) => titleLinesOf(opts.measure, exam, width, k, compact));
    const extraTotal = lines.reduce((sum, row) => sum + (row.length - 1) * extraLine, 0);

    // Whole pixels, so the rows of a long list stay exactly one on top of the
    // next however the scale falls.
    let base = Math.round(rowHeight(list.length, k));
    const available = Number(opts.available) || 0;
    if (available > 0 && list.length) {
      const room = Math.floor((available - headH - extraTotal) / list.length);
      base = Math.max(Math.round(ROW_MIN * k), Math.min(Math.round(ROW_MAX * k), room));
    }

    const heights = [];
    const tops = [];
    let y = 0;
    lines.forEach((row) => {
      const height = base + (row.length - 1) * extraLine;
      tops.push(y);
      heights.push(height);
      y += height;
    });

    return {
      scale: k,
      rows: list.length,
      compact,
      headH,
      rowHeight: base,
      extraLine,
      heights,
      tops,
      lines,
      height: headH + y
    };
  }

  /** The top edge of one row, inside the block's area. Never overlaps its neighbour. */
  function rowTop(area, info, index) {
    return area.y + info.headH + info.tops[index];
  }

  function draw(ctx, m, area) {
    const list = m && Array.isArray(m.exams) ? m.exams : [];
    if (!list.length) return;
    // The area is the block the engine laid out, so its own height is the
    // rhythm this drawing must use — never a second, different one.
    const info = measure(m, { width: area.width, measure: ctx, available: area.height });
    const k = info.scale;
    const frame = { left: area.x, right: area.x + area.width, k };

    drawSectionHead(ctx, m, area, info);
    drawSpine(ctx, area, info);
    list.forEach((exam, index) => {
      drawExamRow(ctx, exam, index, frame, info, area);
    });
  }

  function drawSectionHead(ctx, m, area, info) {
    const K = kit();
    const k = info.scale;
    const baseline = area.y + 44 * k;
    const right = area.x + area.width;

    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, Math.round(34 * k));
    ctx.fillText('آزمون‌های جاری', right, baseline);

    const underlineW = 96 * k;
    ctx.fillStyle = K.brandGradient(ctx, right - underlineW, 0, right, 0);
    K.roundRect(ctx, right - underlineW, baseline + 14 * k, underlineW, 6 * k, 3 * k);
    ctx.fill();

    // The count as a filled badge: the one number a reader scans for.
    const countText = K.faNumber(info.rows) + ' آزمون';
    ctx.font = K.font(700, Math.round(22 * k));
    const pillW = ctx.measureText(countText).width + 40 * k;
    const pillH = 36 * k;
    ctx.fillStyle = K.brandGradient(ctx, area.x, 0, area.x + pillW, 0);
    K.roundRect(ctx, area.x, baseline - 25 * k, pillW, pillH, pillH / 2);
    ctx.fill();
    ctx.fillStyle = K.COLORS.white;
    ctx.textAlign = 'center';
    ctx.fillText(countText, area.x + pillW / 2, baseline);
  }

  /**
   * The spine the exam list hangs from: one gradient line from the first row to
   * the last, so the exams read as one schedule instead of a stack of cards.
   */
  function drawSpine(ctx, area, info) {
    const K = kit();
    const k = info.scale;
    const x = area.x + area.width - 3;
    const top = area.y + info.headH + 18 * k;
    const bottom = area.y + info.headH + (info.height - info.headH) - 18 * k;
    const gradient = ctx.createLinearGradient(0, top, 0, Math.max(top + 1, bottom));
    gradient.addColorStop(0, K.COLORS.brand);
    gradient.addColorStop(1, K.COLORS.pink);
    ctx.strokeStyle = gradient;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
  }

  /**
   * One exam. Not a card in a stack: a numbered editorial row with its start
   * time set large on the left, its title and Jalali date on the right, hung on
   * the shared spine and separated only by a hairline.
   */
  function drawExamRow(ctx, exam, index, frame, info, area) {
    const K = kit();
    const k = frame.k;
    const right = frame.right;
    const left = frame.left;
    const top = rowTop(area, info, index);
    const height = info.heights[index];
    const midY = top + height / 2;

    ctx.fillStyle = K.COLORS.line;
    ctx.fillRect(left, top + height - 0.75, right - left, 1.5);

    // The exam's own point on the spine.
    ctx.fillStyle = K.COLORS.white;
    ctx.beginPath();
    ctx.arc(right - 3, midY, 10 * k, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = K.brandGradient(ctx, right - 3, midY - 7 * k, right - 3, midY + 7 * k);
    ctx.beginPath();
    ctx.arc(right - 3, midY, 7 * k, 0, Math.PI * 2);
    ctx.fill();

    // The row number, set large in the gutter so the order reads at a glance.
    const numSize = Math.round((info.compact ? 46 : 56) * k);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.font = K.font(800, numSize);
    ctx.fillStyle = 'rgba(109,59,245,0.26)';
    ctx.fillText(K.faNumber(index + 1), right - 28 * k, midY + numSize / 3);

    // Start time and duration, the anchor a student scans for first.
    const timeW = (info.compact ? 160 : 186) * k;
    if (exam.start) {
      ctx.textAlign = 'left';
      ctx.font = K.font(800, Math.round((info.compact ? 32 : 40) * k));
      ctx.fillStyle = K.brandGradient(ctx, left, midY - 40 * k, left + timeW, midY);
      ctx.fillText(exam.start, left, midY + (info.compact ? 5 : 8) * k);
      ctx.font = K.font(600, Math.round((info.compact ? 18 : 20) * k));
      ctx.fillStyle = K.COLORS.muted;
      ctx.fillText(
        exam.duration ? K.faNumber(exam.duration) + ' دقیقه' : 'شروع آزمون',
        left,
        midY + (info.compact ? 30 : 36) * k
      );
    }

    const textRight = right - 28 * k - (info.compact ? 64 : 78) * k;
    const textWidth = titleWidth(frame.right - frame.left, k, info.compact);
    const maxSize = Math.round((info.compact ? 28 : 32) * k);
    const minSize = Math.round((info.compact ? 20 : 22) * k);
    const lines = info.lines && info.lines[index]
      ? info.lines[index]
      : titleLinesOf(ctx, exam, frame.right - frame.left, k, info.compact);
    const lineH = LINE_H * k;
    const firstY = midY - ((lines.length - 1) * lineH) / 2 - 4 * k;

    ctx.textAlign = 'right';
    ctx.fillStyle = K.COLORS.ink;
    lines.forEach((line, lineIndex) => {
      const fitted = K.fitTextScaled(ctx, line, textWidth, 700, maxSize, minSize);
      ctx.font = K.font(700, fitted.size);
      ctx.fillText(fitted.text, textRight, firstY + lineIndex * lineH);
    });

    if (exam.date) {
      const metaSize = Math.round((info.compact ? 19 : 21) * k);
      ctx.font = K.font(500, metaSize);
      ctx.fillStyle = K.COLORS.muted;
      const dateText = K.fitText(ctx, exam.date, textWidth - 30 * k);
      const dateW = ctx.measureText(dateText).width;
      const dateY = firstY + (lines.length - 1) * lineH + 32 * k;
      ctx.fillText(dateText, textRight, dateY);
      K.drawIcon(ctx, 'calendar', textRight - dateW - 28 * k, dateY - 13 * k, 19 * k, K.COLORS.brand);
    }
  }

  CM.examPosterExams = {
    SECTION_HEAD_H,
    ROW_H,
    ROW_H_COMPACT,
    COMPACT_AFTER,
    EXTRA_LINE,
    LINE_H,
    ROW_MIN,
    ROW_MAX,
    scaleOf,
    compactFor,
    rowHeight,
    titleWidth,
    titleLinesOf,
    measure,
    rowTop,
    draw
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPosterExams;
})(typeof window !== 'undefined' ? window : globalThis);
