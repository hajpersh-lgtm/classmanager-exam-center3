/*
 * Exam-schedule poster — the drawing kit every poster layer shares.
 *
 * The poster is three independent layers (see src/ui/exam-poster.js): the art
 * (src/ui/exam-poster-background.js), the variable class facts
 * (src/ui/exam-poster-content.js) and the exam list
 * (src/ui/exam-poster-exams.js). None of them may duplicate a token, a type
 * size rule or a fitting rule, so the palette, the family and the measuring
 * helpers live here and nowhere else.
 *
 * This module owns no geometry and no content: it knows how to draw a rounded
 * box, a line icon or a fitted string, not where any of them goes.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** The one family the sheet is set in; the stack behind it is the fallback. */
  const FONT = 'Vazirmatn';

  /**
   * The content width every layer's sizes were designed at. A background with a
   * narrower safe area scales the whole sheet by its own width against this, so
   * the type keeps its proportions instead of overflowing the artwork.
   */
  const REFERENCE_WIDTH = 952;

  /** The brand as type only — this string is the whole brand mark of the sheet. */
  const BRAND = 'مرکز آزمون ایکس‌درس';

  const COLORS = {
    brand: '#6d3bf5',
    brandMid: '#a340e0',
    pink: '#e64a8d',
    ink: '#1d1630',
    ink2: '#3d3557',
    muted: '#6f6887',
    line: '#eae4f6',
    /* The faintest rule of the sheet: a whisper of ink, only suggesting the grid. */
    hair: 'rgba(29,22,48,0.06)',
    white: '#ffffff'
  };

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  function util() {
    return (CM && CM.util) || {};
  }

  /** Persian digits for a number or a numeric string, with the app's own helper. */
  function faNumber(value) {
    const raw = String(value);
    const U = util();
    return typeof U.toPersianDigits === 'function' ? U.toPersianDigits(raw) : raw;
  }

  function font(weight, size) {
    return weight + ' ' + size + 'px ' + FONT + ', Tahoma, sans-serif';
  }

  /** The brand's own gradient: one token, so every layer paints the same one. */
  function brandGradient(ctx, x0, y0, x1, y1) {
    const gradient = ctx.createLinearGradient(x0, y0, x1, y1);
    gradient.addColorStop(0, COLORS.brand);
    gradient.addColorStop(0.55, COLORS.brandMid);
    gradient.addColorStop(1, COLORS.pink);
    return gradient;
  }

  function roundRect(ctx, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /** Trims a string to the available width with an ellipsis, never mid-glyph. */
  function fitText(ctx, value, maxWidth) {
    const source = String(value == null ? '' : value);
    if (maxWidth <= 0) return '';
    if (ctx.measureText(source).width <= maxWidth) return source;
    let out = source;
    while (out.length > 1 && ctx.measureText(out + '…').width > maxWidth) out = out.slice(0, -1);
    return out + '…';
  }

  /**
   * A value drawn at the largest size between `maxSize` and `minSize` that fits
   * its box, so a long class or school name shrinks a little instead of losing
   * its tail. Trimming with an ellipsis is the last resort, for a value that does
   * not fit even at the smallest size.
   */
  function fitTextScaled(ctx, value, maxWidth, weight, maxSize, minSize) {
    const source = String(value == null ? '' : value);
    for (let size = maxSize; size >= minSize; size -= 1) {
      ctx.font = font(weight, size);
      if (ctx.measureText(source).width <= maxWidth) return { text: source, size };
    }
    ctx.font = font(weight, minSize);
    return { text: fitText(ctx, value, maxWidth), size: minSize };
  }

  /**
   * A title as one line, or as two balanced lines when it cannot fit even at the
   * smallest size. The row that holds it must allocate the extra line before it
   * is drawn, so a long title is never cut and never spills into the next row.
   */
  function titleLines(ctx, value, maxWidth, weight, maxSize, minSize) {
    const source = String(value == null ? '' : value);
    const single = fitTextScaled(ctx, source, maxWidth, weight, maxSize, minSize);
    if (!single.text.endsWith('…')) return [single.text];
    const words = source.split(/\s+/).filter(Boolean);
    if (words.length < 2) return [single.text];
    let best = null;
    for (let index = 1; index < words.length; index += 1) {
      const first = words.slice(0, index).join(' ');
      const second = words.slice(index).join(' ');
      ctx.font = font(weight, maxSize);
      const balance = Math.max(ctx.measureText(first).width, ctx.measureText(second).width);
      if (!best || balance < best.balance) best = { first, second, balance };
    }
    return [best.first, best.second];
  }

  /**
   * The small line icons of the sheet, drawn as paths so a text-free background
   * image still gets its marks. Every icon is 24×24 and scaled to `size`.
   */
  function drawIcon(ctx, name, x, y, size, color) {
    const scale = size / 24;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (name === 'calendar') {
      ctx.strokeRect(3, 5, 18, 16);
      ctx.beginPath();
      ctx.moveTo(8, 3); ctx.lineTo(8, 7);
      ctx.moveTo(16, 3); ctx.lineTo(16, 7);
      ctx.moveTo(3, 10); ctx.lineTo(21, 10);
      ctx.stroke();
    } else if (name === 'clock') {
      ctx.beginPath();
      ctx.arc(12, 12, 9, 0, Math.PI * 2);
      ctx.moveTo(12, 7); ctx.lineTo(12, 12); ctx.lineTo(15.5, 14);
      ctx.stroke();
    } else if (name === 'timer') {
      ctx.beginPath();
      ctx.arc(12, 13, 8, 0, Math.PI * 2);
      ctx.moveTo(12, 13); ctx.lineTo(12, 9);
      ctx.moveTo(9, 2); ctx.lineTo(15, 2);
      ctx.moveTo(12, 2); ctx.lineTo(12, 5);
      ctx.stroke();
    } else if (name === 'school') {
      ctx.beginPath();
      ctx.moveTo(3, 9); ctx.lineTo(12, 4); ctx.lineTo(21, 9);
      ctx.moveTo(7, 12); ctx.lineTo(7, 17);
      ctx.moveTo(17, 12); ctx.lineTo(17, 17);
      ctx.moveTo(7, 17); ctx.quadraticCurveTo(12, 21, 17, 17);
      ctx.stroke();
    } else if (name === 'teacher') {
      ctx.beginPath();
      ctx.arc(12, 8, 4, 0, Math.PI * 2);
      ctx.moveTo(4, 21);
      ctx.quadraticCurveTo(4, 14, 12, 14);
      ctx.quadraticCurveTo(20, 14, 20, 21);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(12, 12, 8, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  CM.examPosterKit = {
    FONT,
    BRAND,
    COLORS,
    REFERENCE_WIDTH,
    text,
    faNumber,
    font,
    brandGradient,
    roundRect,
    fitText,
    fitTextScaled,
    titleLines,
    drawIcon
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPosterKit;
})(typeof window !== 'undefined' ? window : globalThis);
