/*
 * Exam-schedule poster — layer 1, the art.
 *
 * This layer owns the page and every decorative mark on it, and it owns no
 * words. A background may carry washes, rules, illustration, texture or the
 * product's dedicated artwork, but it must never contain a name, a date, a
 * number or a sample exam: all of those belong to the content and exam layers,
 * which draw them on top with the poster's Persian type. `paint()` is therefore
 * text-free by contract, and the tests hold it to that.
 *
 * A theme is the whole art direction of one poster:
 *
 *   {
 *     id: 'editorial',
 *     art: null | { src, width, height },   // the dedicated image file, once it exists
 *     safeArea: { top, right, bottom, left }, // where the typed content may live
 *     ruleH: 12,                              // the decorative band at the very top
 *     fill: '#ffffff',
 *     minHeight: 0,
 *     paint(ctx, frame)                       // decorations on top of the fill/art
 *   }
 *
 * Dropping in the final artwork is adding `art` to a theme (or registering a new
 * theme and passing its id to the engine): the sheet then takes the image's
 * height, scales it to the poster's width, and lays the typed content inside
 * `safeArea` — the engine is not touched. Until that file exists the default
 * theme paints the sheet's own white page, so nothing here is a placeholder
 * drawing of the future artwork.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function kit() {
    return (CM && CM.examPosterKit) || {};
  }

  const DEFAULT_ID = 'editorial';

  /** The decorative band across the very top of the page. */
  const RULE_H = 12;

  const THEMES = {
    editorial: {
      id: 'editorial',
      // No artwork file yet: the white page and its gradient washes are the
      // whole background. This is the only field the final design replaces.
      art: null,
      safeArea: { top: RULE_H, right: 64, bottom: 0, left: 64 },
      ruleH: RULE_H,
      fill: '#ffffff',
      minHeight: 0,
      paint(ctx, frame) {
        const K = kit();
        const width = frame.width;
        const height = frame.height;

        const top = ctx.createRadialGradient(width - 40, 20, 10, width - 40, 20, 720);
        top.addColorStop(0, 'rgba(109,59,245,0.15)');
        top.addColorStop(1, 'rgba(109,59,245,0)');
        ctx.fillStyle = top;
        ctx.fillRect(0, 0, width, 820);

        const bottom = ctx.createRadialGradient(30, height - 20, 10, 30, height - 20, 620);
        bottom.addColorStop(0, 'rgba(230,74,141,0.13)');
        bottom.addColorStop(1, 'rgba(230,74,141,0)');
        ctx.fillStyle = bottom;
        ctx.fillRect(0, Math.max(0, height - 820), width, Math.min(820, height));

        // The gradient rule that closes the top edge of the page.
        if (K.brandGradient) {
          ctx.fillStyle = K.brandGradient(ctx, 0, 0, width, 0);
          ctx.fillRect(0, 0, width, RULE_H);
        }
      }
    }
  };

  /** A theme by id, or the default one when nothing is chosen. */
  function resolve(theme) {
    if (!theme) return THEMES[DEFAULT_ID];
    if (typeof theme === 'string') return THEMES[theme] || THEMES[DEFAULT_ID];
    return theme;
  }

  /**
   * Adds a theme — how a finished art direction joins the poster without any
   * change to the engine. Registering the same id replaces it.
   */
  function register(theme) {
    if (theme && theme.id) THEMES[theme.id] = theme;
    return theme;
  }

  /** The area inside the artwork where the typed content is allowed to live. */
  function safeBox(theme, width) {
    const area = (theme && theme.safeArea) || {};
    const left = Math.max(0, Number(area.left) || 0);
    const right = Math.max(0, Number(area.right) || 0);
    const top = Math.max(0, Number(area.top) || 0);
    const bottom = Math.max(0, Number(area.bottom) || 0);
    return { x: left, y: top, top, bottom, width: Math.max(0, width - left - right) };
  }

  /** The height the artwork asks for at this width, so it is never cropped. */
  function artHeight(theme, width) {
    const art = theme && theme.art;
    if (!art || !(art.width > 0) || !(art.height > 0)) return 0;
    return Math.round((art.height * width) / art.width);
  }

  /** The shortest sheet this theme allows: its own artwork, or a declared floor. */
  function minHeight(theme, width) {
    const declared = Number(theme && theme.minHeight) || 0;
    return Math.max(declared, artHeight(theme, width));
  }

  /**
   * Loads the theme's artwork once and caches it on the theme. A file that will
   * not load is not a reason to lose the poster: the sheet is still painted with
   * the theme's fill and decorations.
   */
  async function prepare(theme) {
    const art = theme && theme.art;
    if (!art || !art.src || theme.image) return theme;
    const ImageCtor = root.Image;
    if (typeof ImageCtor !== 'function') return theme;
    theme.image = await new Promise((done) => {
      const image = new ImageCtor();
      image.onload = () => done(image);
      image.onerror = () => done(null);
      image.src = art.src;
    });
    return theme;
  }

  /**
   * Paints the page: the fill, then the artwork file when one is configured,
   * then the theme's own decorations. No text is drawn here, ever.
   */
  function paint(ctx, frame) {
    const theme = (frame && frame.theme) || THEMES[DEFAULT_ID];
    const width = Math.max(0, Number(frame && frame.width) || 0);
    const height = Math.max(0, Number(frame && frame.height) || 0);

    ctx.save();
    ctx.fillStyle = theme.fill || '#ffffff';
    ctx.fillRect(0, 0, width, height);

    if (theme.image) {
      const drawnHeight = artHeight(theme, width) || theme.image.height;
      ctx.drawImage(theme.image, 0, 0, width, drawnHeight);
    }

    if (typeof theme.paint === 'function') theme.paint(ctx, { width, height, theme, box: frame && frame.box });
    ctx.restore();
  }

  CM.examPosterBackground = {
    DEFAULT_ID,
    THEMES,
    resolve,
    register,
    safeBox,
    artHeight,
    minHeight,
    prepare,
    paint
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.examPosterBackground;
})(typeof window !== 'undefined' ? window : globalThis);
