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
 *
 * Sizes are designed at the kit's reference width and scaled by the content
 * width the art layer allows, so a narrower safe area (an artwork with wide
 * decorative waves) shrinks the whole block instead of pushing it over them.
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

  /** How much this area's width differs from the design width. */
  function scaleOf(area) {
    const K = kit();
    const reference = K.REFERENCE_WIDTH || 952;
    const width = Number(area && area.width) || 0;
    return width > 0 ? width / reference : 1;
  }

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
  function measureHeader(m, options) {
    const k = scaleOf(options);
    return Math.round((MASTHEAD_H + HERO_H + (hasMeta(m) ? META_H : 0)) * k);
  }

  function measureFooter(options) {
    return Math.round(FOOTER_H * scaleOf(options));
  }

  /** Draws the whole variable block inside `area` ({ x, y, width, height }). */
  function drawHeader(ctx, m, area) {
    const K = kit();
    const k = scaleOf(area);
    drawMasthead(ctx, area, k);

    // The hero's closing hairline, drawn by the layer that owns the hero. It is
    // a whisper of ink, not the list's rule: it only suggests the page's grid.
    ctx.fillStyle = K.COLORS.hair;
    ctx.fillRect(area.x, area.y + (MASTHEAD_H + HERO_H) * k - 1, area.width, 1.5);

    drawHero(ctx, m, area, k);
    drawMeta(ctx, m, area, k);
  }

  function drawMasthead(ctx, area, k) {
    const K = kit();
    const y = area.y + (MASTHEAD_H * k) / 2;
    const right = area.x + area.width;

    // The brand is the line itself: no mark, no badge, nothing beside the type.
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(700, Math.round(27 * k));
    ctx.fillText(K.BRAND, right, y + 1);

    // The quiet left end of the line: a gradient rule, no second wordmark.
    const ruleW = 96 * k;
    ctx.fillStyle = K.brandGradient(ctx, area.x, 0, area.x + ruleW, 0);
    K.roundRect(ctx, area.x, y - 2.5 * k, ruleW, 5 * k, 2.5 * k);
    ctx.fill();
  }

  /**
   * The hero: an asymmetric composition — the headline, the class and its grade
   * on the right, one very large Persian exam count on the left.
   */
  function drawHero(ctx, m, area, k) {
    const K = kit();
    const top = area.y + MASTHEAD_H * k;
    const right = area.x + area.width;
    const left = area.x;
    const counterW = 190 * k;
    const availW = area.width - counterW - 30 * k;

    // Headline — the loudest line of the sheet.
    const headline = K.fitTextScaled(
      ctx,
      'برنامه آزمون‌های کلاس',
      availW,
      800,
      Math.round(82 * k),
      Math.round(50 * k)
    );
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, headline.size);
    ctx.fillText(headline.text, right, top + 104 * k);

    // A gradient rule under it carries the brand colour into the type block.
    const underlineW = 210 * k;
    ctx.fillStyle = K.brandGradient(ctx, right - underlineW, 0, right, 0);
    K.roundRect(ctx, right - underlineW, top + 128 * k, underlineW, 10 * k, 5 * k);
    ctx.fill();

    // The class, with the grade as a quiet outlined pill beside it.
    const classY = top + 214 * k;
    const gradeText = m.classGrade ? 'پایهٔ ' + m.classGrade : '';
    let pillW = 0;
    if (gradeText) {
      ctx.font = K.font(700, Math.round(24 * k));
      pillW = ctx.measureText(gradeText).width + 44 * k;
      const pillX = right - pillW;
      ctx.fillStyle = 'rgba(109,59,245,0.06)';
      K.roundRect(ctx, pillX, classY - 32 * k, pillW, 46 * k, 23 * k);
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
      availW - (pillW ? pillW + 18 * k : 0),
      800,
      Math.round(52 * k),
      Math.round(30 * k)
    );
    ctx.textAlign = 'right';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, classFit.size);
    ctx.fillText(classFit.text, right - (pillW ? pillW + 18 * k : 0), classY);

    if (m.classSubject) {
      ctx.font = K.font(500, Math.round(26 * k));
      ctx.fillStyle = K.COLORS.muted;
      ctx.fillText(K.fitText(ctx, 'درس ' + m.classSubject, availW), right, classY + 46 * k);
    }

    // The counter: one oversized Persian numeral, half-visible behind it a ring.
    const countText = K.faNumber(m.exams.length);
    ctx.textAlign = 'left';
    ctx.font = K.font(800, Math.round(150 * k));
    const countW = ctx.measureText(countText).width;

    ctx.save();
    ctx.strokeStyle = 'rgba(109,59,245,0.16)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(left + countW / 2, top + 168 * k, 96 * k, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = K.brandGradient(ctx, left, top + 40 * k, left + countW, top + 200 * k);
    ctx.fillText(countText, left, top + 200 * k);

    ctx.font = K.font(600, Math.round(23 * k));
    ctx.fillStyle = K.COLORS.muted;
    ctx.fillText('آزمون جاری', left, top + 240 * k);
  }

  /**
   * Teacher and school, delicate but readable: a hairline, a small label and a
   * value that shrinks to fit its column rather than losing its tail.
   */
  function drawMeta(ctx, m, area, k) {
    const K = kit();
    const items = metaOf(m);
    if (!items.length) return;
    const top = area.y + (MASTHEAD_H + HERO_H) * k;
    const right = area.x + area.width;

    ctx.fillStyle = K.COLORS.line;
    ctx.fillRect(area.x, top, area.width, 1.5);

    const gap = 44 * k;
    const columnW = (area.width - gap * (items.length - 1)) / items.length;
    items.forEach((item, index) => {
      const columnRight = right - index * (columnW + gap);
      K.drawIcon(ctx, item.icon, columnRight - 26 * k, top + 34 * k, 26 * k, K.COLORS.brand);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = K.COLORS.muted;
      ctx.font = K.font(500, Math.round(19 * k));
      ctx.fillText(item.label, columnRight - 40 * k, top + 52 * k);
      const fitted = K.fitTextScaled(
        ctx,
        item.value,
        columnW - 40 * k,
        700,
        Math.round(28 * k),
        Math.round(18 * k)
      );
      ctx.fillStyle = K.COLORS.ink;
      ctx.font = K.font(700, fitted.size);
      ctx.fillText(fitted.text, columnRight - 40 * k, top + 86 * k);
    });
  }

  /** The closing signature of the sheet, drawn inside its own bottom area. */
  function drawFooter(ctx, m, area) {
    const K = kit();
    const k = scaleOf(area);
    const y = area.y;
    const right = area.x + area.width;

    ctx.fillStyle = K.brandGradient(ctx, area.x, 0, right, 0);
    K.roundRect(ctx, area.x, y, area.width, 5 * k, 2.5 * k);
    ctx.fill();

    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, Math.round(32 * k));
    ctx.fillText(K.BRAND, right, y + 68 * k);

    ctx.font = K.font(500, Math.round(22 * k));
    ctx.fillStyle = K.COLORS.muted;
    const tagline = (CM && CM.brand && CM.brand.tagline) || 'برنامهٔ آزمون‌های کلاس';
    ctx.fillText(tagline, right, y + 106 * k);

    // Three gradient dots close the sheet on the left, quietly.
    const dotY = y + 78 * k;
    [0, 1, 2].forEach((index) => {
      ctx.fillStyle = index === 0 ? K.COLORS.brand : index === 1 ? K.COLORS.brandMid : K.COLORS.pink;
      ctx.beginPath();
      ctx.arc(area.x + (8 + index * 22) * k, dotY, 6 * k, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  CM.examPosterContent = {
    MASTHEAD_H,
    HERO_H,
    META_H,
    FOOTER_H,
    scaleOf,
    metaOf,
    hasMeta,
    measureHeader,
    measureFooter,
    drawHeader,
    drawFooter
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPosterContent;
})(typeof window !== 'undefined' ? window : globalThis);
