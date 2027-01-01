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
   * Commands whose arguments are dimensions, lengths or an environment name
   * rather than a value the reader sees. Only their
   * *arguments* keep Latin digits: KaTeX rejects `\hspace{۲mm}`, and the
   * formula would then fall back to its raw source — the exact defect this
   * module removes. The rest of the formula is ordinary mathematics, so the
   * body of a `cases`, `aligned` or `array` environment keeps Persian digits
   * like every other number.
   */
  const ASCII_ARGUMENT_COMMANDS = {
    hspace: true,
    vspace: true,
    kern: true,
    mkern: true,
    mskip: true,
    hskip: true,
    rule: true,
    raisebox: true,
    scalebox: true,
    resizebox: true,
    fontsize: true,
    setlength: true,
    begin: true,
    end: true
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

  /**
   * A formula with Persian digits, except inside the arguments of a command
   * that needs a Latin dimension or an environment name to compile at all.
   *
   * The scan is per token, not per formula: `\begin{cases} x=1 \\ y=2
   * \end{cases}` protects only the two environment names and converts every
   * number in the body, while `\hspace{2mm}` protects only its own argument.
   * Nothing is moved or reordered — the string keeps its characters and its
   * left-to-right order and only the glyphs of the digits change.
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
      if (!Object.prototype.hasOwnProperty.call(ASCII_ARGUMENT_COMMANDS, match[1])) {
        out += text.slice(index, after);
        index = after;
        continue;
      }
      const args = braceGroups(text, after);
      const stop = args.groups.length ? args.end : after;
      out += text.slice(index, stop);
      index = stop;
    }
    return out;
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
      let depth = 0;
      let close = -1;
      for (let i = cursor; i < text.length; i += 1) {
        const ch = text.charAt(i);
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            close = i;
            break;
          }
        }
      }
      if (close < 0 || close - cursor > MAX_ARGUMENT_LENGTH) break;
      groups.push(text.slice(cursor, close + 1));
      cursor = close + 1;
      end = cursor;
    }
    return { groups: groups, end: groups.length ? end : from };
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
      return delimit(segment, latex);
    });

    return { text: parts.join(''), findings: findings };
  }

  /*
   * What a student would still read as raw code: a math command the module
   * could not convert with certainty, and a `$` left without its pair. Both are
   * reported by `normalize` as findings; the approval gate asks the same
   * question about a draft it must not rewrite, so the rule lives in one place.
   */
  const RAW_CODE = ['MATH_COMMAND_OUTSIDE_FORMULA', 'MATH_DELIMITER_UNBALANCED'];

  /**
   * The findings that mean this string still shows raw code to a reader.
   *
   * It runs the same repair `normalize` runs, on a value it never returns, so a
   * caller that only wants the verdict cannot accidentally publish the repaired
   * text: a question either reads correctly or is held back until a teacher
   * fixes it.
   */
  function rawCode(value, label) {
    return normalize(value, { label: label }).findings.filter((finding) => RAW_CODE.indexOf(finding.code) >= 0);
  }

  CM.cmqVisibleText = {
    toPersianDigits: toPersianDigits,
    persianizeNumbers: persianizeNumbers,
    persianizeFormula: persianizeFormula,
    normalize: normalize,
    rawCode: rawCode,
    symbols: SYMBOLS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.cmqVisibleText;
})(typeof window !== 'undefined' ? window : globalThis);
