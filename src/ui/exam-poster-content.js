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

  const MASTHEAD_H = 54;
  const HERO_H = 196;
  const META_H = 88;
  const FOOTER_H = 124;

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
    ctx.font = K.font(700, Math.round(25 * k));
    ctx.fillText(K.BRAND, right, y + 1);

    // The quiet left end of the line: a gradient rule, no second wordmark.
    const ruleW = 92 * k;
    ctx.fillStyle = K.brandGradient(ctx, area.x, 0, area.x + ruleW, 0);
    K.roundRect(ctx, area.x, y - 2.5 * k, ruleW, 5 * k, 2.5 * k);
    ctx.fill();
  }

  /**
   * The hero: the headline and the class across the whole panel, so both can be
   * set as large as the artwork's width allows. The exam count is the list's own
   * badge (src/ui/exam-poster-exams.js), not a rival to the headline here.
   */
  function drawHero(ctx, m, area, k) {
    const K = kit();
    const top = area.y + MASTHEAD_H * k;
    const right = area.x + area.width;

    // Headline — the loudest line of the sheet.
    const headline = K.fitTextScaled(
      ctx,
      'برنامه آزمون‌های کلاس',
      area.width,
      800,
      Math.round(66 * k),
      Math.round(40 * k)
    );
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, headline.size);
    ctx.fillText(headline.text, right, top + 68 * k);

    // A gradient rule under it carries the brand colour into the type block.
    const underlineW = 236 * k;
    ctx.fillStyle = K.brandGradient(ctx, right - underlineW, 0, right, 0);
    K.roundRect(ctx, right - underlineW, top + 86 * k, underlineW, 10 * k, 5 * k);
    ctx.fill();

    // The class, with the grade as a quiet outlined pill beside it.
    const classY = top + 148 * k;
    const gradeText = m.classGrade ? 'پایهٔ ' + m.classGrade : '';
    let pillW = 0;
    if (gradeText) {
      ctx.font = K.font(700, Math.round(23 * k));
      pillW = ctx.measureText(gradeText).width + 40 * k;
      const pillX = right - pillW;
      ctx.fillStyle = 'rgba(109,59,245,0.06)';
      K.roundRect(ctx, pillX, classY - 30 * k, pillW, 42 * k, 21 * k);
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
      area.width - (pillW ? pillW + 18 * k : 0),
      800,
      Math.round(52 * k),
      Math.round(28 * k)
    );
    ctx.textAlign = 'right';
    ctx.fillStyle = K.COLORS.ink;
    ctx.font = K.font(800, classFit.size);
    ctx.fillText(classFit.text, right - (pillW ? pillW + 18 * k : 0), classY);

    if (m.classSubject) {
      ctx.font = K.font(500, Math.round(24 * k));
      ctx.fillStyle = K.COLORS.muted;
      ctx.fillText(K.fitText(ctx, 'درس ' + m.classSubject, area.width), right, classY + 40 * k);
    }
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

    const gap = 40 * k;
    const columnW = (area.width - gap * (items.length - 1)) / items.length;
    items.forEach((item, index) => {
      const columnRight = right - index * (columnW + gap);
      K.drawIcon(ctx, item.icon, columnRight - 24 * k, top + 22 * k, 24 * k, K.COLORS.brand);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = K.COLORS.muted;
      ctx.font = K.font(500, Math.round(18 * k));
      ctx.fillText(item.label, columnRight - 34 * k, top + 40 * k);
      const fitted = K.fitTextScaled(
        ctx,
        item.value,
        columnW - 34 * k,
        700,
        Math.round(30 * k),
        Math.round(17 * k)
      );
      ctx.fillStyle = K.COLORS.ink;
      ctx.font = K.font(700, fitted.size);
      ctx.fillText(fitted.text, columnRight - 34 * k, top + 78 * k);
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
    ctx.font = K.font(800, Math.round(30 * k));
    ctx.fillText(K.BRAND, right, y + 62 * k);

    ctx.font = K.font(500, Math.round(21 * k));
    ctx.fillStyle = K.COLORS.muted;
    const tagline = (CM && CM.brand && CM.brand.tagline) || 'برنامهٔ آزمون‌های کلاس';
    ctx.fillText(tagline, right, y + 100 * k);

    // Three gradient dots close the sheet on the left, quietly.
    const dotY = y + 74 * k;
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
