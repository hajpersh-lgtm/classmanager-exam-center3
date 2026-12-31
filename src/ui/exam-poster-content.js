/*
 * Exam-schedule poster — layer 2, the variable class facts.
 *
 * Everything on the sheet that changes from one class to the next lives here:
 * the brand line, the headline, the class with its grade pill and subject, the
 * teacher and the school, and the closing brand signature. All of it is drawn
 * as type with the poster's Persian font — nothing is baked into an image, so a
 * name is always rendered by the canvas at the size its column allows.
 *
 * The layer owns its own intrinsic height and nothing else. Where it sits, and
 * how much space separates it from the exam list, is the engine's composition
 * (src/ui/exam-poster.js): the art layer never has to know about it.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function kit() {
    return (CM && CM.examPosterKit) || {};
  }

  const MASTHEAD_H = 92;
  const HERO_H = 372;
  const META_H = 96;
  const FOOTER_H = 148;

  /**
   * The delicate facts under the hero: the teacher and the school. The class,
   * grade and subject are already the hero's own lines, so they are not repeated
   * here. An empty fact is dropped rather than drawn blank.
   */
  function metaOf(m) {
    const list = [];
    if (m && m.teacherName) list.push({ icon: 'teacher', label: 'معلم', value: m.teacherName });
    if (m && m.schoolName) list.push({ icon: 'school', label: 'مدرسه', value: m.schoolName });
    return list;
  }

  function hasMeta(m) {
    return metaOf(m).length > 0;
  }

  /** The variable block: brand line, hero, and the teacher/school row when it exists. */
  function measureHeader(m) {
    return MASTHEAD_H + HERO_H + (hasMeta(m) ? META_H : 0);
  }

  function measureFooter() {
    return FOOTER_H;
  }

  /** Draws the whole variable block inside `area` ({ x, y, width, height }). */
  function drawHeader(ctx, m, area) {
    const K = kit();
    drawMasthead(ctx, area);

    // The hero's closing hairline, drawn by the layer that owns the hero. It is
    // a whisper of ink, not the list's rule: it only suggests the page's grid.
    ctx.fillStyle = K.COLORS.hair;
    ctx.fillRect(area.x, area.y + MASTHEAD_H + HERO_H - 1, area.width, 1.5);

    drawHero(ctx, m, area);
    drawMeta(ctx, m, area);
  }

  function drawMasthead(ctx, area) {
    const K = kit();
    const y = area.y + MASTHEAD_H / 2;
    const right = area.x + area.width;

    // The brand is the line itself: no mark, no badge, nothing beside the type.
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(700, 27);
    ctx.fillText(K.BRAND, right, y + 1);

    // The quiet left end of the line: a gradient rule, no second wordmark.
    ctx.fillStyle = K.brandGradient(ctx, area.x, 0, area.x + 96, 0);
    K.roundRect(ctx, area.x, y - 2.5, 96, 5, 2.5);
    ctx.fill();
  }

  /**
   * The hero: an asymmetric composition — the headline, the class and its grade
   * on the right, one very large Persian exam count on the left.
   */
  function drawHero(ctx, m, area) {
    const K = kit();
    const top = area.y + MASTHEAD_H;
    const right = area.x + area.width;
    const left = area.x;
    const counterW = 190;
    const availW = area.width - counterW - 30;

    // Headline — the loudest line of the sheet.
    const headline = K.fitTextScaled(ctx, 'برنامه آزمون‌های کلاس', availW, 800, 82, 50);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, headline.size);
    ctx.fillText(headline.text, right, top + 104);

    // A gradient rule under it carries the brand colour into the type block.
    ctx.fillStyle = K.brandGradient(ctx, right - 210, 0, right, 0);
    K.roundRect(ctx, right - 210, top + 128, 210, 10, 5);
    ctx.fill();

    // The class, with the grade as a quiet outlined pill beside it.
    const classY = top + 214;
    const gradeText = m.classGrade ? 'پایهٔ ' + m.classGrade : '';
    let pillW = 0;
    if (gradeText) {
      ctx.font = K.font(700, 24);
      pillW = ctx.measureText(gradeText).width + 44;
      const pillX = right - pillW;
      ctx.fillStyle = 'rgba(109,59,245,0.06)';
      K.roundRect(ctx, pillX, classY - 32, pillW, 46, 23);
      ctx.fill();
      ctx.strokeStyle = 'rgba(109,59,245,0.28)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = K.COLORS.brand;
      ctx.textAlign = 'center';
      ctx.fillText(gradeText, pillX + pillW / 2, classY);
    }

    const classFit = K.fitTextScaled(
      ctx,
      m.className || 'کلاس بدون نام',
      availW - (pillW ? pillW + 18 : 0),
      800,
      52,
      30
    );
    ctx.textAlign = 'right';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, classFit.size);
    ctx.fillText(classFit.text, right - (pillW ? pillW + 18 : 0), classY);

    if (m.classSubject) {
      ctx.font = K.font(500, 26);
      ctx.fillStyle = K.COLORS.muted;
      ctx.fillText(K.fitText(ctx, 'درس ' + m.classSubject, availW), right, classY + 46);
    }

    // The counter: one oversized Persian numeral, half-visible behind it a ring.
    const countText = K.faNumber(m.exams.length);
    ctx.textAlign = 'left';
    ctx.font = K.font(800, 150);
    const countW = ctx.measureText(countText).width;

    ctx.save();
    ctx.strokeStyle = 'rgba(109,59,245,0.16)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(left + countW / 2, top + 168, 96, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = K.brandGradient(ctx, left, top + 40, left + countW, top + 200);
    ctx.fillText(countText, left, top + 200);

    ctx.font = K.font(600, 23);
    ctx.fillStyle = K.COLORS.muted;
    ctx.fillText('آزمون جاری', left, top + 240);
  }

  /**
   * Teacher and school, delicate but readable: a hairline, a small label and a
   * value that shrinks to fit its column rather than losing its tail.
   */
  function drawMeta(ctx, m, area) {
    const K = kit();
    const items = metaOf(m);
    if (!items.length) return;
    const top = area.y + MASTHEAD_H + HERO_H;
    const right = area.x + area.width;

    ctx.fillStyle = K.COLORS.line;
    ctx.fillRect(area.x, top, area.width, 1.5);

    const gap = 44;
    const columnW = (area.width - gap * (items.length - 1)) / items.length;
    items.forEach((item, index) => {
      const columnRight = right - index * (columnW + gap);
      K.drawIcon(ctx, item.icon, columnRight - 26, top + 34, 26, K.COLORS.brand);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = K.COLORS.muted;
      ctx.font = K.font(500, 19);
      ctx.fillText(item.label, columnRight - 40, top + 52);
      const fitted = K.fitTextScaled(ctx, item.value, columnW - 40, 700, 28, 18);
      ctx.fillStyle = K.COLORS.ink;
      ctx.font = K.font(700, fitted.size);
      ctx.fillText(fitted.text, columnRight - 40, top + 86);
    });
  }

  /** The closing signature of the sheet, drawn inside its own bottom area. */
  function drawFooter(ctx, m, area) {
    const K = kit();
    const y = area.y;
    const right = area.x + area.width;

    ctx.fillStyle = K.brandGradient(ctx, area.x, 0, right, 0);
    K.roundRect(ctx, area.x, y, area.width, 5, 2.5);
    ctx.fill();

    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, 32);
    ctx.fillText(K.BRAND, right, y + 68);

    ctx.font = K.font(500, 22);
    ctx.fillStyle = K.COLORS.muted;
    const tagline = (CM && CM.brand && CM.brand.tagline) || 'برنامهٔ آزمون‌های کلاس';
    ctx.fillText(tagline, right, y + 106);

    // Three gradient dots close the sheet on the left, quietly.
    const dotY = y + 78;
    [0, 1, 2].forEach((index) => {
      ctx.fillStyle = index === 0 ? K.COLORS.brand : index === 1 ? K.COLORS.brandMid : K.COLORS.pink;
      ctx.beginPath();
      ctx.arc(area.x + 8 + index * 22, dotY, 6, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  CM.examPosterContent = {
    MASTHEAD_H,
    HERO_H,
    META_H,
    FOOTER_H,
    metaOf,
    hasMeta,
    measureHeader,
    measureFooter,
    drawHeader,
    drawFooter
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPosterContent;
})(typeof window !== 'undefined' ? window : globalThis);
