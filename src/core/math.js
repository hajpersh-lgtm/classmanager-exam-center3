/*
 * Xdars — offline-safe LaTeX rendering for question formulas.
 *
 * Formulas are typeset by the bundled KaTeX build in src/vendor/katex. The
 * development and standalone HTML builds load it eagerly; the Production build
 * defers its JavaScript and stylesheet until a screen actually contains a
 * formula. The CSS and woff2 fonts remain first-party and self-hosted. The formula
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
  // The production builder replaces this token with the fingerprinted vendor
  // asset URL. Development and standalone builds already load KaTeX eagerly.
  const KATEX_ASSET_URL = '__CM_KATEX_ASSET_URL__';
  const KATEX_STYLESHEET_URL = '/src/vendor/katex/katex.min.css';
  const DEFERRED_PRODUCTION = KATEX_ASSET_URL !== '__CM_KATEX_ASSET_URL__';
  let engineLoadPromise = null;
  let stylesheetLoadPromise = null;
  let stylesheetLoaded = false;
  // Weak references let pending rendering finish without keeping removed screens alive.
  const pendingFormulaHolders = new Set();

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

  // The same policy for a formula that sits inside a sentence: identical
  // `trust: false` and identical bounds, only the layout differs (no display
  // block, so the line keeps its height and the surrounding text keeps flowing).
  const RENDER_INLINE_OPTIONS = Object.assign({}, RENDER_OPTIONS, { displayMode: false });

  function engine() {
    const katex = root.katex;
    return katex && typeof katex.renderToString === 'function' ? katex : null;
  }

  function loadStylesheet() {
    if (stylesheetLoaded) return Promise.resolve(true);
    if (stylesheetLoadPromise) return stylesheetLoadPromise;
    stylesheetLoadPromise = new Promise((resolve) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = KATEX_STYLESHEET_URL;
      link.setAttribute('data-cm-katex-stylesheet', '');
      link.onload = () => {
        stylesheetLoaded = true;
        resolve(true);
      };
      link.onerror = () => {
        stylesheetLoaded = false;
        stylesheetLoadPromise = null;
        if (link.parentNode) link.parentNode.removeChild(link);
        resolve(false);
      };
      const head = document.head || document.documentElement;
      if (!head || typeof head.appendChild !== 'function') {
        stylesheetLoadPromise = null;
        resolve(false);
        return;
      }
      head.appendChild(link);
    });
    return stylesheetLoadPromise;
  }

  function loadEngine() {
    if (engine()) return Promise.resolve(true);
    if (engineLoadPromise) return engineLoadPromise;
    if (KATEX_ASSET_URL === '__CM_KATEX_ASSET_URL__') return Promise.resolve(false);

    engineLoadPromise = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = KATEX_ASSET_URL;
      script.async = true;
      script.onload = () => resolve(!!engine());
      script.onerror = () => resolve(false);
      const head = document.head || document.documentElement;
      if (!head || typeof head.appendChild !== 'function') {
        resolve(false);
        return;
      }
      head.appendChild(script);
    }).then((loaded) => {
      if (!loaded) engineLoadPromise = null;
      return loaded;
    });
    return engineLoadPromise;
  }

  function prunePendingFormulaHolders() {
    pendingFormulaHolders.forEach((reference) => {
      if (!reference.deref()) pendingFormulaHolders.delete(reference);
    });
  }

  function rememberPendingFormula(holder) {
    // Browsers without WeakRef use a document query at upgrade time, so no
    // formula nodes need to be retained here.
    if (typeof WeakRef !== 'function') return true;
    prunePendingFormulaHolders();
    pendingFormulaHolders.add(new WeakRef(holder));
    return true;
  }

  function upgradePendingFormulas() {
    // WeakRef is not available in some older browsers. In that case, find the
    // connected fallback nodes at upgrade time instead of retaining DOM nodes.
    if (typeof WeakRef !== 'function') {
      if (typeof document.querySelectorAll !== 'function') return;
      const fallbacks = Array.from(document.querySelectorAll('.math-formula > .math-fallback'));
      fallbacks.forEach((fallbackNode) => {
        const holder = fallbackNode.parentNode;
        if (!holder) return;
        const html = typeset(fallbackNode.textContent);
        if (html) holder.innerHTML = html;
      });
      return;
    }

    const pending = Array.from(pendingFormulaHolders);
    pending.forEach((reference) => {
      const holder = reference.deref();
      if (!holder) {
        pendingFormulaHolders.delete(reference);
        return;
      }
      const fallbackNode = holder.firstChild || (holder.children && holder.children[0]);
      const source = fallbackNode ? fallbackNode.textContent : '';
      const html = typeset(source);
      if (html) holder.innerHTML = html;
      pendingFormulaHolders.delete(reference);
    });
  }

  function requestRenderer() {
    if (!DEFERRED_PRODUCTION) return;
    if (engine() && stylesheetLoaded) {
      upgradePendingFormulas();
      return;
    }
    Promise.all([loadStylesheet(), loadEngine()])
      .then(([stylesLoaded, scriptLoaded]) => {
        if (stylesLoaded && scriptLoaded) upgradePendingFormulas();
      })
      .catch(() => {
        // The readable source fallback remains available if either asset fails.
      });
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
    if (!katex || (DEFERRED_PRODUCTION && !stylesheetLoaded) || !text.trim() || isUnsafe(text)) return null;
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

  /**
   * Typesets one formula for a position inside a sentence. The policy is the
   * same one `typeset` applies (no trust, bounded work, unsafe commands refused);
   * only the layout differs, so text and formula share a line without the
   * formula turning into its own block.
   */
  function typesetInline(source) {
    const katex = engine();
    const text = String(source == null ? '' : source);
    if (!katex || (DEFERRED_PRODUCTION && !stylesheetLoaded) || !text.trim() || isUnsafe(text)) return null;
    try {
      const html = katex.renderToString(text, RENDER_INLINE_OPTIONS);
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
    const text = String(source == null ? '' : source);
    const html = typeset(text);
    if (html) {
      // KaTeX's sanitized output (trust:false, unsafe commands refused above);
      // the formula source itself is never assigned as markup.
      holder.innerHTML = html;
    } else {
      holder.appendChild(fallback(text));
      // Production starts with a readable source fallback, then replaces it
      // with KaTeX markup after the lazy vendor JS and stylesheet have loaded.
      if (text.trim() && !isUnsafe(text) && DEFERRED_PRODUCTION && (!engine() || !stylesheetLoaded)) {
        if (rememberPendingFormula(holder)) requestRenderer();
      }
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

  /**
   * One formula as a span that can sit inside a sentence: typeset with the
   * inline policy, or the readable source. The span always declares `dir="ltr"`
   * so a formula next to Persian text keeps its own direction.
   */
  function inlineNode(source) {
    const holder = document.createElement('span');
    holder.className = 'math-inline';
    holder.setAttribute('dir', 'ltr');
    const text = String(source == null ? '' : source);
    const html = typesetInline(text);
    if (html) holder.innerHTML = html;
    else holder.appendChild(fallback(text));
    return holder;
  }

  CM.math = {
    isUnsafe: isUnsafe,
    typeset: typeset,
    typesetInline: typesetInline,
    inlineNode: inlineNode,
    fallback: fallback,
    formulaNode: formulaNode,
    appendFormulas: appendFormulas
  };
})(typeof window !== 'undefined' ? window : globalThis);
