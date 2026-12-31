/*
 * Exam-schedule poster — one PNG of every current exam of one class.
 *
 * The API supplies the facts (`GET /workspaces/:id/exam-poster?classId=…`): the
 * teacher and school names, the class, and only that class's current published
 * exams. Nothing about a student is in that payload, so nothing about a student
 * can appear here. This module never changes that payload, and generating a
 * poster writes no data.
 *
 * The picture is three independent layers, composed here and nowhere else:
 *
 *   1. art       CM.examPosterBackground (src/ui/exam-poster-background.js)
 *                The page and every decorative mark: the approved Xdars artwork
 *                (src/assets/exam-poster-background.png), or the plain branded
 *                page when that file cannot load. It carries no text at all.
 *   2. content   CM.examPosterContent (src/ui/exam-poster-content.js)
 *                The variable facts: brand line, class, grade, subject, teacher,
 *                school, closing signature.
 *   3. exams     CM.examPosterExams (src/ui/exam-poster-exams.js)
 *                The class's current exams as one row each — title, Jalali date,
 *                start time, duration — with the block growing for a longer list.
 *
 * Every word, number and date is drawn by the canvas with the poster's Persian
 * font, so a name is never a picture of a name. This module owns the model, the
 * composition (block order and the gaps between them) and the file; the layers
 * own their own drawing and their own intrinsic height.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** The poster is one fixed-width sheet; its height follows the content. */
  const WIDTH = 1080;

  /** Spacing between the blocks is composition, so it lives in the engine. */
  const HEADER_GAP_WITH_META = 24;
  const HEADER_GAP = 22;
  const FOOTER_GAP = 40;
  const FOOTER_GAP_TIGHT = 12;

  function kit() {
    return (CM && CM.examPosterKit) || {};
  }

  function artLayer() {
    return (CM && CM.examPosterBackground) || {};
  }

  function contentLayer() {
    return (CM && CM.examPosterContent) || {};
  }

  function examsLayer() {
    return (CM && CM.examPosterExams) || {};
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

  /**
   * The poster model. Missing parts stay missing — nothing is guessed, and an
   * exam without a title is not drawn as an unnamed row.
   */
  function model(payload) {
    const K = kit();
    const source = payload || {};
    const exams = (Array.isArray(source.exams) ? source.exams : [])
      .map((row) => {
        const startsAt = row && row.startsAt ? String(row.startsAt) : '';
        const endsAt = row && row.endsAt ? String(row.endsAt) : '';
        const durationMinutes = Number(row && row.durationMinutes);
        return {
          title: K.text ? K.text(row && row.title) : String((row && row.title) || '').trim(),
          date: posterDate(startsAt),
          start: posterTime(startsAt),
          end: posterTime(endsAt),
          duration: Number.isFinite(durationMinutes) && durationMinutes > 0 ? Math.round(durationMinutes) : 0
        };
      })
      .filter((row) => row.title);
    const text = K.text || ((value) => String(value == null ? '' : value).trim());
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
   * The sheet geometry. The height is a function of the number of exams, so a
   * class with twenty exams gets one taller poster rather than a second image.
   * The art theme decides where the typed content may live and the shortest
   * sheet it accepts (its own artwork's height, once one exists).
   */
  function layout(m, options) {
    const opts = options || {};
    const art = artLayer();
    const content = contentLayer();
    const exams = examsLayer();
    const theme = art.resolve ? art.resolve(opts.theme) : null;
    const box = art.safeBox ? art.safeBox(theme, WIDTH) : { x: 0, y: 0, top: 0, bottom: 0, width: WIDTH };
    // The layers size themselves from the width the art allows, so a narrower
    // safe area shrinks the whole block instead of pushing it over the artwork.
    const headerH = content.measureHeader(m, { width: box.width });
    const footerH = content.measureFooter({ width: box.width });
    const headerTop = box.y;
    const examsTop = headerTop + headerH + (content.hasMeta(m) ? HEADER_GAP_WITH_META : HEADER_GAP);

    // The list gets every pixel the artwork leaves between the header and the
    // signature, so seven exams fill the panel evenly instead of leaving a hole.
    const floor = art.minHeight ? art.minHeight(theme, WIDTH) : 0;
    const listRoom = floor ? floor - box.bottom - footerH - FOOTER_GAP - examsTop : 0;
    const examBlock = exams.measure(m, { width: box.width, measure: opts.measure, available: listRoom });

    const footerTopIdeal = examsTop + examBlock.height + (examBlock.height ? FOOTER_GAP : FOOTER_GAP_TIGHT);
    const needed = footerTopIdeal + footerH + box.bottom;
    const height = Math.max(needed, floor);
    // A taller artwork pushes the signature down to its own bottom edge instead
    // of leaving a gap in the middle of the sheet.
    const footerTop = Math.max(footerTopIdeal, height - box.bottom - footerH);

    return {
      width: WIDTH,
      height,
      theme,
      box,
      headerTop,
      headerH,
      examsTop,
      examsH: examBlock.height,
      footerTop,
      footerH,
      rows: examBlock.rows,
      rowHeights: examBlock.heights,
      extraLine: examBlock.extraLine,
      compact: examBlock.compact,
      cardH: examBlock.rowHeight,
      gap: 0,
      cardsTop: examsTop + examBlock.headH,
      sectionHeadH: examBlock.headH,
      metaItems: content.metaOf(m)
    };
  }

  /** Draws the whole sheet, layer by layer, from the art up to the signature. */
  function draw(ctx, m, options) {
    const opts = options || {};
    const plan = opts.plan || layout(m, Object.assign({}, opts, { measure: opts.measure || ctx }));
    const theme = plan.theme || (artLayer().resolve ? artLayer().resolve(opts.theme) : null);
    const box = plan.box || { x: 0, y: 0, width: plan.width, bottom: 0 };
    const area = (top, height) => ({ x: box.x, y: top, width: box.width, height });

    ctx.save();
    ctx.direction = 'rtl';
    ctx.textBaseline = 'alphabetic';
    artLayer().paint(ctx, { width: plan.width, height: plan.height, box, theme });
    contentLayer().drawHeader(ctx, m, area(plan.headerTop, plan.headerH));
    examsLayer().draw(ctx, m, area(plan.examsTop, plan.examsH));
    contentLayer().drawFooter(ctx, m, area(plan.footerTop, plan.footerH));
    ctx.restore();
    return plan;
  }

  // ------------------------------------------------------------------ runtime

  /** Every weight the sheet uses, so no text is drawn in a fallback font. */
  const FONT_WEIGHTS = [500, 600, 700, 800];

  async function loadFonts() {
    const fonts = root.document && root.document.fonts;
    const K = kit();
    if (!fonts || !K.font) return;
    try {
      await Promise.all(FONT_WEIGHTS.map((weight) => fonts.load(K.font(weight, 40), K.BRAND)));
      if (fonts.ready) await fonts.ready;
    } catch (error) {
      // A font that will not load is not a reason to lose the poster: the sheet
      // is still drawn with the family stack behind Vazirmatn.
    }
  }

  /**
   * A context to measure text with before the sheet's size is known. The real
   * canvas cannot be sized before its layout, so a scratch one does the
   * measuring: a long exam title takes its second line here, in the layout,
   * rather than at drawing time.
   */
  function measuringContext(canvas) {
    if (canvas && typeof canvas.getContext === 'function') return canvas.getContext('2d');
    if (root.document && typeof root.document.createElement === 'function') {
      const scratch = root.document.createElement('canvas');
      return scratch.getContext('2d');
    }
    return null;
  }

  /** Draws the poster for a payload and returns the canvas that holds it. */
  async function render(payload, options) {
    const opts = options || {};
    const m = model(payload);
    if (!m.exams.length) throw new Error('هیچ آزمون معتبری برای این کلاس وجود ندارد.');
    const theme = artLayer().resolve(opts.theme);
    // The artwork file, when a theme has one, is loaded before the sheet is
    // measured and drawn; a theme without art skips this entirely.
    await artLayer().prepare(theme);
    const plan = layout(m, { theme, measure: measuringContext(opts.canvas) });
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

  const K = kit();

  CM.examPoster = {
    WIDTH,
    BRAND: K.BRAND,
    model,
    layout,
    draw,
    render,
    toBlob,
    fileName,
    download,
    canShare,
    share,
    fitText: K.fitText,
    fitTextScaled: K.fitTextScaled,
    // The three layers, exposed so a caller or a test can address one alone.
    kit: K,
    background: CM.examPosterBackground,
    content: CM.examPosterContent,
    exams: CM.examPosterExams
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPoster;
})(typeof window !== 'undefined' ? window : globalThis);
