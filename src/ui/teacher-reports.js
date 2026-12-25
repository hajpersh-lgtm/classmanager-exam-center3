/*
 * Teacher workspace: reports, analytics and manual grading.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  function answerDisplay(question, answer) {
    return CM.Service.displayAnswerText(question, answer);
  }

  /**
   * A card the teacher still has to decide: a near answer the grader flagged for
   * review, or a manual answer with no mark yet.
   */
  function needsTeacherLook(answer) {
    return answer.needsReview === true || (answer.requiresManual === true && answer.teacherScore == null);
  }

  /**
   * What a score box starts with: the teacher's own mark, else the partial mark
   * suggested for a near answer, else the automatic mark. The box stays
   * editable and the value it holds when the sheet is saved is the final mark.
   */
  function prefillScore(row) {
    if (!row) return '';
    if (row.teacherScore != null) return String(row.teacherScore);
    if (row.suggestedScore != null) return String(row.suggestedScore);
    const auto = row.autoEarned != null ? row.autoEarned : row.earned;
    // A legacy mark that is not a whole quarter cannot be saved as it stands, so
    // it stays out of the box instead of blocking the teacher's save.
    return auto == null || !CM.scoring.isQuarter(auto) ? '' : String(auto);
  }

  function openGrading(submissionId, onDone) {
    let submission;
    try {
      submission = CM.Service.getSubmission(submissionId);
    } catch (err) {
      D.toast(err.message, 'error');
      return;
    }
    const questions = (submission.examSnapshot && submission.examSnapshot.questions) || [];
    const errorHost = h('div');
    const inputs = [];
    const questionHost = h('div');
    const summaryHost = h('div');
    const feedback = D.textarea({ value: submission.feedback || '', rows: 3, placeholder: 'بازخورد کلی برای دانش‌آموز…' });

    // The mark a row currently carries: what the teacher typed, or the mark the
    // sheet already holds. A grouped question sums its statements.
    function rowEarned(answer, index) {
      const rows = inputs.filter((item) => item.index === index);
      if (!rows.length) return Number(answer.teacherScore != null ? answer.teacherScore : answer.earned) || 0;
      if (rows[0].statementId) {
        return U.sum(rows, (item) => {
          const raw = item.input.value.trim();
          return raw === '' ? Number(item.autoEarned) || 0 : Number(raw) || 0;
        });
      }
      const raw = rows[0].input.value.trim();
      return raw === '' ? Number(answer.autoEarned != null ? answer.autoEarned : answer.earned) || 0 : Number(raw) || 0;
    }

    function manualTotals() {
      let earned = 0;
      let pending = 0;
      submission.answers.forEach((answer, index) => {
        earned += rowEarned(answer, index);
        if (answer.requiresManual && answer.teacherScore == null) {
          const row = inputs.find((item) => item.index === index);
          if (!row || row.input.value.trim() === '') pending += 1;
        }
      });
      return { earned: U.roundTo(earned, 2), pending: pending };
    }

    function renderSummary() {
      const manual = manualTotals();
      const total = U.sum(submission.answers, (a) => Number(a.points) || 0);
      const earned = manual.earned;
      summaryHost.textContent = '';
      summaryHost.appendChild(h('div', { class: 'summary-box' },
        h('div', { class: 'summary-metrics' },
          h('div', null, h('small', { text: 'نمره فعلی' }), h('b', { text: U.faNum(earned) + ' از ' + U.faNum(total) })),
          h('div', null, h('small', { text: 'سؤال بدون نمره' }), h('b', { text: U.faNum(manual.pending) })),
          h('div', null, h('small', { text: 'باقی‌مانده' }), h('b', { text: U.faNum(U.roundTo(total - earned, 2)) }))
        )
      ));
    }

    submission.answers.forEach((answer, index) => {
      const question = questions.find((q) => q.id === answer.questionId) || null;
      const auto = answer.autoEarned != null ? answer.autoEarned : answer.earned;
      // The three marks stay apart: the question's own mark, the machine's mark
      // and the mark this answer will actually carry.
      const finalBadge = D.badge('نمرهٔ نهایی: —', 'green');
      const marks = h('div', { class: 'grade-marks' },
        D.badge('بارم سؤال: ' + U.faNum(answer.points), 'violet'),
        D.badge('نمرهٔ خودکار: ' + U.faNum(auto), 'gray'),
        finalBadge
      );
      let updateMarks = () => {};
      const card = h('div', { class: 'grade-card' + (needsTeacherLook(answer) ? ' is-review' : '') },
        h('h4', { text: U.faNum(index + 1) + '. ' + answer.questionText + '  (' + U.faNum(answer.points) + ' نمره)' }),
        marks,
        D.formulas(question),
        h('div', { class: 'grade-answer' }, h('span', { class: 'small muted', text: 'پاسخ دانش‌آموز: ' }), answerDisplay(question, answer.answer))
      );
      if (question) {
        const key = CM.Service.displayCorrectAnswer(question);
        if (key) card.appendChild(h('div', { class: 'answer-key', text: 'پاسخ صحیح: ' + key }));
      }
      const controls = h('div', { class: 'grade-controls' });
      const statements = Array.isArray(answer.statements) ? answer.statements : [];
      if (statements.length) {
        // A grouped true/false question is adjusted statement by statement; the
        // question's own mark is the sum of them.
        const rows = [];
        statements.forEach((statement) => {
          const statementAuto = statement.autoEarned != null ? statement.autoEarned : statement.earned;
          const input = D.input({
            type: 'number',
            min: '0',
            max: String(statement.points),
            step: '0.25',
            value: prefillScore(statement),
            dir: 'ltr',
            placeholder: '۰ تا ' + U.faNum(statement.points)
          });
          input.addEventListener('input', () => {
            renderSummary();
            updateMarks();
          });
          rows.push({ input: input, autoEarned: statementAuto });
          inputs.push({
            index: index,
            input: input,
            max: Number(statement.points),
            answer: answer,
            statementId: statement.id,
            autoEarned: statementAuto
          });
          controls.appendChild(h('div', { class: 'field-row' },
            h('span', { text: statement.text }),
            h('span', { class: 'grade-status', text: 'نمرهٔ خودکار: ' + U.faNum(statementAuto) }),
            input
          ));
        });
        updateMarks = () => {
          const total = U.sum(rows, (item) => {
            const raw = item.input.value.trim();
            return raw === '' ? Number(item.autoEarned) || 0 : Number(raw) || 0;
          });
          finalBadge.textContent = 'نمرهٔ نهایی: ' + U.faNum(U.roundTo(total, 2));
        };
      } else {
        if (answer.requiresManual && answer.teacherScore == null) controls.appendChild(D.badge('در انتظار نمره دستی', 'orange'));
        if (answer.needsReview === true) {
          controls.appendChild(D.badge(answer.reviewReason || 'پاسخ نزدیک به پاسخ صحیح', 'orange'));
        }
        const scoreInput = D.input({
          type: 'number',
          min: '0',
          max: String(answer.points),
          step: '0.25',
          value: prefillScore(answer),
          dir: 'ltr',
          placeholder: '۰ تا ' + U.faNum(answer.points)
        });
        scoreInput.setAttribute('aria-label', 'نمره سؤال ' + U.faNum(index + 1));
        updateMarks = () => {
          const raw = scoreInput.value.trim();
          finalBadge.textContent = 'نمرهٔ نهایی: ' + U.faNum(raw === '' ? auto : Number(raw) || 0);
        };
        scoreInput.addEventListener('input', () => {
          renderSummary();
          updateMarks();
        });
        inputs.push({ index: index, input: scoreInput, max: Number(answer.points), answer: answer, autoEarned: auto });
        if (!answer.requiresManual) {
          const tone = answer.isCorrect === true ? 'green' : answer.isCorrect === false ? 'red' : 'gray';
          controls.appendChild(D.badge(answer.isCorrect === true ? 'پاسخ صحیح' : answer.isCorrect === false ? 'پاسخ نادرست' : 'بدون پاسخ', tone));
        }
        controls.appendChild(D.field('نمرهٔ نهایی', scoreInput,
          'بارم سؤال ' + U.faNum(answer.points) + ' — نمرهٔ خودکار ' + U.faNum(auto) +
          ' — بین صفر و ' + U.faNum(answer.points) + ' و مضربی از ۰٫۲۵'));
      }
      updateMarks();
      card.appendChild(controls);
      questionHost.appendChild(card);
    });

    function collectScores() {
      const scores = {};
      for (let i = 0; i < inputs.length; i += 1) {
        const item = inputs[i];
        const raw = item.input.value.trim();
        if (raw === '') {
          if (item.statementId) {
            // An emptied statement clears its adjustment instead of zeroing it.
            const bucket = scores[item.index] && typeof scores[item.index] === 'object'
              ? scores[item.index]
              : { statements: {} };
            bucket.statements[item.statementId] = '';
            scores[item.index] = bucket;
          } else {
            scores[item.index] = null;
          }
          continue;
        }
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > item.max) {
          item.input.setAttribute('aria-invalid', 'true');
          item.input.focus();
          throw new Error('نمره سؤال ' + U.faNum(item.index + 1) + ' باید بین صفر و ' + U.faNum(item.max) + ' باشد.');
        }
        if (!CM.scoring.isQuarter(value)) {
          item.input.setAttribute('aria-invalid', 'true');
          item.input.focus();
          throw new Error(CM.scoring.QUARTER_MESSAGE);
        }
        item.input.removeAttribute('aria-invalid');
        if (item.statementId) {
          const bucket = scores[item.index] && typeof scores[item.index] === 'object'
            ? scores[item.index]
            : { statements: {} };
          bucket.statements[item.statementId] = value;
          scores[item.index] = bucket;
        } else {
          scores[item.index] = value;
        }
      }
      return scores;
    }

    function save(finalize) {
      errorHost.textContent = '';
      try {
        const scores = collectScores();
        CM.Service.gradeSubmission(submission.id, { scores: scores, feedback: feedback.value, finalize: finalize });
        D.toast(finalize ? 'تصحیح نهایی ذخیره شد.' : 'نمره‌های واردشده ذخیره شد.');
        m.close();
        if (onDone) onDone();
      } catch (err) {
        errorHost.textContent = '';
        errorHost.appendChild(D.notice(err.message || 'ذخیره تصحیح انجام نشد.', 'error'));
      }
    }

    const footer = [
      D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
      D.button('ذخیره پیشرفت', { variant: 'secondary', onclick: () => save(false) }),
      D.button('نهایی کردن تصحیح', { variant: 'success', icon: 'check', onclick: () => save(true) })
    ];
    if (submission.status === 'graded') {
      footer.push(D.button('بازگشایی برای ویرایش', { variant: 'ghost', onclick: () => {
        try {
          CM.Service.reopenSubmission(submission.id);
          m.close();
          D.toast('پاسخ‌برگ برای ویرایش بازگشایی شد.');
          if (onDone) onDone();
        } catch (err) {
          D.toast(err.message, 'error');
        }
      } }));
    }
    const m = D.modal({
      title: 'تصحیح: ' + submission.examTitle,
      subtitle: submission.studentName + ' · ' + U.formatDateTime(submission.submittedAt),
      wide: true,
      footer: footer
    });
    D.append(m.body, [
      errorHost,
      D.notice('نمره خودکار سؤال‌های بسته محاسبه شده است. سؤال‌های تشریحی (و هر سؤالی که پاسخ خودکار ندارد) نیازمند نمره دستی هستند. ذخیره پیشرفت هرگز پاسخ‌برگ را نهایی نمی‌کند؛ تا وقتی همه نمره‌های دستی ثبت نشوند، پاسخ‌برگ «در انتظار تصحیح» می‌ماند.', 'info'),
      summaryHost,
      questionHost,
      D.field('بازخورد معلم', feedback)
    ]);
    renderSummary();
  }

  CM.views.reports = {
    openGrading: openGrading,
    render(container) {
      const initial = CM.uiState.reports || {};
      CM.uiState.reports = null;
      const filters = {
        examId: initial.examId || '',
        classId: initial.classId || '',
        studentId: '',
        subject: '',
        from: '',
        to: '',
        gradingStatus: ''
      };
      const exams = CM.Service.listExams({});
      const classes = CM.Service.listClasses();
      const students = CM.Service.listStudents({});
      const subjects = U.uniqueBy(exams.map((e) => e.subject).filter(Boolean), (x) => x);

      container.appendChild(D.pageHead(
        'نتایج و تصحیح',
        'عملکرد آزمون‌ها را بررسی کنید، سؤال‌های تشریحی را نمره بدهید و خروجی CSV بگیرید.',
        [
          D.button('خروجی CSV', { icon: 'download', onclick: () => {
            const report = CM.Service.buildReport(filters);
            if (!report.rows.length) {
              D.toast('برای این فیلترها پاسخ‌برگی وجود ندارد.', 'error');
              return;
            }
            D.downloadFile('xdars-results.csv', CM.Service.reportCsv(filters), 'text/csv');
            D.toast('گزارش CSV آماده شد.');
          } }),
          D.button('تخصیص‌ها', { variant: 'secondary', icon: 'assignment', onclick: () => CM.shell.navigate('assignments') })
        ]
      ));

      const examSelect = D.select([{ value: '', label: 'همه آزمون‌ها' }].concat(exams.map((e) => ({ value: e.id, label: e.title }))), filters.examId);
      const classSelect = D.select([{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((c) => ({ value: c.id, label: c.name }))), filters.classId);
      const studentSelect = D.select([{ value: '', label: 'همه دانش‌آموزان' }].concat(students.map((s) => ({ value: s.id, label: s.fullName + ' · ' + s.studentCode }))), '');
      const subjectSelect = D.select([{ value: '', label: 'همه درس‌ها' }].concat(subjects.map((s) => ({ value: s, label: s }))), '');
      const fromPicker = CM.datepicker.create({
        dateOnly: true,
        ariaLabel: 'از تاریخ',
        placeholder: 'از تاریخ',
        onChange: () => {
          filters.from = fromPicker.getValue();
          renderReport();
        }
      });
      const toPicker = CM.datepicker.create({
        dateOnly: true,
        ariaLabel: 'تا تاریخ',
        placeholder: 'تا تاریخ',
        onChange: () => {
          filters.to = toPicker.getValue();
          renderReport();
        }
      });
      const statusSelect = D.select([{ value: '', label: 'همه وضعیت‌ها' }, { value: 'pending', label: 'در انتظار تصحیح' }, { value: 'graded', label: 'تصحیح‌شده' }], '');
      const filterRow = h('div', { class: 'filters' }, examSelect, classSelect, studentSelect, subjectSelect, fromPicker.el, toPicker.el, statusSelect);
      container.appendChild(filterRow);

      const statsHost = h('div');
      const participationHost = h('div');
      const tableHost = h('div');
      const questionHost = h('div');
      const tableCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'پاسخ‌برگ‌ها' }), h('span', { class: 'muted small', id: 'report-count' })),
        tableHost
      );
      const questionCard = h('div', { class: 'card', style: { display: 'none' } },
        h('div', { class: 'card-head' }, h('h3', { text: 'عملکرد سؤال‌ها' }), h('span', { class: 'muted small', text: 'بر اساس پاسخ‌برگ‌های فیلترشده' })),
        questionHost
      );
      container.appendChild(statsHost);
      container.appendChild(participationHost);
      container.appendChild(tableCard);
      container.appendChild(questionCard);

      function renderReport() {
        const report = CM.Service.buildReport(filters);
        const summary = report.summary;
        statsHost.textContent = '';
        statsHost.appendChild(h('div', { class: 'stats-grid' },
          D.statCard('پاسخ‌برگ‌ها', U.faNum(summary.submissions), 'در بازه فیلترشده', 'reports', 'blue'),
          D.statCard('در انتظار تصحیح', U.faNum(summary.pending), 'نیازمند نمره دستی', 'clock', 'orange'),
          D.statCard('تصحیح‌شده', U.faNum(summary.graded), 'آماده گزارش نهایی', 'check', 'green'),
          D.statCard('میانگین درصد', summary.average == null ? '—' : U.faNum(summary.average) + '٪', summary.graded ? 'فقط پاسخ‌برگ‌های نهایی' : 'بدون پاسخ‌برگ تصحیح‌شده', 'chart', 'violet')
        ));

        participationHost.textContent = '';
        if (report.participation) {
          participationHost.appendChild(h('div', { class: 'card' },
            h('div', { class: 'card-head' }, h('h3', { text: 'مشارکت در آزمون' }), D.badge(U.faNum(report.participation.percent) + '٪', 'violet')),
            h('div', { class: 'progress' }, h('span', { style: { width: Math.min(100, report.participation.percent) + '%' } })),
            h('p', { class: 'small muted', style: { marginTop: '8px' }, text: U.faNum(report.participation.submitted) + ' از ' + U.faNum(report.participation.eligible) + ' دانش‌آموز واجد شرایط پاسخ داده‌اند.' })
          ));
        }

        document.getElementById('report-count').textContent = U.faNum(report.rows.length) + ' مورد';
        tableHost.textContent = '';
        const rows = report.rows.map((row) => [
          h('div', null, h('span', { class: 'row-title', text: row.studentName }), h('span', { class: 'sub', text: row.studentCode || '—' })),
          h('div', null, h('span', { text: row.examTitle }), h('span', { class: 'sub', text: row.className + (row.subject ? ' · ' + row.subject : '') })),
          h('span', { class: 'mono', text: row.percentage == null ? '—' : U.faNum(row.percentage) + '٪' }),
          h('span', { class: 'mono', text: U.faNum(row.earned) + ' / ' + U.faNum(row.total) }),
          row.manualPending ? D.badge('در انتظار تصحیح', 'orange') : D.badge('تصحیح‌شده', 'green'),
          h('span', { class: 'small', text: U.formatDateTime(row.submittedAt) }),
          h('div', { class: 'btn-row' },
            D.button(row.manualPending ? 'تصحیح' : 'مشاهده / ویرایش', { variant: row.manualPending ? 'primary' : 'ghost', small: true, onclick: () => openGrading(row.id, renderReport) })
          )
        ]);
        tableHost.appendChild(D.dataTable(['دانش‌آموز', 'آزمون / کلاس', 'درصد', 'نمره', 'وضعیت', 'تاریخ', 'عملیات'], rows, {
          empty: D.emptyState(
            'پاسخ‌برگی با این فیلترها پیدا نشد',
            summary.submissions ? 'فیلترها را تغییر دهید.' : 'پس از تخصیص آزمون و شرکت دانش‌آموزان، نتایج اینجا نمایش داده می‌شود.',
            D.button('رفتن به تخصیص‌ها', { small: true, onclick: () => CM.shell.navigate('assignments') })
          )
        }));

        questionCard.style.display = filters.examId ? '' : 'none';
        questionHost.textContent = '';
        if (filters.examId) {
          if (!report.questionStats.length) {
            questionHost.appendChild(D.emptyState('آماری برای سؤال‌ها نیست', 'برای این آزمون پاسخ‌برگی ثبت نشده است.'));
          } else {
            const qRows = report.questionStats.map((q) => [
              h('div', null, h('span', { class: 'row-title', text: U.faNum(q.order + 1) + '. ' + q.text.slice(0, 70) }), h('span', { class: 'sub', text: (S.QUESTION_TYPES[q.type] || {}).label || q.type })),
              h('span', { class: 'mono', text: U.faNum(q.answers) }),
              h('span', { class: 'mono', text: q.correctRate == null ? '—' : U.faNum(q.correctRate) + '٪' }),
              h('span', { class: 'mono', text: q.averageEarned == null ? '—' : U.faNum(q.averageEarned) + ' / ' + U.faNum(q.points) }),
              // A grouped true/false question is marked statement by statement:
              // the class's answer rate and average mark for each statement, so
              // the report names the statement the class got wrong.
              h('div', { class: 'small' }, (q.statements || []).length
                ? q.statements.map((statement, sIndex) => h('div', {
                  class: 'sub',
                  text: U.faNum(sIndex + 1) + '. ' + (statement.text || '').slice(0, 36) + ' — ' +
                    (statement.correctRate == null ? 'بدون پاسخ' : U.faNum(statement.correctRate) + '٪ درست') + ' · ' +
                    U.faNum(statement.averageEarned == null ? 0 : statement.averageEarned) + ' / ' + U.faNum(statement.points)
                }))
                : h('span', { class: 'muted', text: '—' })),
              q.pendingManual ? D.badge(U.faNum(q.pendingManual) + ' در انتظار', 'orange') : D.badge('کامل', 'green')
            ]);
            questionHost.appendChild(D.dataTable(['سؤال', 'پاسخ', 'درصد صحیح', 'میانگین نمره', 'گزاره‌ها', 'تصحیح دستی'], qRows));
          }
        }
      }

      [
        [examSelect, 'examId'],
        [classSelect, 'classId'],
        [studentSelect, 'studentId'],
        [subjectSelect, 'subject'],
        [statusSelect, 'gradingStatus']
      ].forEach(([el, key]) => {
        el.addEventListener('change', () => {
          filters[key] = el.value;
          renderReport();
        });
      });
      renderReport();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
