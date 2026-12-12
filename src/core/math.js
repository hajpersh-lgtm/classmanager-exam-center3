/*
 * Xdars — offline-safe LaTeX rendering for question formulas.
 *
 * Every formula is typeset by the bundled KaTeX build in src/vendor/katex
 * (JavaScript, CSS and woff2 fonts are part of the repository, so the
 * standalone HTML and a disconnected browser need no network). The formula
 * source is never interpreted by the application: it is bounded, checked
 * against unsafe commands, and handed to KaTeX with `trust: false`, so URL,
 * HTML and file commands are refused by the engine itself. The original source
 * stays on the question and remains editable and exportable.
 *
 * Rendering is stateless: a node is rebuilt from the question each time a view
 * redraws, so no listener, observer or KaTeX state outlives the view it belongs
 * to (no duplicate rendering, no leaks). A formula that KaTeX cannot typeset
 * falls back to a readable LTR <code> block with the original source.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  // Commands that reach a URL, HTML attribute, file or macro definition. KaTeX
  // already refuses them with trust:false; this pre-check keeps them out of the
  // renderer entirely and gives the reader the plain source instead of an error.
  const UNSAFE_COMMANDS = {
    href: true,
    url: true,
    includegraphics: true,
    htmlclass: true,
    htmlid: true,
    htmlstyle: true,
    htmldata: true,
    class: true,
    cssid: true,
    style: true,
    input: true,
    include: true,
    import: true,
    subimport: true,
    openin: true,
    openout: true,
    read: true,
    write: true,
    special: true,
    catcode: true,
    directlua: true,
    def: true,
    edef: true,
    gdef: true,
    xdef: true,
    let: true,
    futurelet: true,
    csname: true,
    newcommand: true,
    renewcommand: true,
    providecommand: true
  };

  const RENDER_OPTIONS = {
    // A formula KaTeX cannot parse throws here, so the reader always gets the
    // same readable fallback (the original source) instead of a red error box.
    throwOnError: true,
    trust: false,
    strict: 'ignore',
    displayMode: true,
    output: 'html',
    // Bounds on the work one formula may ask for.
    maxExpand: 1000,
    maxSize: 40,
    errorColor: '#b42318'
  };

  function engine() {
    const katex = root.katex;
    return katex && typeof katex.renderToString === 'function' ? katex : null;
  }

  function isUnsafe(source) {
    const commands = String(source == null ? '' : source).match(/\\[a-zA-Z]+/g) || [];
    return commands.some((command) => UNSAFE_COMMANDS[command.slice(1).toLowerCase()] === true);
  }

  /**
   * Typesets one formula and returns KaTeX's own sanitized markup, or null when
   * the formula is missing, unsafe or not renderable.
   */
  function typeset(source) {
    const katex = engine();
    const text = String(source == null ? '' : source);
    if (!katex || !text.trim() || isUnsafe(text)) return null;
    try {
      const html = katex.renderToString(text, RENDER_OPTIONS);
      // Defense in depth: never inject markup that carries a script, an inline
      // event handler, a script URL or a KaTeX error box, whatever produced it.
      if (!html || html.indexOf('katex-error') >= 0 || /<script|\son[a-z]+\s*=|javascript:/i.test(html)) return null;
      return html;
    } catch (error) {
      return null;
    }
  }

  /** The readable fallback: the original source, LTR, never dropped. */
  function fallback(source) {
    const code = document.createElement('code');
    code.className = 'cmq-formula math-fallback';
    code.setAttribute('dir', 'ltr');
    code.textContent = String(source == null ? '' : source);
    return code;
  }

  /** One formula as a block: typeset, or the readable fallback. */
  function formulaNode(source) {
    const holder = document.createElement('div');
    holder.className = 'math-formula';
    holder.setAttribute('dir', 'ltr');
    const html = typeset(source);
    if (html) {
      // KaTeX's sanitized output (trust:false, unsafe commands refused above);
      // the formula source itself is never assigned as markup.
      holder.innerHTML = html;
    } else {
      holder.appendChild(fallback(source));
    }
    return holder;
  }

  /**
   * Appends the question's formula block to `parent` (no-op when the question
   * has none, so existing questions render exactly as before).
   */
  function appendFormulas(parent, input) {
    if (!parent || typeof document === 'undefined') return null;
    const schema = CM.schema;
    const list = schema && typeof schema.normalizeFormulas === 'function'
      ? schema.normalizeFormulas(input)
      : (Array.isArray(input) ? input : []);
    if (!list.length) return null;
    const box = document.createElement('div');
    box.className = 'math-formulas';
    box.setAttribute('dir', 'ltr');
    box.setAttribute('aria-label', 'فرمول‌های ریاضی');
    list.forEach((source) => box.appendChild(formulaNode(source)));
    parent.appendChild(box);
    return box;
  }

  CM.math = {
    isUnsafe: isUnsafe,
    typeset: typeset,
    fallback: fallback,
    formulaNode: formulaNode,
    appendFormulas: appendFormulas
  };
})(typeof window !== 'undefined' ? window : globalThis);
