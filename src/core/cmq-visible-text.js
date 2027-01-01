/*
 * Xdars — the visible form of CMQ content.
 *
 * A question that arrives in a package is written by a model, and a model
 * writes the same content two different ways: a formula that is properly
 * delimited (`$…$`) and a LaTeX command that escaped the delimiters
 * (`۵، ۹، ۱۳، ۱۷، \ldots`), Persian digits in one sentence and Latin digits in
 * the next. The student then reads raw `\ldots` and `\frac` on the answer
 * sheet, and the review asks the teacher to repair by hand what the importer
 * should have produced correctly.
 *
 * This module is the one place that decides how a visible string is written:
 *
 *  - every formula keeps its own delimiters and its own left-to-right order,
 *    and only its digits change (Latin → Persian), never its operators,
 *    brackets, powers or fractions;
 *  - a LaTeX command found outside a formula is turned into what a reader
 *    should see: a symbol for a command that has one (`\ldots` → `…`), or a
 *    real inline formula when it carries its own arguments (`\frac{1}{2}` →
 *    `$\frac{۱}{۲}$`);
 *  - a command that cannot be converted with certainty is left exactly as it
 *    was and reported, so the teacher sees it in review instead of a student
 *    seeing broken code — nothing is ever dropped or guessed silently;
 *  - a standalone formula (`q.formulas`) is bare LaTeX: it gets the same digit
 *    rule, no delimiter is added to it, and one that would not typeset (an
 *    unbalanced brace, an unpaired `\left` or environment, a command without
 *    its arguments, or anything the bundled KaTeX refuses — an unknown command
 *    included) is reported under «فرمول مستقل» instead of being completed by
 *    guesswork;
 *  - a formula inside a sentence is held to the same standard: the engine that
 *    will render it is asked first, so a formula it cannot typeset is reported
 *    against the field it sits in rather than reaching a student as raw source;
 *  - a plain number becomes Persian digits, while a digit that belongs to a
 *    Latin token (`H2O`, `cm2`) is left alone, because there it is notation
 *    and not a number.
 *
 * The text stays a plain string: the same value travels through the bank, the
 * exam snapshot, the published result and a backup, and every surface typesets
 * it with `CM.mathText`. No data model, no migration.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

  /*
   * Commands that stand for exactly one readable symbol. Only the ones whose
   * whole meaning is the character itself are here: a command whose result
   * depends on its arguments is never flattened into a character.
   */
  const SYMBOLS = {
    ldots: '…',
    dots: '…',
    cdots: '…',
    vdots: '⋮',
    ddots: '⋱',
    times: '×',
    div: '÷',
    cdot: '·',
    pm: '±',
    mp: '∓',
    leq: '≤',
    le: '≤',
    geq: '≥',
    ge: '≥',
    neq: '≠',
    ne: '≠',
    approx: '≈',
    equiv: '≡',
    sim: '∼',
    cong: '≅',
    propto: '∝',
    to: '→',
    rightarrow: '→',
    leftarrow: '←',
    leftrightarrow: '↔',
    Rightarrow: '⇒',
    infty: '∞',
    angle: '∠',
    perp: '⊥',
    parallel: '∥',
    degree: '°',
    percent: '٪',
    sum: 'Σ',
    prod: '∏',
    int: '∫',
    partial: '∂',
    nabla: '∇',
    pi: 'π',
    alpha: 'α',
    beta: 'β',
    gamma: 'γ',
    delta: 'δ',
    theta: 'θ',
    lambda: 'λ',
    mu: 'μ',
    rho: 'ρ',
    sigma: 'σ',
    tau: 'τ',
    phi: 'φ',
    omega: 'ω',
    Omega: 'Ω'
  };

  /*
   * What each argument of a command is, one letter per argument: `a` for a
   * dimension, length, scale or environment name KaTeX reads as a value of its
   * own, and `c` for content the reader sees. The last letter repeats for any
   * further argument.
   *
   * The distinction is the whole point. KaTeX rejects `\hspace{۲mm}` and the
   * formula then falls back to its raw source — the exact defect this module
   * removes — so a length keeps Latin digits. But the number inside the box a
   * teacher scaled (`\raisebox{2pt}{x=3}`) is a number the student reads, so it
   * becomes Persian like every other number. Protecting every argument of a box
   * command would leave half of the formula in Latin digits; converting every
   * argument would break the formula instead of writing it.
   */
  const ARGUMENT_SPECS = {
    hspace: 'a',
    vspace: 'a',
    kern: 'a',
    mkern: 'a',
    mskip: 'a',
    hskip: 'a',
    rule: 'aa',
    fontsize: 'aa',
    setlength: 'aa',
    begin: 'a',
    end: 'a',
    // The box's own size first, then the content inside it.
    raisebox: 'ac',
    scalebox: 'ac',
    // `\makebox[width][position]{text}`: every size is optional, so the one
    // brace argument is the content.
    makebox: 'c',
    parbox: 'ac',
    adjustbox: 'ac',
    // Two sizes, then the content.
    resizebox: 'aac'
  };

  /*
   * Commands whose whole meaning is their arguments: one that arrives without
   * them is an incomplete formula, not a formula with fewer parts. A standalone
   * formula is typeset on its own, so nothing else can make up for a missing
   * argument — KaTeX throws and the reader gets the raw source instead.
   */
  const REQUIRED_ARGUMENTS = {
    frac: 2,
    dfrac: 2,
    tfrac: 2,
    cfrac: 2,
    binom: 2,
    dbinom: 2,
    tbinom: 2,
    sqrt: 1,
    overset: 2,
    underset: 2,
    stackrel: 2,
    overbrace: 1,
    underbrace: 1,
    overline: 1,
    underline: 1,
    vec: 1,
    hat: 1,
    widehat: 1,
    bar: 1,
    overrightarrow: 1,
    text: 1,
    textbf: 1,
    mathrm: 1,
    mathbf: 1,
    mathit: 1,
    operatorname: 1,
    begin: 1,
    end: 1,
    hspace: 1,
    rule: 2
  };

  const MAX_ARGUMENTS = 3;
  const MAX_ARGUMENT_LENGTH = 120;

  function toPersianDigits(value) {
    return String(value == null ? '' : value).replace(/[0-9]/g, (digit) => PERSIAN_DIGITS.charAt(Number(digit)));
  }

  function segments(text) {
    if (CM.mathText && typeof CM.mathText.parse === 'function') return CM.mathText.parse(text);
    return [{ type: 'text', value: String(text == null ? '' : text) }];
  }

  /*
   * The real renderer decides what a formula looks like, so it also decides
   * whether a formula may be published: a command KaTeX does not know, or a
   * structure it refuses, makes it throw and the reader gets the raw source
   * instead. This asks the same engine the page renders with — `window.katex`
   * in the browser, the bundled `src/vendor/katex` build in Node — so the
   * server gate is never weaker than the one the review card shows, and a
   * command list of our own can never drift from what the engine supports.
   */
  let renderEngine = null;

  function renderer() {
    if (renderEngine) return renderEngine;
    const local = root.katex;
    if (local && typeof local.renderToString === 'function') {
      renderEngine = local;
      return renderEngine;
    }
    if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
      try {
        const bundled = require(require('path').join(__dirname, '..', 'vendor', 'katex', 'katex.min.js'));
        if (bundled && typeof bundled.renderToString === 'function') renderEngine = bundled;
      } catch (error) {
        renderEngine = null;
      }
    }
    return renderEngine;
  }

  // The same options the renderer uses, so a formula accepted here is one the
  // page can actually typeset: no trust, the same bounds, the same strictness.
  const RENDER_OPTIONS = {
    throwOnError: true,
    trust: false,
    strict: 'ignore',
    output: 'html',
    maxExpand: 1000,
    maxSize: 40
  };

  /** Why the engine refuses this formula, or null when it typesets it. */
  function typesetFailure(latex, display) {
    const katex = renderer();
    if (!katex) return null;
    const options = Object.assign({}, RENDER_OPTIONS, { displayMode: display === true });
    try {
      katex.renderToString(String(latex == null ? '' : latex), options);
      return null;
    } catch (error) {
      const raw = String((error && error.message) || '');
      // The engine's own words name the command (`Undefined control sequence:
      // \foo`), which is what the teacher needs; the source excerpt it appends
      // afterwards is dropped, so the message stays one readable line.
      const detail = raw
        .replace(/^KaTeX parse error:\s*/, '')
        .split(' at position')[0]
        .split(' at end of input')[0]
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      return detail || 'ساختار فرمول برای موتور نمایش معتبر نیست';
    }
  }

  function delimit(segment, latex) {
    return segment.display ? '$$' + latex + '$$' : '$' + latex + '$';
  }

  /**
   * A plain number becomes Persian digits. A digit that is part of a Latin
   * token stays as it is: `H2O` and `cm2` are notation, not numbers, and
   * rewriting them would change the subject rather than the typeface.
   */
  function persianizeNumbers(value) {
    return String(value).replace(/[0-9]+(?:[.,][0-9]+)*/g, (run, offset, whole) => {
      const before = whole.charAt(offset - 1);
      const after = whole.charAt(offset + run.length);
      if (/[A-Za-z]/.test(before) || /[A-Za-z]/.test(after)) return run;
      return toPersianDigits(run);
    });
  }

  /** The index of the bracket that closes the one at `open`, or -1 when it never does. */
  function closingIndex(text, open, openChar, closeChar) {
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
      const ch = text.charAt(i);
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === openChar) depth += 1;
      else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  /**
   * The `{…}` and `[…]` groups that directly follow a command, in source order.
   *
   * An optional group is marked, so the caller can leave a size or an alignment
   * exactly as it is: `\raisebox{2pt}[1pt]{x=3}` keeps both of its first two
   * arguments and converts only what the reader sees.
   */
  function argumentGroups(text, from) {
    const groups = [];
    let end = from;
    let cursor = from;
    while (groups.length < MAX_ARGUMENTS) {
      while (cursor < text.length && (text.charAt(cursor) === ' ' || text.charAt(cursor) === '\t')) cursor += 1;
      const open = text.charAt(cursor);
      if (open !== '{' && open !== '[') break;
      const close = closingIndex(text, cursor, open, open === '{' ? '}' : ']');
      if (close < 0 || close - cursor > MAX_ARGUMENT_LENGTH) break;
      groups.push({ start: cursor, end: close + 1, optional: open === '[' });
      cursor = close + 1;
      end = cursor;
    }
    return { groups: groups, end: groups.length ? end : from };
  }

  /** The balanced `{…}` groups that directly follow a command, in source order. */
  function braceGroups(text, from) {
    const groups = [];
    // `end` is where the command itself ends: the spaces the scan skips while
    // looking for another group belong to the sentence, not to the formula.
    let end = from;
    let cursor = from;
    while (groups.length < MAX_ARGUMENTS) {
      while (cursor < text.length && (text.charAt(cursor) === ' ' || text.charAt(cursor) === '\t')) cursor += 1;
      if (text.charAt(cursor) !== '{') break;
      const close = closingIndex(text, cursor, '{', '}');
      if (close < 0 || close - cursor > MAX_ARGUMENT_LENGTH) break;
      groups.push(text.slice(cursor, close + 1));
      cursor = close + 1;
      end = cursor;
    }
    return { groups: groups, end: groups.length ? end : from };
  }

  /**
   * A formula with Persian digits, except inside the arguments a command needs
   * as a value of its own.
   *
   * The scan is per token, not per formula, and every command is read according
   * to what its arguments mean: `\begin{cases} x=1 \\ y=2 \end{cases}` protects
   * only the two environment names and converts every number in the body,
   * `\hspace{2mm}` protects its length, and `\raisebox{2pt}{x=3}` protects the
   * offset while the content inside the box keeps Persian digits like every
   * other number. Nothing is moved or reordered — the string keeps its
   * characters, its brackets and its left-to-right order, and only the glyphs of
   * the digits change.
   */
  function persianizeFormula(latex) {
    const text = String(latex == null ? '' : latex);
    let out = '';
    let index = 0;
    while (index < text.length) {
      const ch = text.charAt(index);
      if (ch !== '\\') {
        out += /[0-9]/.test(ch) ? PERSIAN_DIGITS.charAt(Number(ch)) : ch;
        index += 1;
        continue;
      }
      const match = /^\\([a-zA-Z]+)/.exec(text.slice(index));
      if (!match) {
        out += ch;
        index += 1;
        continue;
      }
      let after = index + match[0].length;
      // `\hspace*{2mm}` carries a star between the command and its argument.
      if (text.charAt(after) === '*') after += 1;
      const spec = ARGUMENT_SPECS[match[1]];
      if (!spec) {
        out += text.slice(index, after);
        index = after;
        continue;
      }
      const scanned = argumentGroups(text, after);
      if (!scanned.groups.length) {
        out += text.slice(index, after);
        index = after;
        continue;
      }
      out += text.slice(index, after);
      let cursor = after;
      let argument = 0;
      scanned.groups.forEach((group) => {
        out += text.slice(cursor, group.start);
        cursor = group.end;
        if (group.optional) {
          // An optional argument is a size or an alignment, never prose.
          out += text.slice(group.start, group.end);
          return;
        }
        const kind = spec.charAt(Math.min(argument, spec.length - 1));
        argument += 1;
        out += kind === 'a'
          ? text.slice(group.start, group.end)
          : '{' + persianizeFormula(text.slice(group.start + 1, group.end - 1)) + '}';
      });
      index = scanned.end;
    }
    return out;
  }

  /**
   * Rewrites the LaTeX commands that escaped the delimiters in one prose
   * segment, and reports the ones it could not convert with certainty.
   */
  function repairProse(value, findings, label) {
    const text = String(value);
    let out = '';
    let index = 0;
    while (index < text.length) {
      const ch = text.charAt(index);
      if (ch !== '\\') {
        out += ch;
        index += 1;
        continue;
      }
      const match = /^\\([a-zA-Z]+)/.exec(text.slice(index));
      if (!match) {
        // A literal backslash (a Windows path, a line break in prose): prose is
        // not a formula, so it stays exactly as written.
        out += ch;
        index += 1;
        continue;
      }
      const name = match[1];
      if (Object.prototype.hasOwnProperty.call(SYMBOLS, name)) {
        out += SYMBOLS[name];
        index += match[0].length;
        continue;
      }
      const args = braceGroups(text, index + match[0].length);
      if (args.groups.length) {
        // The command carries its own arguments, so the whole run is a formula
        // that lost its delimiters: it gets them back and is typeset, instead
        // of being printed as `\frac{۱}{۲}` in the middle of a sentence.
        out += '$' + text.slice(index, args.end) + '$';
        index = args.end;
        findings.push({
          code: 'MATH_COMMAND_WRAPPED',
          severity: 'warn',
          message: label + ': دستور ریاضی «\\' + name + '» بیرون از فرمول آمده بود و برای نمایش درست، خودکار داخل $...$ قرار گرفت؛ آن را در بازبینی تأیید کنید.'
        });
        continue;
      }
      out += match[0];
      index += match[0].length;
      findings.push({
        code: 'MATH_COMMAND_OUTSIDE_FORMULA',
        severity: 'warn',
        message: label + ': دستور ریاضی «\\' + name + '» بیرون از $...$ آمده و برای دانش‌آموز به‌صورت خام دیده می‌شود؛ آن را داخل فرمول بنویسید یا با نماد خوانا جایگزین کنید.'
      });
    }
    return out;
  }

  /**
   * The visible form of one string, plus what the teacher has to look at.
   *
   * `label` names the field in the findings («متن سؤال»، «گزینهٔ ۲»، «توضیح»),
   * so a warning points at the exact place that needs review.
   */
  function normalize(value, options) {
    const opts = options || {};
    const label = opts.label || 'متن';
    const source = String(value == null ? '' : value);
    const findings = [];
    if (!source) return { text: source, findings: findings };
    const convertDigits = opts.digits !== false;
    const repairCommands = opts.commands !== false;

    // Pass 1: prose commands get their symbol back, or become real formulas.
    let repaired = source;
    if (repairCommands) {
      repaired = segments(source)
        .map((segment) => (segment.type === 'math' ? delimit(segment, segment.latex) : repairProse(segment.value, findings, label)))
        .join('');
    }

    // Pass 2: digits. A formula keeps its order and its operators; only its
    // digits change, and only when the command is not one that needs a Latin
    // dimension argument to compile at all.
    const parts = segments(repaired).map((segment) => {
      if (segment.type !== 'math') {
        let prose = segment.value.replace(/\.{3,}/g, '…');
        if (prose.indexOf('$') >= 0) {
          findings.push({
            code: 'MATH_DELIMITER_UNBALANCED',
            severity: 'warn',
            message: label + ': یک $ بی‌جفت در متن مانده و به‌صورت خام دیده می‌شود؛ فرمول را کامل بین دو $ بگذارید.'
          });
        }
        return convertDigits ? persianizeNumbers(prose) : prose;
      }
      const latex = convertDigits ? persianizeFormula(segment.latex) : segment.latex;
      // A formula inside a sentence is held to the same standard as a standalone
      // one: if the engine cannot typeset it, the student reads its source.
      const failure = typesetFailure(latex, segment.display);
      if (failure) {
        findings.push({
          code: 'MATH_FORMULA_UNSUPPORTED',
          severity: 'warn',
          message: label + ': موتور نمایش این فرمول را رندر نمی‌کند (' + failure + ') و به‌جای آن متن خام LaTeX دیده می‌شود؛ فرمول را اصلاح کنید.'
        });
      }
      return delimit(segment, latex);
    });

    return { text: parts.join(''), findings: findings };
  }

  /** How many braces are left open at the end of a formula (0 when it is balanced). */
  function braceBalance(text) {
    let depth = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charAt(i);
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth < 0) return depth;
      }
    }
    return depth;
  }

  /**
   * How many arguments follow a command, counting a brace group or one token
   * each — `\frac12` and `\frac{1}{2}` both have two.
   */
  function argumentCount(text, from, wanted) {
    let cursor = from;
    let count = 0;
    while (count < wanted) {
      while (cursor < text.length && (text.charAt(cursor) === ' ' || text.charAt(cursor) === '\t')) cursor += 1;
      const ch = text.charAt(cursor);
      if (!ch || ch === '}') break;
      if (ch === '[') {
        const close = closingIndex(text, cursor, '[', ']');
        if (close < 0) break;
        cursor = close + 1;
        continue;
      }
      if (ch === '{') {
        const close = closingIndex(text, cursor, '{', '}');
        if (close < 0) break;
        count += 1;
        cursor = close + 1;
        continue;
      }
      if (ch === '\\') {
        const command = /^\\(?:[a-zA-Z]+|.)/.exec(text.slice(cursor));
        if (!command) break;
        count += 1;
        cursor += command[0].length;
        continue;
      }
      count += 1;
      cursor += 1;
    }
    return count;
  }

  /**
   * What a standalone formula would print as raw source instead of typesetting:
   * a delimiter it must not carry, an unbalanced brace, an unpaired `\left` or
   * environment, or a command that arrived without its arguments.
   *
   * A formula is rendered on its own (`CM.math.formulaNode`), so nothing around
   * it can complete it: KaTeX throws and the reader gets the source. Each of
   * these is reported with the field the teacher knows, and never repaired by
   * guessing — an invented argument would change the mathematics.
   */
  function formulaFindings(latex, label) {
    const text = String(latex == null ? '' : latex);
    const findings = [];
    const report = (code, message) => findings.push({ code: code, severity: 'warn', message: label + ': ' + message });
    if (!text.trim()) return findings;

    if (/(^|[^\\])\$/.test(text)) {
      report('MATH_DELIMITER_IN_FORMULA', 'فرمول مستقل نباید علامت $ داشته باشد؛ عبارت را فقط به‌صورت LaTeX و بدون $ بنویسید.');
    }
    const balanced = braceBalance(text) === 0;
    if (!balanced) {
      report('MATH_FORMULA_INCOMPLETE', 'آکولادهای فرمول جفت نیستند و فرمول ناقص است؛ آن را کامل کنید.');
    }
    const left = (text.match(/\\left\b/g) || []).length;
    const right = (text.match(/\\right\b/g) || []).length;
    if (left !== right) {
      report('MATH_LEFT_RIGHT_UNPAIRED', 'دستور \\left و \\right در فرمول جفت نیستند؛ فرمول درست نمایش داده نمی‌شود.');
    }
    const environments = [];
    const environmentPattern = /\\(begin|end)\s*\{([^{}]*)\}/g;
    let environmentMatch;
    while ((environmentMatch = environmentPattern.exec(text))) {
      environments.push({ open: environmentMatch[1] === 'begin', name: environmentMatch[2].trim() });
    }
    const open = [];
    let broken = false;
    environments.forEach((row) => {
      if (row.open) open.push(row.name);
      else if (open.pop() !== row.name) broken = true;
    });
    if (broken || open.length) {
      report('MATH_ENVIRONMENT_UNPAIRED', 'محیط فرمول (\\begin و \\end) بسته نشده یا نامش با هم نمی‌خواند؛ فرمول ناقص است.');
    }
    // An unbalanced brace already explains itself; the per-command scan would
    // only repeat it in different words.
    const incomplete = new Set();
    const commandPattern = /\\([a-zA-Z]+)/g;
    let commandMatch;
    while (balanced && (commandMatch = commandPattern.exec(text))) {
      const required = REQUIRED_ARGUMENTS[commandMatch[1]];
      if (!required) continue;
      if (argumentCount(text, commandMatch.index + commandMatch[0].length, required) < required) {
        incomplete.add(commandMatch[1]);
      }
    }
    if (incomplete.size) {
      const names = Array.from(incomplete).map((name) => '\\' + name).join('، ');
      report('MATH_FORMULA_INCOMPLETE', 'دستور ' + names + ' آرگومان‌های لازم را ندارد و فرمول ناقص است؛ آن را کامل کنید.');
    }
    // Nothing structural is wrong, so the engine itself is the judge: a command
    // it does not support, or a construct it refuses, prints the source instead
    // of the formula. The structural findings above already say what is broken,
    // so they are never repeated in the engine's words.
    if (!findings.length) {
      const failure = typesetFailure(text, true);
      if (failure) {
        report('MATH_FORMULA_UNSUPPORTED', 'موتور نمایش این فرمول را رندر نمی‌کند (' + failure + ') و به‌جای آن متن خام LaTeX دیده می‌شود؛ فرمول را اصلاح کنید.');
      }
    }
    return findings;
  }

  /**
   * The visible form of one standalone formula, plus what the teacher has to
   * look at.
   *
   * A formula entry is bare LaTeX (`CM.math.formulaNode` typesets exactly that
   * string), so no `$` is added and no delimiter is invented: the digits become
   * Persian where the argument is content, and the rest of the source stays the
   * characters the teacher wrote.
   */
  function normalizeFormula(latex, options) {
    const opts = options || {};
    const label = opts.label || 'فرمول مستقل';
    const source = String(latex == null ? '' : latex);
    if (!source.trim()) return { text: source, findings: [] };
    return { text: persianizeFormula(source), findings: formulaFindings(source, label) };
  }

  /*
   * What a student would still read as raw code: a math command the module
   * could not convert with certainty, a `$` left without its pair, and — in a
   * standalone formula — a delimiter it must not carry, an unbalanced brace, an
   * unpaired `\left` or environment, or a command missing its arguments. A
   * formula the render engine itself refuses (an unknown or unsupported
   * command, a construct it will not typeset) is reported the same way, for a
   * standalone formula and for one inside a sentence. All are
   * reported by `normalize`/`normalizeFormula` as findings; the approval gate
   * asks the same question about a draft it must not rewrite, so the rule lives
   * in one place.
   */
  const RAW_CODE = [
    'MATH_COMMAND_OUTSIDE_FORMULA',
    'MATH_DELIMITER_UNBALANCED',
    'MATH_DELIMITER_IN_FORMULA',
    'MATH_FORMULA_INCOMPLETE',
    'MATH_FORMULA_UNSUPPORTED',
    'MATH_LEFT_RIGHT_UNPAIRED',
    'MATH_ENVIRONMENT_UNPAIRED'
  ];

  /**
   * The findings that mean this string still shows raw code to a reader.
   *
   * It runs the same repair `normalize` runs, on a value it never returns, so a
   * caller that only wants the verdict cannot accidentally publish the repaired
   * text: a question either reads correctly or is held back until a teacher
   * fixes it. `options.formula` reads the value as one standalone formula
   * instead of a sentence that may contain formulas.
   */
  function rawCode(value, label, options) {
    const opts = options || {};
    const findings = opts.formula
      ? formulaFindings(value, label)
      : normalize(value, { label: label }).findings;
    return findings.filter((finding) => RAW_CODE.indexOf(finding.code) >= 0);
  }

  CM.cmqVisibleText = {
    toPersianDigits: toPersianDigits,
    persianizeNumbers: persianizeNumbers,
    persianizeFormula: persianizeFormula,
    normalizeFormula: normalizeFormula,
    formulaFindings: formulaFindings,
    normalize: normalize,
    rawCode: rawCode,
    symbols: SYMBOLS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.cmqVisibleText;
})(typeof window !== 'undefined' ? window : globalThis);
