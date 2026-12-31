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
 * its own Persian type and Persian digits. It reads no DOM state and writes no
 * data: generating a poster cannot change an exam.
 *
 * The sheet deliberately carries **no image asset**: the product's logo belongs
 * to the app's screens, not to this sheet. The brand appears only as the
 * typographic line «مرکز آزمون ایکس‌درس», drawn with the poster's own type.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** The poster is one fixed-width sheet; its height follows the content. */
  const WIDTH = 1080;
  const PAD = 64;
  const RULE_H = 12;
  const MASTHEAD_H = 92;
  const HERO_H = 372;
  const META_H = 96;
  const SECTION_HEAD_H = 84;
  const FOOTER_H = 148;
  const RADIUS = 22;
  const FONT = 'Vazirmatn';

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
    white: '#ffffff'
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

  /**
   * The delicate facts under the hero: the teacher and the school. The class,
   * grade and subject are already the hero's own lines, so they are not repeated
   * here. An empty fact is dropped rather than drawn blank.
   */
  function metaOf(m) {
    const list = [];
    if (m.teacherName) list.push({ icon: 'teacher', label: 'معلم', value: m.teacherName });
    if (m.schoolName) list.push({ icon: 'school', label: 'مدرسه', value: m.schoolName });
    return list;
  }

  /**
   * The sheet geometry. The height is a function of the number of exams, so a
   * class with twenty exams gets one taller poster rather than a second image.
   */
  function layout(m) {
    const exams = (m && m.exams) || [];
    const compact = exams.length > 8;
    const cardH = compact ? 112 : 142;
    const gap = 0;
    const metaItems = metaOf(m || {});
    const heroTop = RULE_H + MASTHEAD_H;
    const metaTop = heroTop + HERO_H;
    const metaH = metaItems.length ? META_H : 0;
    const sectionTop = metaTop + metaH + (metaItems.length ? 26 : 10);
    const cardsTop = sectionTop + SECTION_HEAD_H;
    const cardsH = exams.length * cardH;
    const footerTop = cardsTop + cardsH + (cardsH ? 56 : 12);
    return {
      width: WIDTH,
      height: footerTop + FOOTER_H,
      ruleH: RULE_H,
      mastheadH: MASTHEAD_H,
      heroTop,
      heroH: HERO_H,
      compact,
      cardH,
      gap,
      rows: exams.length,
      metaItems,
      metaTop,
      metaH,
      sectionTop,
      cardsTop,
      footerTop,
      footerH: FOOTER_H
    };
  }

  // ------------------------------------------------------------------ drawing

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

  /**
   * The sheet is white, but never flat: two soft gradient washes and a few
   * hairlines give it the printed-page depth an editorial poster needs.
   */
  function drawBackdrop(ctx, plan) {
    ctx.fillStyle = COLORS.white;
    ctx.fillRect(0, 0, plan.width, plan.height);

    const top = ctx.createRadialGradient(plan.width - 40, 20, 10, plan.width - 40, 20, 720);
    top.addColorStop(0, 'rgba(109,59,245,0.15)');
    top.addColorStop(1, 'rgba(109,59,245,0)');
    ctx.fillStyle = top;
    ctx.fillRect(0, 0, plan.width, 820);

    const bottom = ctx.createRadialGradient(30, plan.height - 20, 10, 30, plan.height - 20, 620);
    bottom.addColorStop(0, 'rgba(230,74,141,0.13)');
    bottom.addColorStop(1, 'rgba(230,74,141,0)');
    ctx.fillStyle = bottom;
    ctx.fillRect(0, Math.max(0, plan.height - 820), plan.width, Math.min(820, plan.height));

    // Two hairlines that only suggest the page's grid.
    ctx.fillStyle = 'rgba(29,22,48,0.06)';
    ctx.fillRect(PAD, plan.heroTop + plan.heroH - 1, plan.width - PAD * 2, 1.5);
  }

  function drawMasthead(ctx, plan) {
    ctx.fillStyle = brandGradient(ctx, 0, 0, plan.width, 0);
    ctx.fillRect(0, 0, plan.width, plan.ruleH);

    const y = plan.ruleH + plan.mastheadH / 2;

    // The brand is the line itself: no mark, no badge, nothing beside the type.
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(700, 27);
    ctx.fillText(BRAND, plan.width - PAD, y + 1);

    // The quiet left end of the line: a gradient rule, no second wordmark.
    ctx.fillStyle = brandGradient(ctx, PAD, 0, PAD + 96, 0);
    roundRect(ctx, PAD, y - 2.5, 96, 5, 2.5);
    ctx.fill();
  }

  /**
   * The hero: an asymmetric composition — the headline, the class and its grade
   * on the right, one very large Persian exam count on the left.
   */
  function drawHero(ctx, m, plan) {
    const top = plan.heroTop;
    const right = plan.width - PAD;
    const left = PAD;
    const counterW = 190;
    const availW = plan.width - PAD * 2 - counterW - 30;

    // Headline — the loudest line of the sheet.
    const headline = fitTextScaled(ctx, 'برنامه آزمون‌های کلاس', availW, 800, 82, 50);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(800, headline.size);
    ctx.fillText(headline.text, right, top + 104);

    // A gradient rule under it carries the brand colour into the type block.
    ctx.fillStyle = brandGradient(ctx, right - 210, 0, right, 0);
    roundRect(ctx, right - 210, top + 128, 210, 10, 5);
    ctx.fill();

    // The class, with the grade as a quiet outlined pill beside it.
    const classY = top + 214;
    const gradeText = m.classGrade ? 'پایهٔ ' + m.classGrade : '';
    let pillW = 0;
    if (gradeText) {
      ctx.font = font(700, 24);
      pillW = ctx.measureText(gradeText).width + 44;
      const pillX = right - pillW;
      ctx.fillStyle = 'rgba(109,59,245,0.06)';
      roundRect(ctx, pillX, classY - 32, pillW, 46, 23);
      ctx.fill();
      ctx.strokeStyle = 'rgba(109,59,245,0.28)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = COLORS.brand;
      ctx.textAlign = 'center';
      ctx.fillText(gradeText, pillX + pillW / 2, classY);
    }

    const classFit = fitTextScaled(
      ctx,
      m.className || 'کلاس بدون نام',
      availW - (pillW ? pillW + 18 : 0),
      800,
      52,
      30
    );
    ctx.textAlign = 'right';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(800, classFit.size);
    ctx.fillText(classFit.text, right - (pillW ? pillW + 18 : 0), classY);

    if (m.classSubject) {
      ctx.font = font(500, 26);
      ctx.fillStyle = COLORS.muted;
      ctx.fillText(fitText(ctx, 'درس ' + m.classSubject, availW), right, classY + 46);
    }

    // The counter: one oversized Persian numeral, half-visible behind it a ring.
    const countText = faNumber(m.exams.length);
    ctx.textAlign = 'left';
    ctx.font = font(800, 150);
    const countW = ctx.measureText(countText).width;

    ctx.save();
    ctx.strokeStyle = 'rgba(109,59,245,0.16)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(left + countW / 2, top + 168, 96, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = brandGradient(ctx, left, top + 40, left + countW, top + 200);
    ctx.fillText(countText, left, top + 200);

    ctx.font = font(600, 23);
    ctx.fillStyle = COLORS.muted;
    ctx.fillText('آزمون جاری', left, top + 240);
  }

  /**
   * Teacher and school, delicate but readable: a hairline, a small label and a
   * value that shrinks to fit its column rather than losing its tail.
   */
  function drawMeta(ctx, plan) {
    const items = plan.metaItems;
    if (!items.length) return;
    const top = plan.metaTop;
    const right = plan.width - PAD;

    ctx.fillStyle = COLORS.line;
    ctx.fillRect(PAD, top, plan.width - PAD * 2, 1.5);

    const gap = 44;
    const columnW = (plan.width - PAD * 2 - gap * (items.length - 1)) / items.length;
    items.forEach((item, index) => {
      const columnRight = right - index * (columnW + gap);
      drawIcon(ctx, item.icon, columnRight - 26, top + 34, 26, COLORS.brand);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = COLORS.muted;
      ctx.font = font(500, 19);
      ctx.fillText(item.label, columnRight - 40, top + 52);
      const fitted = fitTextScaled(ctx, item.value, columnW - 40, 700, 28, 18);
      ctx.fillStyle = COLORS.ink;
      ctx.font = font(700, fitted.size);
      ctx.fillText(fitted.text, columnRight - 40, top + 86);
    });
  }

  function drawSectionHead(ctx, m, plan) {
    const baseline = plan.sectionTop + 50;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(800, 36);
    ctx.fillText('آزمون‌های جاری', plan.width - PAD, baseline);

    ctx.fillStyle = brandGradient(ctx, plan.width - PAD - 90, 0, plan.width - PAD, 0);
    roundRect(ctx, plan.width - PAD - 90, baseline + 16, 90, 6, 3);
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.fillStyle = COLORS.muted;
    ctx.font = font(600, 24);
    ctx.fillText(faNumber(m.exams.length) + ' آزمون', PAD, baseline);
  }

  /**
   * The spine the exam list hangs from: one gradient line from the first row to
   * the last, so the exams read as one schedule instead of a stack of cards.
   */
  function drawSpine(ctx, plan) {
    const x = plan.width - PAD - 3;
    const top = plan.cardsTop + 18;
    const bottom = plan.cardsTop + plan.cardH * Math.max(1, plan.rows) - 18;
    const gradient = ctx.createLinearGradient(0, top, 0, Math.max(top + 1, bottom));
    gradient.addColorStop(0, COLORS.brand);
    gradient.addColorStop(1, COLORS.pink);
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
    const right = plan.width - PAD;
    const left = PAD;
    const height = plan.cardH;
    const midY = y + height / 2;

    ctx.fillStyle = COLORS.line;
    ctx.fillRect(left, y + height - 0.75, right - left, 1.5);

    // The exam's own point on the spine.
    ctx.fillStyle = COLORS.white;
    ctx.beginPath();
    ctx.arc(right - 3, midY, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = brandGradient(ctx, right - 3, midY - 7, right - 3, midY + 7);
    ctx.beginPath();
    ctx.arc(right - 3, midY, 7, 0, Math.PI * 2);
    ctx.fill();

    // The row number, set faint and large in the gutter.
    const numSize = plan.compact ? 46 : 58;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.font = font(800, numSize);
    ctx.fillStyle = 'rgba(109,59,245,0.20)';
    ctx.fillText(faNumber(index + 1), right - 30, midY + numSize / 3);

    // Start time and duration, the anchor a student scans for first.
    const timeW = plan.compact ? 168 : 196;
    if (exam.start) {
      ctx.textAlign = 'left';
      ctx.font = font(800, plan.compact ? 34 : 42);
      ctx.fillStyle = brandGradient(ctx, left, midY - 40, left + timeW, midY);
      ctx.fillText(exam.start, left, midY + (plan.compact ? 6 : 10));
      ctx.font = font(600, 20);
      ctx.fillStyle = COLORS.muted;
      ctx.fillText(exam.duration ? faNumber(exam.duration) + ' دقیقه' : 'شروع آزمون', left, midY + (plan.compact ? 34 : 42));
    }

    const textRight = right - 30 - (plan.compact ? 70 : 86);
    const textWidth = Math.max(120, textRight - (left + timeW + 24));
    const titleFit = fitTextScaled(ctx, exam.title, textWidth, 700, plan.compact ? 30 : 34, 22);
    ctx.textAlign = 'right';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(700, titleFit.size);
    const titleY = exam.date ? midY - 6 : midY + titleFit.size / 3;
    ctx.fillText(titleFit.text, textRight, titleY);

    if (exam.date) {
      const metaSize = plan.compact ? 21 : 23;
      ctx.font = font(500, metaSize);
      ctx.fillStyle = COLORS.muted;
      const dateText = fitText(ctx, exam.date, textWidth - 30);
      const dateW = ctx.measureText(dateText).width;
      ctx.fillText(dateText, textRight, titleY + (plan.compact ? 30 : 34));
      drawIcon(ctx, 'calendar', textRight - dateW - 30, titleY + (plan.compact ? 14 : 18), 20, COLORS.brand);
    }
  }

  function drawFooter(ctx, plan) {
    const y = plan.footerTop;
    ctx.fillStyle = brandGradient(ctx, PAD, 0, plan.width - PAD, 0);
    roundRect(ctx, PAD, y, plan.width - PAD * 2, 5, 2.5);
    ctx.fill();

    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    ctx.font = font(800, 32);
    ctx.fillText(BRAND, plan.width - PAD, y + 68);

    ctx.font = font(500, 22);
    ctx.fillStyle = COLORS.muted;
    const tagline = (CM && CM.brand && CM.brand.tagline) || 'برنامهٔ آزمون‌های کلاس';
    ctx.fillText(tagline, plan.width - PAD, y + 106);

    // Three gradient dots close the sheet on the left, quietly.
    const dotY = y + 78;
    [0, 1, 2].forEach((index) => {
      ctx.fillStyle = index === 0 ? COLORS.brand : index === 1 ? COLORS.brandMid : COLORS.pink;
      ctx.beginPath();
      ctx.arc(PAD + 8 + index * 22, dotY, 6, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  /**
   * Draws the whole sheet. There is no image to wait for: every mark on it is
   * type, rule or shape.
   */
  function draw(ctx, m, options) {
    const opts = options || {};
    const plan = opts.plan || layout(m);
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textBaseline = 'alphabetic';
    drawBackdrop(ctx, plan);
    drawMasthead(ctx, plan);
    drawHero(ctx, m, plan);
    drawMeta(ctx, plan);
    if (m.exams.length) {
      drawSectionHead(ctx, m, plan);
      drawSpine(ctx, plan);
      m.exams.forEach((exam, index) => {
        drawExamRow(ctx, exam, index, plan, plan.cardsTop + index * (plan.cardH + plan.gap));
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
      await Promise.all(FONT_WEIGHTS.map((weight) => fonts.load(font(weight, 40), BRAND)));
      if (fonts.ready) await fonts.ready;
    } catch (error) {
      // A font that will not load is not a reason to lose the poster: the sheet
      // is still drawn with the family stack behind Vazirmatn.
    }
  }

  /** Draws the poster for a payload and returns the canvas that holds it. */
  async function render(payload, options) {
    const opts = options || {};
    const m = model(payload);
    if (!m.exams.length) throw new Error('هیچ آزمون معتبری برای این کلاس وجود ندارد.');
    const plan = layout(m);
    await loadFonts();
    const canvas = opts.canvas || root.document.createElement('canvas');
    canvas.width = plan.width;
    canvas.height = plan.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('رسم پوستر در این مرورگر ممکن نیست.');
    draw(ctx, m, { plan });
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
    BRAND,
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
