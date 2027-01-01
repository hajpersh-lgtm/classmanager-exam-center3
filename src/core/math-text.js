/*
 * Xdars — a formula inside a sentence.
 *
 * A question's text, its options, its statements, its pairs and its answer
 * explanation are plain strings, and they stay plain strings: the formula is
 * written in the text itself, between `$…$` (inline, inside the sentence) or
 * `$$…$$` (its own block, for a multi-line expression). Nothing about the data
 * model changes, so the same text travels through the bank, the exam, the
 * published snapshot, the student page, the grading sheet and a backup without
 * a migration and without a second copy of the content.
 *
 * Reading the text is the only place that knows the delimiters. Everything that
 * shows a question goes through `renderInto`, so a formula is typeset on every
 * surface with the same renderer (`CM.math`, KaTeX, `trust: false`) and the
 * original source is never interpreted as markup.
 *
 * A plain number sequence (`۴، ۹، ۱۹، ۳۹، …`) is not a formula and stays plain
 * text in the data, but `renderInto` gives it its own isolated left-to-right
 * element: the sentence is Persian and right-to-left, the sequence is not.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const INLINE = '$';
  const DISPLAY = '$$';

  /*
   * A plain number sequence — `۴، ۹، ۱۹، ۳۹، …` — is not a formula: the teacher
   * and the model write it as ordinary prose, with Persian digits and the real
   * ellipsis. It is still a run of left-to-right notation, so the renderer puts
   * exactly that run inside its own isolated element and leaves the sentence
   * around it right-to-left. The characters are never rewritten: the match is
   * what the reader sees.
   */
  const DIGIT = '0-9\\u06F0-\\u06F9\\u0660-\\u0669';
  const GAP = ' \\t\\u00a0';
  const COMMA = '\\u060C,';
  const SEQUENCE = new RegExp(
    // Three numbers or more, separated by a Persian or a Latin comma.
    '[' + DIGIT + ']+(?:[' + GAP + ']*[' + COMMA + '][' + GAP + ']*[' + DIGIT + ']+){2,}' +
    // An optional ellipsis continues the sequence, with or without a comma
    // before it. A trailing comma without an ellipsis stays outside, so the
    // sentence's own punctuation keeps its place in the right-to-left prose.
    '(?:[' + GAP + ']*(?:[' + COMMA + '][' + GAP + ']*)?(?:\u2026|\\.{3}))?',
    'g'
  );

  /**
   * Splits a string into plain-text and formula segments.
   *
   * The rules are deliberately forgiving, because this text is also written by
   * hand and by a model: an unclosed `$`, an escaped `\$` and an empty `$$` are
   * plain text, never a broken formula. An inline formula may not span a line
   * break (a stray dollar in Persian prose must not swallow the next sentence),
   * while a `$$` block may.
   */
  function parse(text) {
    const source = String(text == null ? '' : text);
    const out = [];
    let buffer = '';
    let index = 0;

    function flush() {
      if (!buffer) return;
      out.push({ type: 'text', value: buffer, start: index - buffer.length, end: index });
      buffer = '';
    }

    while (index < source.length) {
      const ch = source.charAt(index);
      if (ch === '\\' && source.charAt(index + 1) === INLINE) {
        // An escaped dollar is the character itself, not a delimiter.
        buffer += INLINE;
        index += 2;
        continue;
      }
      if (ch !== INLINE) {
        buffer += ch;
        index += 1;
        continue;
      }
      const display = source.substr(index, 2) === DISPLAY;
      const opener = display ? DISPLAY : INLINE;
      const from = index + opener.length;
      let cursor = from;
      let closing = -1;
      while (cursor < source.length) {
        const current = source.charAt(cursor);
        if (!display && current === '\n') break;
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (source.substr(cursor, opener.length) === opener) {
          closing = cursor;
          break;
        }
        cursor += 1;
      }
      const latex = closing < 0 ? '' : source.slice(from, closing).trim();
      if (closing < 0 || !latex) {
        // Not a formula: the delimiters are ordinary characters.
        buffer += opener;
        index = from;
        continue;
      }
      flush();
      out.push({ type: 'math', latex: latex, display: display, start: index, end: closing + opener.length });
      // The delimiters are the only thing removed: every space the teacher
      // wrote stays where it was, so reading the text back never moves a word.
      index = closing + opener.length;
    }
    flush();
    return out;
  }

  function hasMath(text) {
    return parse(text).some((segment) => segment.type === 'math');
  }

  /**
   * The same sentence with its delimiters removed and every formula's source
   * kept as readable characters. Used for list snippets, confirmation messages
   * and search text — never for what a student reads.
   */
  function plain(text) {
    return parse(text)
      .map((segment) => (segment.type === 'math' ? segment.latex : segment.value))
      .join('');
  }

  function formulaCount(text) {
    return parse(text).filter((segment) => segment.type === 'math').length;
  }

  /**
   * Where the caret is: inside a formula (`math`) or in the prose (`text`).
   * The math keyboard uses this to decide whether a key inserts a formula or
   * the character itself.
   */
  function contextAt(text, position) {
    const source = String(text == null ? '' : text);
    const at = Math.max(0, Math.min(source.length, Number(position) || 0));
    const segments = parse(source);
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      if (segment.type !== 'math') continue;
      // The delimiters are the boundary: a caret just inside the opening one is
      // inside the formula, a caret just after the closing one is back in the
      // prose. Otherwise a key pressed there would write LaTeX outside `$…$`.
      if (at > segment.start && at < segment.end) return 'math';
    }
    return 'text';
  }

  /**
   * Fills a key's template. `#` marks a slot: the first one receives the
   * teacher's selection (when there is one) and the caret lands in the next
   * slot that is still empty. So a fraction key produces a real fraction with a
   * numerator and a denominator to fill, not a `/` character.
   */
  function expandTemplate(template, selection) {
    const source = String(template == null ? '' : template);
    const selected = selection == null ? '' : String(selection);
    let out = '';
    let caret = -1;
    let selectionUsed = false;
    for (let i = 0; i < source.length; i += 1) {
      const ch = source.charAt(i);
      if (ch !== '#') {
        out += ch;
        continue;
      }
      if (selected && !selectionUsed) {
        out += selected;
        selectionUsed = true;
        continue;
      }
      if (caret < 0) caret = out.length;
    }
    if (caret < 0) caret = out.length;
    return { latex: out, caret: caret };
  }

  /**
   * Inserts a formula at the caret of a plain text field and returns the new
   * value with the caret's new offset.
   *
   * - `mode: 'text'` (default): the formula is wrapped in `$…$`, or in `$$…$$`
   *   when `display` is set, so it is a formula inside the sentence.
   * - `mode: 'math'`: the caret was already inside a formula, so only the
   *   template is inserted.
   * - `mode: 'latex'`: the field holds formula sources only (one per line), so
   *   the template is inserted as written.
   *
   * A selection is replaced by the template and becomes its first slot, which
   * is how a teacher turns `x+1` into a fraction, a power, a root or a
   * subscript without retyping it.
   */
  function insertFormula(input) {
    const opts = input || {};
    const text = String(opts.text == null ? '' : opts.text);
    const start = Math.max(0, Math.min(text.length, Number(opts.start) || 0));
    const end = Math.max(start, Math.min(text.length, Number(opts.end == null ? start : opts.end) || 0));
    const selection = text.slice(start, end);
    const expanded = expandTemplate(opts.template, selection);
    const mode = opts.mode || 'text';
    const open = mode === 'text' ? (opts.display ? DISPLAY : INLINE) : '';
    const close = open;
    const value = text.slice(0, start) + open + expanded.latex + close + text.slice(end);
    const caret = start + open.length + expanded.caret;
    return { text: value, caret: caret, selectionStart: caret, selectionEnd: caret };
  }

  function mathNode(latex, display) {
    if (!CM.math) return null;
    return display
      ? CM.math.formulaNode(latex)
      : CM.math.inlineNode(latex);
  }

  /**
   * Every number sequence in a text, in order, with the characters it holds.
   * `۴، ۹، ۱۹، ۳۹، …` is one sequence; the prose around it is not part of it.
   */
  function sequences(text) {
    const source = String(text == null ? '' : text);
    const out = [];
    SEQUENCE.lastIndex = 0;
    let match = SEQUENCE.exec(source);
    while (match) {
      out.push({ value: match[0], start: match.index, end: match.index + match[0].length });
      match = SEQUENCE.exec(source);
    }
    return out;
  }

  /**
   * One sequence as its own element: `dir="ltr"` and `unicode-bidi: isolate`
   * keep its digits, commas and ellipsis in the order they were written, while
   * the right-to-left paragraph around it is untouched.
   */
  function sequenceNode(value) {
    const node = document.createElement('bdi');
    node.setAttribute('dir', 'ltr');
    node.className = 'math-sequence';
    node.textContent = value;
    return node;
  }

  /** Appends prose, isolating every number sequence it contains. */
  function appendProse(parent, value) {
    let cursor = 0;
    sequences(value).forEach((sequence) => {
      if (sequence.start > cursor) parent.appendChild(document.createTextNode(value.slice(cursor, sequence.start)));
      parent.appendChild(sequenceNode(sequence.value));
      cursor = sequence.end;
    });
    if (cursor < value.length) parent.appendChild(document.createTextNode(value.slice(cursor)));
  }

  /**
   * Appends the text to `parent`, typesetting every formula in place. Plain
   * segments stay text nodes (never HTML), so nothing a teacher or a model
   * writes can become markup — except a number sequence, which gets its own
   * isolated left-to-right element.
   */
  function renderInto(parent, text, options) {
    if (!parent || typeof document === 'undefined') return parent;
    const opts = options || {};
    const source = String(text == null ? '' : text);
    const segments = parse(source);
    const hasFormula = segments.some((segment) => segment.type === 'math');
    const hasSequence = sequences(source).length > 0;
    if (!hasFormula && !hasSequence) {
      parent.appendChild(document.createTextNode(source));
      return parent;
    }
    if (opts.container !== false) parent.setAttribute('dir', opts.dir || 'rtl');
    segments.forEach((segment) => {
      if (segment.type === 'text') {
        if (segment.value) appendProse(parent, segment.value);
        return;
      }
      const node = mathNode(segment.latex, segment.display);
      if (node) parent.appendChild(node);
    });
    return parent;
  }

  /**
   * Shortens a text for a list row without ever splitting a formula.
   *
   * A plain `slice` in the middle of `$\frac{1}{2}$` leaves a stray delimiter,
   * and the row then shows broken source instead of a fraction. This walks the
   * parsed segments and stops at a boundary: prose is cut to the room left, and
   * a formula that does not fit is left out whole with the ellipsis.
   */
  function truncate(input, max) {
    const text = String(input == null ? '' : input);
    const limit = Number(max) > 0 ? Number(max) : text.length;
    if (text.length <= limit) return text;
    const segments = parse(text);
    let out = '';
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      const piece =
        segment.type === 'math'
          ? (segment.display ? DISPLAY : INLINE) + segment.latex + (segment.display ? DISPLAY : INLINE)
          : segment.value;
      if (out.length + piece.length > limit - 1) {
        if (segment.type === 'math') break;
        out += piece.slice(0, Math.max(0, limit - 1 - out.length));
        break;
      }
      out += piece;
    }
    return out.replace(/\s+$/, '') + '…';
  }

  /**
   * A ready-made element for one piece of text. `className` and any other
   * attribute may be passed; the direction is the text's own (`rtl` for Persian
   * prose) while each formula inside keeps `ltr`.
   */
  function element(text, props) {
    const attrs = Object.assign({ class: 'math-text', dir: 'rtl' }, props || {});
    const node = document.createElement('div');
    Object.keys(attrs).forEach((key) => {
      if (key === 'text') return;
      if (attrs[key] == null) return;
      node.setAttribute(key, attrs[key]);
    });
    if (attrs.style && typeof attrs.style === 'object') {
      Object.keys(attrs.style).forEach((name) => {
        node.style[name] = attrs.style[name];
      });
    }
    return renderInto(node, text, { container: false });
  }

  CM.mathText = {
    INLINE: INLINE,
    DISPLAY: DISPLAY,
    parse: parse,
    plain: plain,
    hasMath: hasMath,
    formulaCount: formulaCount,
    contextAt: contextAt,
    expandTemplate: expandTemplate,
    insertFormula: insertFormula,
    renderInto: renderInto,
    sequences: sequences,
    sequenceNode: sequenceNode,
    truncate: truncate,
    element: element
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.mathText;
})(typeof window !== 'undefined' ? window : globalThis);
