/*
 * Exam-schedule poster — one PNG of every current exam of one class.
 *
 * The API supplies the facts (`GET /workspaces/:id/exam-poster?classId=…`): the
 * teacher and school names, the class, and only that class's current published
 * exams. Nothing about a student is in that payload, so nothing about a student
 * can appear here.
 *
 * This module owns the picture and nothing else: it normalises the payload,
 * computes the geometry from the number of exams (one poster, taller when there
 * are more exams — never split, never truncated), and draws it on a canvas with
 * the app's own brand asset, its own Persian font and Persian digits. It reads
 * no DOM state and writes no data: generating a poster cannot change an exam.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** The poster is one fixed-width sheet; its height follows the content. */
  const WIDTH = 1080;
  const PAD = 60;
  const HEADER_H = 336;
  const INFO_CHIP_H = 92;
  const INFO_GAP = 16;
  const SECTION_HEAD_H = 72;
  const FOOTER_H = 128;
  const RADIUS = 24;
  const FONT = 'Vazirmatn';

  const COLORS = {
    brand: '#6d3bf5',
    brandMid: '#a340e0',
    pink: '#e64a8d',
    ink: '#211a35',
    ink2: '#3d3557',
    muted: '#6f6887',
    line: '#ece7f6',
    surface: '#ffffff',
    soft: '#f6f1ff'
  };

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  function util() {
    return (CM && CM.util) || {};
  }

  function jalali() {
    return (CM && CM.jalali) || {};
  }

  /** A Jalali date for the poster, or '' when the value is not a real instant. */
  function posterDate(value) {
    if (!value) return '';
    const J = jalali();
    const U = util();
    if (typeof U.formatDate === 'function') {
      const formatted = U.formatDate(value);
      if (formatted && formatted !== '—') return formatted;
    }
    return '';
  }

  /** An hour:minute in Persian digits, or '' when the value is not an instant. */
  function posterTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const J = jalali();
    if (typeof J.formatTime === 'function') return J.formatTime(date);
    const pad = (n) => String(n).padStart(2, '0');
    const raw = pad(date.getHours()) + ':' + pad(date.getMinutes());
    const U = util();
    return typeof U.toPersianDigits === 'function' ? U.toPersianDigits(raw) : raw;
  }

  function faNumber(value) {
    const U = util();
    const raw = String(value);
    return typeof U.toPersianDigits === 'function' ? U.toPersianDigits(raw) : raw;
  }

  /**
   * The poster model. Missing parts stay missing — nothing is guessed, and an
   * exam without a title is not drawn as an unnamed row.
   */
  function model(payload) {
    const source = payload || {};
    const exams = (Array.isArray(source.exams) ? source.exams : [])
      .map((row) => {
        const startsAt = row && row.startsAt ? String(row.startsAt) : '';
        const endsAt = row && row.endsAt ? String(row.endsAt) : '';
        const durationMinutes = Number(row && row.durationMinutes);
        return {
          title: text(row && row.title),
          date: posterDate(startsAt),
          start: posterTime(startsAt),
          end: posterTime(endsAt),
          duration: Number.isFinite(durationMinutes) && durationMinutes > 0 ? Math.round(durationMinutes) : 0
        };
      })
      .filter((row) => row.title);
    return {
      teacherName: text(source.teacherName),
      schoolName: text(source.schoolName),
      className: text(source.className),
      classGrade: text(source.classGrade),
      classSubject: text(source.classSubject),
      exams
    };
  }

  /** The facts drawn as chips above the exam list; an empty fact is dropped. */
  function chipsOf(m) {
    const list = [];
    if (m.teacherName) list.push({ icon: 'teacher', label: 'معلم', value: m.teacherName });
    if (m.schoolName) list.push({ icon: 'school', label: 'مدرسه', value: m.schoolName });
    if (m.className) list.push({ icon: 'users', label: 'کلاس', value: m.className });
    if (m.classGrade) list.push({ icon: 'book', label: 'پایه', value: m.classGrade });
    if (m.classSubject) list.push({ icon: 'book', label: 'درس', value: m.classSubject });
    return list;
  }

  /**
   * The sheet geometry. The height is a function of the number of exams, so a
   * class with twenty exams gets one taller poster rather than a second image.
   */
  function layout(m) {
    const exams = (m && m.exams) || [];
    const compact = exams.length > 8;
    const cardH = compact ? 108 : 134;
    const gap = compact ? 16 : 20;
    const chips = chipsOf(m || {});
    const chipColumns = 3;
    const chipWidth = Math.floor((WIDTH - PAD * 2 - INFO_GAP * (chipColumns - 1)) / chipColumns);
    const chipRows = chips.length ? Math.ceil(chips.length / chipColumns) : 0;
    const infoTop = HEADER_H + 34;
    const infoH = chipRows ? chipRows * INFO_CHIP_H + (chipRows - 1) * INFO_GAP : 0;
    const sectionTop = infoTop + infoH + (infoH ? 34 : 0);
    const cardsTop = sectionTop + SECTION_HEAD_H;
    const cardsH = exams.length ? exams.length * cardH + (exams.length - 1) * gap : 0;
    const footerTop = cardsTop + cardsH + (cardsH ? 42 : 12);
    return {
      width: WIDTH,
      height: footerTop + FOOTER_H,
      headerH: HEADER_H,
      compact,
      cardH,
      gap,
      chips,
      chipWidth,
      chipColumns,
      infoTop,
      infoH,
      sectionTop,
      cardsTop,
      footerTop,
      footerH: FOOTER_H
    };
  }

  // ------------------------------------------------------------------ drawing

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

  /**
   * A value drawn at the largest size between `maxSize` and `minSize` that fits
   * its box, so a long school name shrinks a little instead of losing its tail.
   * Trimming with an ellipsis is the last resort, for a value that does not fit
   * even at the smallest size.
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
   * The small line icons of the poster, drawn as paths so the sheet needs no
   * extra asset. Every icon is 24×24 and scaled to `size`.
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
    } else if (name === 'users') {
      ctx.beginPath();
      ctx.arc(9, 8, 3, 0, Math.PI * 2);
      ctx.moveTo(3, 20);
      ctx.quadraticCurveTo(3, 14, 9, 14);
      ctx.quadraticCurveTo(15, 14, 15, 20);
      ctx.moveTo(17, 6.5);
      ctx.arc(17, 9, 2.5, 0, Math.PI * 2);
      ctx.stroke();
    } else if (name === 'book') {
      ctx.beginPath();
      ctx.moveTo(4, 5); ctx.lineTo(11, 5); ctx.lineTo(11, 20); ctx.lineTo(4, 20); ctx.closePath();
      ctx.moveTo(13, 5); ctx.lineTo(20, 5); ctx.lineTo(20, 20); ctx.lineTo(13, 20); ctx.closePath();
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

  function font(weight, size) {
    return weight + ' ' + size + 'px ' + FONT + ', Tahoma, sans-serif';
  }

  function drawHeader(ctx, m, plan, logo) {
    const gradient = ctx.createLinearGradient(0, 0, plan.width, plan.headerH);
    gradient.addColorStop(0, COLORS.brand);
    gradient.addColorStop(0.55, COLORS.brandMid);
    gradient.addColorStop(1, COLORS.pink);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, plan.width, plan.headerH);

    // Two soft circles keep the band from reading as a flat colour block.
    ctx.save();
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(plan.width - 90, 40, 150, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(140, plan.headerH - 10, 110, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const logoW = 300;
    const logoH = Math.round((logoW * 390) / 1050);
    const logoX = plan.width - PAD - logoW;
    const logoY = 46;
    if (logo) {
      ctx.save();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      roundRect(ctx, logoX - 16, logoY - 12, logoW + 32, logoH + 24, 20);
      ctx.fill();
      ctx.drawImage(logo, logoX, logoY, logoW, logoH);
      ctx.restore();
    }

    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#ffffff';
    ctx.font = font(800, 58);
    ctx.fillText(fitText(ctx, 'مرکز آزمون ایکس‌درس', plan.width - PAD * 2), plan.width - PAD, logo ? 200 : 150);
    ctx.font = font(500, 32);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    const subtitle = m.className ? 'برنامهٔ آزمون‌های کلاس «' + m.className + '»' : 'برنامهٔ آزمون‌ها';
    ctx.fillText(fitText(ctx, subtitle, plan.width - PAD * 2), plan.width - PAD, logo ? 258 : 208);
    ctx.font = font(500, 26);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
    ctx.fillText(fitText(ctx, faNumber(m.exams.length) + ' آزمون جاری', plan.width - PAD * 2), plan.width - PAD, logo ? 306 : 256);
  }

  function drawChips(ctx, m, plan) {
    plan.chips.forEach((chip, index) => {
      const row = Math.floor(index / plan.chipColumns);
      const column = index % plan.chipColumns;
      const x = plan.width - PAD - plan.chipWidth - column * (plan.chipWidth + INFO_GAP);
      const y = plan.infoTop + row * (INFO_CHIP_H + INFO_GAP);
      ctx.save();
      ctx.fillStyle = COLORS.surface;
      roundRect(ctx, x, y, plan.chipWidth, INFO_CHIP_H, 20);
      ctx.fill();
      ctx.strokeStyle = COLORS.line;
      ctx.lineWidth = 2;
      ctx.stroke();
      drawIcon(ctx, chip.icon, x + plan.chipWidth - 40, y + INFO_CHIP_H / 2 - 13, 26, COLORS.brand);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = COLORS.muted;
      ctx.font = font(500, 20);
      ctx.fillText(chip.label, x + plan.chipWidth - 56, y + 36);
      const fitted = fitTextScaled(ctx, chip.value, plan.chipWidth - 84, 700, 27, 17);
      ctx.fillStyle = COLORS.ink;
      ctx.font = font(700, fitted.size);
      ctx.fillText(fitted.text, x + plan.chipWidth - 56, y + 70);
      ctx.restore();
    });
  }

  function drawSectionHead(ctx, m, plan) {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(800, 36);
    ctx.fillText('آزمون‌های جاری کلاس', plan.width - PAD, plan.sectionTop + 44);
    ctx.textAlign = 'left';
    ctx.font = font(600, 24);
    ctx.fillStyle = COLORS.muted;
    ctx.fillText(faNumber(m.exams.length) + ' آزمون', PAD, plan.sectionTop + 44);
  }

  /** One right-to-left meta line: icon and text pairs laid out from the right. */
  function drawMetaLine(ctx, items, rightX, y, size) {
    let cursor = rightX;
    items.forEach((item) => {
      ctx.font = font(500, size);
      const width = ctx.measureText(item.text).width;
      ctx.textAlign = 'right';
      ctx.fillStyle = COLORS.muted;
      ctx.fillText(item.text, cursor, y);
      cursor -= width + 10;
      drawIcon(ctx, item.icon, cursor - 22, y - size + 2, 22, COLORS.brand);
      cursor -= 22 + 26;
    });
    return cursor;
  }

  function drawExamCard(ctx, exam, index, plan, y) {
    const x = PAD;
    const width = plan.width - PAD * 2;
    const height = plan.cardH;
    ctx.save();
    ctx.fillStyle = COLORS.surface;
    roundRect(ctx, x, y, width, height, RADIUS);
    ctx.fill();
    ctx.strokeStyle = COLORS.line;
    ctx.lineWidth = 2;
    ctx.stroke();

    // The accent edge and the number badge carry the brand gradient.
    const accent = ctx.createLinearGradient(x + width - 10, y, x + width - 10, y + height);
    accent.addColorStop(0, COLORS.brand);
    accent.addColorStop(1, COLORS.pink);
    ctx.fillStyle = accent;
    roundRect(ctx, x + width - 12, y + 14, 8, height - 28, 4);
    ctx.fill();

    const badgeSize = plan.compact ? 46 : 54;
    const badgeX = x + width - 30 - badgeSize;
    const badgeY = y + (height - badgeSize) / 2;
    ctx.fillStyle = COLORS.soft;
    ctx.beginPath();
    ctx.arc(badgeX + badgeSize / 2, badgeY + badgeSize / 2, badgeSize / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = COLORS.brand;
    ctx.font = font(800, plan.compact ? 24 : 28);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(faNumber(index + 1), badgeX + badgeSize / 2, badgeY + badgeSize / 2 + 1);

    const textRight = badgeX - 24;
    const textWidth = textRight - (x + 30);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(700, plan.compact ? 29 : 33);
    const titleY = plan.compact ? y + height / 2 + 4 : y + 54;
    ctx.fillText(fitText(ctx, exam.title, textWidth), textRight, titleY);

    const meta = [];
    if (exam.date) meta.push({ icon: 'calendar', text: exam.date });
    if (exam.start) meta.push({ icon: 'clock', text: 'شروع ' + exam.start });
    if (exam.duration) meta.push({ icon: 'timer', text: faNumber(exam.duration) + ' دقیقه' });
    if (exam.end) meta.push({ icon: 'clock', text: 'پایان ' + exam.end });
    if (meta.length) {
      const metaY = plan.compact ? y + height / 2 + 34 : y + height - 34;
      drawMetaLine(ctx, meta, textRight, metaY, plan.compact ? 22 : 24);
    }
    ctx.restore();
  }

  function drawFooter(ctx, plan) {
    const y = plan.footerTop;
    ctx.save();
    const line = ctx.createLinearGradient(PAD, 0, plan.width - PAD, 0);
    line.addColorStop(0, COLORS.brand);
    line.addColorStop(1, COLORS.pink);
    ctx.fillStyle = line;
    roundRect(ctx, PAD, y, plan.width - PAD * 2, 4, 2);
    ctx.fill();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(800, 30);
    ctx.fillText('مرکز آزمون ایکس‌درس', plan.width - PAD, y + 62);
    ctx.textAlign = 'left';
    ctx.fillStyle = COLORS.muted;
    ctx.font = font(500, 24);
    const tagline = (CM && CM.brand && CM.brand.tagline) || 'سامانه آزمون هوشمند';
    ctx.fillText(tagline, PAD, y + 62);
    ctx.restore();
  }

  /**
   * Draws the whole sheet. `options.logo` is the already-decoded brand image; the
   * caller waits for it so the mark is never drawn half-loaded.
   */
  function draw(ctx, m, options) {
    const opts = options || {};
    const plan = opts.plan || layout(m);
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, plan.width, plan.height);
    drawHeader(ctx, m, plan, opts.logo || null);
    if (plan.chips.length) drawChips(ctx, m, plan);
    if (m.exams.length) {
      drawSectionHead(ctx, m, plan);
      m.exams.forEach((exam, index) => {
        drawExamCard(ctx, exam, index, plan, plan.cardsTop + index * (plan.cardH + plan.gap));
      });
    }
    drawFooter(ctx, plan);
    ctx.restore();
    return plan;
  }

  // ------------------------------------------------------------------ runtime

  /** Every weight the sheet uses, so no text is drawn in a fallback font. */
  const FONT_WEIGHTS = [500, 600, 700, 800];

  async function loadFonts() {
    const fonts = root.document && root.document.fonts;
    if (!fonts) return;
    try {
      await Promise.all(FONT_WEIGHTS.map((weight) => fonts.load(font(weight, 40), 'مرکز آزمون ایکس‌درس')));
      if (fonts.ready) await fonts.ready;
    } catch (error) {
      // A font that will not load is not a reason to lose the poster: the sheet
      // is still drawn with the family stack behind Vazirmatn.
    }
  }

  function loadLogo() {
    return new Promise((resolve) => {
      const source = CM && CM.brand && CM.brand.logo;
      const ImageCtor = root.Image;
      if (!source || typeof ImageCtor !== 'function') {
        resolve(null);
        return;
      }
      const image = new ImageCtor();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = source;
    });
  }

  /** Draws the poster for a payload and returns the canvas that holds it. */
  async function render(payload, options) {
    const opts = options || {};
    const m = model(payload);
    if (!m.exams.length) throw new Error('هیچ آزمون معتبری برای این کلاس وجود ندارد.');
    const plan = layout(m);
    await loadFonts();
    const logo = opts.logo === undefined ? await loadLogo() : opts.logo;
    const canvas = opts.canvas || root.document.createElement('canvas');
    canvas.width = plan.width;
    canvas.height = plan.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('رسم پوستر در این مرورگر ممکن نیست.');
    draw(ctx, m, { logo, plan });
    return canvas;
  }

  function toBlob(canvas) {
    return new Promise((resolve, reject) => {
      if (!canvas || typeof canvas.toBlob !== 'function') {
        reject(new Error('ساخت تصویر پوستر در این مرورگر ممکن نیست.'));
        return;
      }
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('ساخت تصویر پوستر ممکن نشد.'));
      }, 'image/png');
    });
  }

  /**
   * `xdars-exam-poster-<jalali date>.png` — Latin letters and digits only, so
   * every system saves it, and a Jalali stamp like the rest of the app's files.
   */
  function fileName(m) {
    const U = util();
    const stamp = typeof U.jalaliFileStamp === 'function' ? U.jalaliFileStamp(new Date()) : '';
    return stamp ? 'xdars-exam-poster-' + stamp + '.png' : 'xdars-exam-poster.png';
  }

  function download(blob, name) {
    const url = root.URL.createObjectURL(blob);
    const link = root.document.createElement('a');
    link.href = url;
    link.download = name || 'xdars-exam-poster.png';
    link.style.display = 'none';
    root.document.body.appendChild(link);
    link.click();
    root.document.body.removeChild(link);
    setTimeout(() => root.URL.revokeObjectURL(url), 1500);
  }

  /** Whether this browser can hand a real file to another app. */
  function canShare(blob) {
    const nav = root.navigator;
    if (!nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return false;
    const FileCtor = root.File;
    if (typeof FileCtor !== 'function') return false;
    try {
      return nav.canShare({ files: [new FileCtor([blob], 'xdars-exam-poster.png', { type: 'image/png' })] }) === true;
    } catch (error) {
      return false;
    }
  }

  async function share(blob, name) {
    const FileCtor = root.File;
    await root.navigator.share({
      files: [new FileCtor([blob], name || 'xdars-exam-poster.png', { type: 'image/png' })],
      title: 'برنامهٔ آزمون‌ها'
    });
  }

  CM.examPoster = {
    WIDTH,
    model,
    layout,
    draw,
    render,
    toBlob,
    fileName,
    download,
    canShare,
    share,
    fitText,
    fitTextScaled
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPoster;
})(typeof window !== 'undefined' ? window : globalThis);
