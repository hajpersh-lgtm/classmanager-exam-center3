/*
 * Exam-schedule poster — layer 3, the exam list.
 *
 * The class can have one exam or forty: the list is one column of rows whose
 * height the layer computes from the number of exams, so a longer schedule makes
 * a taller sheet rather than a cropped, clipped or overlapping one. Rows are laid
 * at fixed steps from the block's own top, so no row can ever be drawn over
 * another, and the block's height is exactly its head plus its rows — the last
 * row always ends on the block's bottom edge.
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

  const SECTION_HEAD_H = 84;
  const ROW_H = 142;
  const ROW_H_COMPACT = 112;
  /** Above this many exams the rows switch to the tighter rhythm. */
  const COMPACT_AFTER = 8;

  function rowHeight(rows) {
    return rows > COMPACT_AFTER ? ROW_H_COMPACT : ROW_H;
  }

  /**
   * The block's own geometry: how many rows, how tall each one is, and therefore
   * how tall the block is. `height` is exact, so the engine can stack blocks
   * without measuring a canvas.
   */
  function measure(m) {
    const rows = m && Array.isArray(m.exams) ? m.exams.length : 0;
    const height = rowHeight(rows);
    return {
      rows,
      rowHeight: height,
      compact: rows > COMPACT_AFTER,
      headH: SECTION_HEAD_H,
      height: SECTION_HEAD_H + rows * height
    };
  }

  /** The top edge of one row, inside the block's area. Never overlaps its neighbour. */
  function rowTop(area, index, rows) {
    return area.y + SECTION_HEAD_H + index * rowHeight(rows);
  }

  function draw(ctx, m, area) {
    const rows = m && Array.isArray(m.exams) ? m.exams : [];
    if (!rows.length) return;
    const info = measure(m);
    const plan = {
      left: area.x,
      right: area.x + area.width,
      compact: info.compact,
      cardH: info.rowHeight
    };

    drawSectionHead(ctx, m, area, info);
    drawSpine(ctx, area, info);
    rows.forEach((exam, index) => {
      drawExamRow(ctx, exam, index, plan, rowTop(area, index, info.rows));
    });
  }

  function drawSectionHead(ctx, m, area, info) {
    const K = kit();
    const baseline = area.y + 50;
    const right = area.x + area.width;

    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, 36);
    ctx.fillText('آزمون‌های جاری', right, baseline);

    ctx.fillStyle = K.brandGradient(ctx, right - 90, 0, right, 0);
    K.roundRect(ctx, right - 90, baseline + 16, 90, 6, 3);
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.fillStyle = K.COLORS.muted;
    ctx.font = K.font(600, 24);
    ctx.fillText(K.faNumber(info.rows) + ' آزمون', area.x, baseline);
  }

  /**
   * The spine the exam list hangs from: one gradient line from the first row to
   * the last, so the exams read as one schedule instead of a stack of cards.
   */
  function drawSpine(ctx, area, info) {
    const K = kit();
    const x = area.x + area.width - 3;
    const top = area.y + SECTION_HEAD_H + 18;
    const bottom = area.y + SECTION_HEAD_H + info.rowHeight * info.rows - 18;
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
  function drawExamRow(ctx, exam, index, plan, y) {
    const K = kit();
    const right = plan.right;
    const left = plan.left;
    const height = plan.cardH;
    const midY = y + height / 2;

    ctx.fillStyle = K.COLORS.line;
    ctx.fillRect(left, y + height - 0.75, right - left, 1.5);

    // The exam's own point on the spine.
    ctx.fillStyle = K.COLORS.white;
    ctx.beginPath();
    ctx.arc(right - 3, midY, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = K.brandGradient(ctx, right - 3, midY - 7, right - 3, midY + 7);
    ctx.beginPath();
    ctx.arc(right - 3, midY, 7, 0, Math.PI * 2);
    ctx.fill();

    // The row number, set faint and large in the gutter.
    const numSize = plan.compact ? 46 : 58;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.font = K.font(800, numSize);
    ctx.fillStyle = 'rgba(109,59,245,0.20)';
    ctx.fillText(K.faNumber(index + 1), right - 30, midY + numSize / 3);

    // Start time and duration, the anchor a student scans for first.
    const timeW = plan.compact ? 168 : 196;
    if (exam.start) {
      ctx.textAlign = 'left';
      ctx.font = K.font(800, plan.compact ? 34 : 42);
      ctx.fillStyle = K.brandGradient(ctx, left, midY - 40, left + timeW, midY);
      ctx.fillText(exam.start, left, midY + (plan.compact ? 6 : 10));
      ctx.font = K.font(600, 20);
      ctx.fillStyle = K.COLORS.muted;
      ctx.fillText(exam.duration ? K.faNumber(exam.duration) + ' دقیقه' : 'شروع آزمون', left, midY + (plan.compact ? 34 : 42));
    }

    const textRight = right - 30 - (plan.compact ? 70 : 86);
    const textWidth = Math.max(120, textRight - (left + timeW + 24));
    const titleFit = K.fitTextScaled(ctx, exam.title, textWidth, 700, plan.compact ? 30 : 34, 22);
    ctx.textAlign = 'right';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(700, titleFit.size);
    const titleY = exam.date ? midY - 6 : midY + titleFit.size / 3;
    ctx.fillText(titleFit.text, textRight, titleY);

    if (exam.date) {
      const metaSize = plan.compact ? 21 : 23;
      ctx.font = K.font(500, metaSize);
      ctx.fillStyle = K.COLORS.muted;
      const dateText = K.fitText(ctx, exam.date, textWidth - 30);
      const dateW = ctx.measureText(dateText).width;
      ctx.fillText(dateText, textRight, titleY + (plan.compact ? 30 : 34));
      K.drawIcon(ctx, 'calendar', textRight - dateW - 30, titleY + (plan.compact ? 14 : 18), 20, K.COLORS.brand);
    }
  }

  CM.examPosterExams = {
    SECTION_HEAD_H,
    ROW_H,
    ROW_H_COMPACT,
    COMPACT_AFTER,
    rowHeight,
    measure,
    rowTop,
    draw
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPosterExams;
})(typeof window !== 'undefined' ? window : globalThis);
