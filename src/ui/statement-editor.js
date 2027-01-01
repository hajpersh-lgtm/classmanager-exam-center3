/*
 * Grouped true/false statement editor.
 *
 * One question may carry several statements, each with its own text, its own
 * درست/نادرست answer and its own mark (CMQ 3.0). This is the single editor the
 * question bank, the exam builder and the server-mode question form use, so a
 * teacher meets the same rows, the same 3–6 rule and the same mark rules
 * everywhere.
 *
 * The rules themselves are not written here: the count, the quarter marks and
 * the "marks add up to the question's mark" check come from the shared schema
 * (CM.schema.STATEMENT_LIMITS / statementIssues / rescaleStatements), which the
 * server and the offline grader read as well.
 *
 * Statement ids are kept for the rows that already exist: a statement keeps its
 * identity while its text, answer or mark is edited, so a stored student answer
 * or grading row still points at the same claim. A newly added statement gets a
 * new id.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  const ANSWER_OPTIONS = [
    { value: '', label: '— انتخاب نشده —' },
    { value: 'true', label: 'درست' },
    { value: 'false', label: 'نادرست' }
  ];

  function readPoints(value) {
    const number = Number(U.toLatinDigits(String(value == null ? '' : value)).replace(/٫/g, '.'));
    return Number.isFinite(number) && number > 0 ? number : null;
  }

  /**
   * Creates the editor. `statements` is the question's current list (possibly
   * empty), `points` is the question's own mark, and `onChange` is called after
   * every edit so the caller can refresh its own live totals.
   */
  function create(options) {
    const opts = options || {};
    const limits = S.STATEMENT_LIMITS;
    let rows = (Array.isArray(opts.statements) ? opts.statements : []).map((row) => ({
      id: row && row.id ? String(row.id) : '',
      text: row && row.text != null ? String(row.text) : '',
      correct: row && row.correct === true ? true : row && row.correct === false ? false : null,
      points: readPoints(row && row.points)
    }));
    let points = Number(opts.points) > 0 ? Number(opts.points) : 0;
    // In an exam the exam's own mark is authoritative, so a statement list that
    // does not add up to it is re-spread the moment the form opens. In the bank
    // the question's own marks are authoritative, so a mismatch is shown and
    // refused instead of being repaired behind the teacher's back.
    if (opts.alignToPoints && rows.length && points > 0) rows = S.rescaleStatements(rows, points);

    const rowsHost = h('div', { class: 'bank-options' });
    const statusHost = h('div');
    const addButton = D.button('افزودن گزاره', {
      variant: 'ghost',
      small: true,
      onclick: () => {
        if (rows.length >= limits.max) {
          D.toast('هر سؤال چندعبارتی حداکثر ' + U.faNum(limits.max) + ' گزاره دارد.', 'error');
          return;
        }
        // A new statement gets its id at the moment it is created, so the row
        // keeps one identity from the form to the saved question.
        rows.push({ id: S.newId('stmt'), text: '', correct: null, points: null });
        spread();
        render();
      }
    });
    const emptyHost = h('div');
    const el = h('div', { class: 'statement-editor' },
      emptyHost,
      rowsHost,
      h('div', { class: 'inline statement-editor-tools' }, addButton),
      statusHost
    );

    function touched() {
      if (typeof opts.onChange === 'function') opts.onChange(values());
    }

    /** Splits the question's mark over the statements that have no mark yet. */
    function spread() {
      const missing = rows.filter((row) => row.points == null);
      if (!missing.length || !(points > 0)) return;
      const known = rows.reduce((sum, row) => sum + (row.points || 0), 0);
      const share = U.roundTo(points - known, 2);
      if (!(share > 0)) return;
      const split = CM.scoring.evenSplit(share, missing.length);
      if (!split.ok) return;
      missing.forEach((row, index) => {
        row.points = split.points[index];
      });
    }

    function rowNode(row, index) {
      const text = D.input({ value: row.text, placeholder: 'متن گزارهٔ ' + U.faNum(index + 1) });
      text.addEventListener('input', () => {
        row.text = text.value;
        renderStatus();
        touched();
      });
      // A statement is a sentence a student reads, so it takes a formula the
      // same way the question's own text does — with the same keyboard.
      const math = CM.mathField && typeof CM.mathField.attach === 'function'
        ? CM.mathField.attach(text, { preview: false })
        : null;
      const textControl = math ? h('div', { class: 'math-field-host' }, text, math.el) : text;
      const answer = D.select(
        ANSWER_OPTIONS,
        row.correct === true ? 'true' : row.correct === false ? 'false' : ''
      );
      answer.setAttribute('aria-label', 'پاسخ گزارهٔ ' + U.faNum(index + 1));
      answer.addEventListener('change', () => {
        row.correct = answer.value === '' ? null : answer.value === 'true';
        renderStatus();
        touched();
      });
      const mark = D.input({
        type: 'number',
        min: '0.25',
        max: '100',
        step: '0.25',
        dir: 'ltr',
        value: row.points == null ? '' : String(row.points)
      });
      mark.setAttribute('aria-label', 'بارم گزارهٔ ' + U.faNum(index + 1));
      mark.addEventListener('input', () => {
        row.points = readPoints(mark.value);
        renderStatus();
        touched();
      });
      const remove = D.iconButton('trash', 'حذف گزارهٔ ' + U.faNum(index + 1), () => {
        rows = rows.filter((entry) => entry !== row);
        render();
      });
      remove.disabled = rows.length <= 1;
      return h(
        'div',
        { class: 'bank-option statement-row' },
        h('span', { class: 'bank-option-index', text: U.faNum(index + 1) + '.' }),
        h('div', { class: 'statement-row-fields' },
          h('div', { class: 'form-grid' },
            D.field('متن گزاره *', textControl),
            D.field('پاسخ *', answer),
            D.field('بارم *', mark)
          )
        ),
        remove
      );
    }

    function renderStatus() {
      statusHost.textContent = '';
      if (!rows.length) return;
      const issues = S.statementIssues(rows, points);
      const sum = U.roundTo(rows.reduce((total, row) => total + (row.points || 0), 0), 2);
      statusHost.appendChild(
        D.notice(
          'جمع بارم گزاره‌ها: ' + U.faNum(sum) + ' از ' + U.faNum(points) + ' نمرهٔ سؤال.',
          issues.length ? 'warn' : 'info'
        )
      );
      if (sum !== points && points > 0 && rows.length) {
        statusHost.appendChild(
          D.button('توزیع بارم سؤال روی گزاره‌ها', {
            variant: 'ghost',
            small: true,
            onclick: () => {
              rows = S.rescaleStatements(rows, points);
              render();
            }
          })
        );
      }
      issues.slice(0, 3).forEach((message) => statusHost.appendChild(D.notice(message, 'error')));
    }

    function render() {
      rowsHost.textContent = '';
      emptyHost.textContent = '';
      addButton.disabled = rows.length >= limits.max;
      if (!rows.length) {
        emptyHost.appendChild(
          D.notice(
            'این سؤال یک گزارهٔ تکی دارد. برای تبدیل آن به سؤال چندعبارتی (' + U.faNum(limits.min) + ' تا ' +
              U.faNum(limits.max) + ' گزاره با پاسخ و بارم جداگانه) گزاره‌ها را بسازید.',
            'info'
          )
        );
        emptyHost.appendChild(
          D.button('ساخت سؤال چندعبارتی', {
            variant: 'ghost',
            small: true,
            onclick: () => {
              rows = [];
              for (let index = 0; index < limits.min; index += 1) {
                rows.push({ id: S.newId('stmt'), text: '', correct: null, points: null });
              }
              spread();
              render();
              touched();
            }
          })
        );
      }
      rows.forEach((row, index) => rowsHost.appendChild(rowNode(row, index)));
      renderStatus();
    }

    /** The statements as the form saves them; empty for a single-claim question. */
    function values() {
      return rows.map((row) => ({
        id: row.id || undefined,
        text: row.text.trim(),
        correct: row.correct,
        points: row.points
      }));
    }

    /**
     * The question's mark changed (the teacher edited it, or the exam states its
     * own): the statements are re-spread over the new mark so they always add up
     * to it, which is what both grading engines read.
     */
    function setPoints(next) {
      const value = Number(next);
      points = Number.isFinite(value) && value > 0 ? value : 0;
      if (rows.length && points > 0) {
        rows = S.rescaleStatements(rows, points);
        render();
        touched();
        return;
      }
      renderStatus();
    }

    function setStatements(list) {
      rows = (Array.isArray(list) ? list : []).map((row) => ({
        id: row && row.id ? String(row.id) : '',
        text: row && row.text != null ? String(row.text) : '',
        correct: row && row.correct === true ? true : row && row.correct === false ? false : null,
        points: readPoints(row && row.points)
      }));
      spread();
      render();
    }

    render();

    return {
      el: el,
      values: values,
      count: () => rows.length,
      isEmpty: () => rows.length === 0,
      setPoints: setPoints,
      setStatements: setStatements,
      refresh: renderStatus
    };
  }

  CM.statementEditor = { create: create };
})(typeof window !== 'undefined' ? window : globalThis);
