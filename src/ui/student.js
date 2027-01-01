/*
 * Student portal and examination runner. This surface is deliberately separate
 * from the teacher workspace and never renders teacher controls.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  /*
   * Offline grading is not secure: the frozen attempt snapshot lives in this
   * browser's localStorage together with the answer key it needs, so anyone
   * with DevTools can read it. The student is told this before an attempt
   * starts; the warning names the graded question types rather than one of
   * them, so it never implies that only matching items are affected.
   */
  const OFFLINE_ANSWER_KEY_WARNING =
    'در نسخهٔ آفلاین، پاسخنامهٔ آزمون همراه با کلید سؤالات نمره‌دار (چندگزینه‌ای، درست/نادرست، تطبیق و پاسخ کوتاه) '
    + 'داخل همین مرورگر ذخیره می‌شود و با ابزارهای توسعه‌دهندهٔ مرورگر (DevTools) قابل مشاهده است. '
    + 'این آزمون برای تمرین و ارزیابی کلاسی است، نه آزمون امن.';

  /** Asks before an offline attempt starts. Resolves true to start, false to cancel. */
  function confirmOfflineExamWarning() {
    return D.confirmDialog({
      title: 'پیش از شروع آزمون',
      message: OFFLINE_ANSWER_KEY_WARNING,
      confirmText: 'می‌پذیرم و شروع می‌کنم',
      cancelText: 'انصراف'
    });
  }

  /**
   * The explanation a student's result may show. An extractor's own note about
   * how it built the question (a conversion, where the answer was taken from)
   * is review material, never feedback; it fails closed when the shared CMQ
   * module is not loaded.
   */
  function answerExplanation(answer) {
    if (!answer || !answer.explanation) return '';
    return CM.CMQ && typeof CM.CMQ.releaseableExplanation === 'function'
      ? CM.CMQ.releaseableExplanation(answer)
      : '';
  }

  /**
   * A value of the result sheet as the student reads it.
   *
   * The answer sheet carries formulas like every other surface — «عدد بعدی»,
   * a fraction, a calculation — so its text goes through the same renderer the
   * question does instead of being printed with its delimiters. A value that is
   * not a string (a list of accepted answers, a pair) is printed as it is.
   */
  function resultMathText(value, props) {
    if (typeof value !== 'string') return h('span', { text: String(value == null ? '' : value) });
    return D.mathText(value, Object.assign({ tag: 'span', class: 'math-text' }, props || {}));
  }

  function currentStudent() {
    const id = CM.auth.getStudentId();
    if (!id) return null;
    const student = CM.Service.listStudents({}).find((s) => s.id === id) || null;
    if (!student) {
      CM.auth.setStudent(null);
      return null;
    }
    return student;
  }

  function studentTop(options) {
    const opts = options || {};
    return h('header', { class: 'student-top' },
      h('div', { class: 'student-brand' },
        D.logo('student-logo on-dark', 32)
      ),
      h('div', { class: 'student-top-actions' },
        opts.name ? h('span', { class: 'tiny', style: { background: 'rgba(255,255,255,.16)', padding: '5px 10px', borderRadius: '20px' }, text: opts.name }) : null,
        opts.action || null
      )
    );
  }

  function renderSignIn(container) {
    container.textContent = '';
    const shell = h('div', { class: 'student-shell' });
    shell.appendChild(studentTop({
      action: D.button('بازگشت به فضای معلم', { variant: 'ghost', small: true, icon: 'arrowRight', onclick: () => CM.shell.navigate('dashboard') })
    }));
    const code = D.input({ placeholder: 'مثلاً S-0001', dir: 'ltr', autocomplete: 'username', 'aria-label': 'کد دانش‌آموزی' });
    const pin = D.input({ type: 'password', placeholder: 'در صورت داشتن رمز', dir: 'ltr', autocomplete: 'current-password', 'aria-label': 'رمز دانش‌آموزی' });
    const errorHost = h('div');
    const submit = D.button('ورود به پنل', { icon: 'arrowLeft', onclick: () => doSignIn() });
    async function doSignIn() {
      errorHost.textContent = '';
      if (!code.value.trim()) {
        errorHost.appendChild(D.notice('کد دانش‌آموزی را وارد کنید.', 'error'));
        code.focus();
        return;
      }
      try {
        D.setBusy(submit, true);
        await CM.Service.signInStudent(code.value.trim(), pin.value);
        D.toast('خوش آمدید!');
        CM.shell.render();
      } catch (err) {
        D.setBusy(submit, false);
        errorHost.appendChild(D.notice(err.message || 'ورود انجام نشد.', 'error'));
      }
    }
    [code, pin].forEach((el) => el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        doSignIn();
      }
    }));
    const card = h('div', { class: 'signin-card' },
      h('div', { class: 'signin-badge' }, D.icon('student', 26)),
      h('h2', { text: 'سلام! آماده‌ای؟' }),
      h('p', { text: 'برای دیدن آزمون‌های کلاس، کد دانش‌آموزی‌ات را وارد کن. این کد را معلم به تو داده است.' }),
      errorHost,
      D.field('کد دانش‌آموزی *', code),
      D.field('رمز (اختیاری)', pin, 'اگر معلم برایت رمز تعیین کرده است، آن را وارد کن.'),
      h('div', { class: 'form-actions' }, submit),
      h('p', { class: 'tiny muted', style: { marginTop: '14px', lineHeight: '1.9' }, text: 'این پنل آفلاین روی همین دستگاه کار می‌کند. ورود با کد ملی و رمز، دعوت معلمان و فضای کاری چندمعلمی فقط در نسخه متصل به سرور فعال است.' })
    );
    shell.appendChild(h('div', { class: 'signin-wrap' }, card));
    container.appendChild(shell);
  }

  function availabilityBadge(item) {
    // An admitted attempt keeps running after the admission deadline; the card
    // must offer resume instead of looking closed.
    if (item.attempt) return D.badge('در حال اجرا', 'green');
    if (item.availability === 'upcoming') return D.badge('به‌زودی', 'violet');
    if (item.availability === 'expired') return D.badge('پایان یافته', 'gray');
    return D.badge('آماده شرکت', 'green');
  }

  function resultBadge(submission) {
    if (!submission) return null;
    if (submission.manualPending) return D.badge('در انتظار تصحیح', 'orange');
    return D.badge('نتیجه ثبت شده', 'green');
  }

  function openResultDetail(resultId, student) {
    let detail;
    try {
      detail = CM.Service.getStudentSubmissionDetail(resultId, student.id);
    } catch (err) {
      D.toast(err.message, 'error');
      return;
    }
    const m = D.modal({
      title: detail.locked ? 'نتیجه هنوز منتشر نشده' : 'نتیجه: ' + detail.examTitle,
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    if (detail.locked) {
      D.append(m.body, [
        D.notice('پاسخ‌های شما ثبت شده است. نتیجه این آزمون پس از تصحیح کامل توسط معلم نمایش داده می‌شود.', 'info')
      ]);
      return;
    }
    D.append(m.body, [
      h('div', { class: 'result-screen', style: { margin: '0 0 16px', padding: '18px', boxShadow: 'none' } },
        h('span', { class: 'result-big', text: U.faNum(detail.earned) + ' / ' + U.faNum(detail.total) }),
        h('p', { text: detail.manualPending ? 'سؤال‌های تشریحی هنوز در انتظار تصحیح هستند؛ نمره نهایی تغییر می‌کند.' : 'نمره نهایی این آزمون ثبت شده است.' }),
        detail.feedback ? D.notice('بازخورد معلم: ' + detail.feedback, 'info') : null
      ),
      ...detail.answers.map((answer, index) => h('div', { class: 'question-preview' },
        D.mathText(U.faNum(index + 1) + '. ' + answer.questionText + ' (' + U.faNum(answer.points) + ' نمره)', { tag: 'h4', class: 'math-text' }),
        D.formulas(answer),
        h('div', { class: 'small' }, h('b', { text: 'پاسخ شما: ' }), resultMathText(answer.answer)),
        h('div', { class: 'small muted', style: { marginTop: '4px' } }, h('b', { text: 'پاسخ صحیح: ' }), resultMathText(answer.correctAnswer || '—')),
        h('div', { class: 'inline', style: { marginTop: '6px' } },
          D.badge(answer.isCorrect === true ? 'صحیح' : answer.isCorrect === false ? 'نادرست' : 'تصحیح دستی', answer.isCorrect === true ? 'green' : answer.isCorrect === false ? 'red' : 'gray'),
          h('span', { class: 'small muted', text: U.faNum(answer.earned) + ' از ' + U.faNum(answer.points) + ' نمره' })
        ),
        // A grouped true/false question is marked statement by statement, so
        // the result names each statement with its own verdict and mark.
        (answer.statements || []).length
          ? h('div', { class: 'result-statements' },
            ...answer.statements.map((statement, sIndex) => h('div', { class: 'result-statement' },
              D.mathText(U.faNum(sIndex + 1) + '. ' + (statement.text || ''), { class: 'math-text' }),
              h('div', { class: 'inline' },
                D.badge('پاسخ شما: ' + (statement.answer === true ? 'درست' : statement.answer === false ? 'نادرست' : 'بدون پاسخ'), statement.answer == null ? 'gray' : 'violet'),
                // A blank statement has no verdict: «نادرست» would read as a
                // wrong answer when the student simply left it empty.
                D.badge('وضعیت: ' + (statement.answer == null ? 'بدون داوری' : statement.isCorrect === true ? 'درست' : 'نادرست'), statement.answer == null ? 'gray' : statement.isCorrect === true ? 'green' : 'red'),
                D.badge('نمره: ' + U.faNum(statement.earned) + ' از ' + U.faNum(statement.points), Number(statement.earned) > 0 ? 'green' : 'red')
              )
            ))
          )
          : null,
        answer.feedback ? h('div', { class: 'notice', style: { marginTop: '8px' }, text: 'بازخورد: ' + answer.feedback }) : null,
        // Only an explanation that teaches the subject is shown; an extractor's
        // note about how it built the question is review material. What is left
        // is the student's answer sheet, so its formulas are typeset here too.
        answerExplanation(answer)
          ? h('div', { class: 'notice', style: { marginTop: '8px' } },
            h('div', { class: 'small' }, h('b', { text: 'توضیح:' })),
            D.mathText(answerExplanation(answer), { class: 'math-text' }))
          : null
      ))
    ]);
  }

  function renderPortal(container) {
    const student = currentStudent();
    if (!student) {
      renderSignIn(container);
      return;
    }
    try {
      CM.Service.syncExpiredAttempts(student.id);
    } catch (err) {
      D.toast(err.message, 'error');
    }
    const assignments = CM.Service.studentAssignments(student.id);
    const results = CM.Service.getStudentResults(student.id);
    container.textContent = '';
    const shell = h('div', { class: 'student-shell' });
    shell.appendChild(studentTop({
      name: student.fullName,
      action: D.button('خروج', { variant: 'ghost', small: true, icon: 'logout', onclick: () => {
        CM.Service.signOutStudent();
        CM.shell.render();
      } })
    }));
    const wrap = h('div', { class: 'student-wrap' });
    wrap.appendChild(D.notice('این پنل در حالت آفلاین است؛ ورود با کد ملی و رمز، دعوت معلمان و فضای کاری چندمعلمی فقط با اتصال به سرور در دسترس‌اند.', 'info'));

    // An admitted attempt counts as open even after the admission deadline.
    const openCount = assignments.filter((a) => a.availability === 'available' || a.attempt).length;
    wrap.appendChild(h('div', { class: 'student-hero' },
      h('h2', { text: 'سلام ' + student.fullName + '!' }),
      h('p', { text: 'امروز ' + (openCount ? U.faNum(openCount) + ' آزمون آماده شرکت داری.' : 'آزمون فعالی نداری؛ می‌توانی نتیجه‌های قبلی‌ات را ببینی.') }),
      h('div', { class: 'chip-row', style: { marginTop: '10px' } },
        D.badge(student.studentCode, 'gray'),
        student.classNames.map((name) => D.badge(name, 'violet'))
      )
    ));

    wrap.appendChild(h('div', { class: 'student-section-title' }, h('h3', { text: 'آزمون‌های من' }), D.button('به‌روزرسانی', { variant: 'ghost', small: true, icon: 'refresh', onclick: () => CM.shell.render() })));
    const grid = h('div', { class: 'assignment-grid' });
    if (!assignments.length) {
      grid.appendChild(h('div', { class: 'card', style: { gridColumn: '1 / -1' } },
        D.emptyState('فعلاً آزمونی برای کلاس تو تخصیص نیافته است', 'وقتی معلم آزمونی را برای کلاس شما فعال کند، همین‌جا نمایش داده می‌شود.')
      ));
    } else {
      assignments.forEach((item) => {
        const assignment = item.assignment;
        const exam = item.exam;
        const card = h('div', {
          class: 'assignment-card' + (assignment.type === 'practice' ? ' is-practice' : '') + (item.availability === 'expired' && !item.attempt ? ' is-expired' : '')
        },
          h('div', { class: 'inline' },
            D.badge(assignment.type === 'practice' ? 'تمرینی' : 'نمره‌دار', assignment.type === 'practice' ? 'gray' : 'violet'),
            availabilityBadge(item),
            resultBadge(item.submission)
          ),
          h('h4', { text: exam ? exam.title : 'آزمون' }),
          h('div', { class: 'assignment-meta' },
            D.badge(exam ? exam.subject : '—', 'gray'),
            D.badge(exam ? exam.grade : '—', 'gray'),
            D.badge(exam ? U.faNum(exam.questions.length) + ' سؤال' : '—', 'gray'),
            D.badge(U.durationLabel(exam ? exam.duration : 0), 'gray')
          ),
          h('div', { class: 'exam-meta' },
            h('div', { text: 'مهلت: ' + (assignment.dueAt ? U.formatDateTime(assignment.dueAt) : 'بدون مهلت') }),
            item.attempt ? h('div', { text: 'شما یک آزمون ناتمام دارید؛ با ادامه، پاسخ‌های ذخیره‌شده بازمی‌گردند.' }) : null,
            item.submission ? h('div', { text: 'تلاش‌های ثبت‌شده: ' + U.faNum(item.attemptCount) + (item.submission.manualPending ? ' · در انتظار تصحیح معلم' : '') }) : null
          ),
          assignment.instructions ? h('div', { class: 'assignment-note', text: assignment.instructions }) : null
        );
        const actions = h('div', { class: 'card-actions' });
        if (item.attempt) {
          // An already admitted attempt always resumes with its stored deadline,
          // even after the admission deadline has passed.
          actions.appendChild(D.button('ادامه آزمون', { small: true, icon: 'play', onclick: () => CM.shell.navigate('student/run/' + item.attempt.id) }));
        } else if (item.availability === 'upcoming') {
          actions.appendChild(D.button('شروع از ' + U.formatDateTime(assignment.startsAt), { variant: 'ghost', small: true, disabled: true, icon: 'clock' }));
        } else if (item.availability === 'expired') {
          actions.appendChild(D.button('مهلت پایان یافته', { variant: 'ghost', small: true, disabled: true }));
        } else if (item.submission && assignment.type === 'graded') {
          actions.appendChild(D.button('ثبت شده', { variant: 'ghost', small: true, disabled: true, icon: 'check' }));
        } else {
          actions.appendChild(D.button(item.submission ? 'تلاش دوباره' : 'شروع آزمون', { small: true, icon: 'play', onclick: () => start(item) }));
        }
        if (item.submission) {
          actions.appendChild(D.button('مشاهده نتیجه', { variant: 'secondary', small: true, onclick: () => openResultDetail(item.submission.id, student) }));
        }
        card.appendChild(actions);
        grid.appendChild(card);
      });
    }
    wrap.appendChild(grid);

    wrap.appendChild(h('div', { class: 'student-section-title' }, h('h3', { text: 'نتیجه‌های من' }), h('span', { class: 'tiny muted', text: U.faNum(results.length) + ' مورد' })));
    const resultHost = h('div', { class: 'result-list' });
    if (!results.length) {
      resultHost.appendChild(D.emptyState('هنوز نتیجه‌ای ثبت نشده است', 'پس از شرکت در اولین آزمون، نتیجه اینجا نمایش داده می‌شود.'));
    } else {
      results.forEach((result) => {
        resultHost.appendChild(h('button', { class: 'result-item', type: 'button', onclick: () => openResultDetail(result.id, student) },
          h('div', { class: 'list-icon' }, D.icon('reports', 17)),
          h('div', { class: 'grow' },
            h('b', { text: result.examTitle }),
            h('small', { text: U.formatDateTime(result.submittedAt) + (result.manualPending ? ' · در انتظار تصحیح' : '') })
          ),
          result.released && result.total
            ? h('span', { class: 'result-score', text: U.faNum(result.earned) + ' / ' + U.faNum(result.total) })
            : D.badge('در انتظار تصحیح', 'orange'),
          D.icon('arrowLeft', 16)
        ));
      });
    }
    wrap.appendChild(resultHost);

    wrap.appendChild(D.notice('پاسخ‌ها روی همین دستگاه ذخیره می‌شوند. برای اطمینان، پیش از بستن مرورگر آزمون را ارسال کن.', 'warn'));
    shell.appendChild(wrap);
    container.appendChild(shell);

    async function start(item) {
      const accepted = await confirmOfflineExamWarning();
      if (!accepted) return;
      try {
        const result = CM.Service.startAttempt(item.assignment.id, student.id);
        if (result.submission) {
          D.toast('زمان آزمون به پایان رسیده و پاسخ‌ها ثبت شد.');
          CM.shell.render();
          return;
        }
        CM.shell.navigate('student/run/' + result.attempt.id);
      } catch (err) {
        D.toast(err.message || 'شروع آزمون ممکن نشد.', 'error');
        CM.shell.render();
      }
    }
  }

  function answeredValue(value) {
    if (value === undefined || value === null) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') {
      return Object.keys(value).some((key) => value[key] != null && String(value[key]).trim() !== '');
    }
    return String(value).trim() !== '';
  }

  function renderResultScreen(container, student, submission) {
    container.textContent = '';
    const shell = h('div', { class: 'student-shell' });
    shell.appendChild(studentTop({ name: student.fullName }));
    const result = submission ? CM.Service.getStudentResults(student.id).find((r) => r.id === submission.id) : null;
    const card = h('div', { class: 'result-screen' },
      h('div', { class: 'signin-badge', style: { margin: '0 auto 12px' } }, D.icon('check', 28)),
      h('h2', { text: 'پاسخ‌های تو ثبت شد' }),
      h('p', { text: submission ? submission.examTitle : 'آزمون' })
    );
    if (submission) {
      if (result && result.released) {
        card.appendChild(h('span', { class: 'result-big' }, U.faNum(submission.earned) + ' / ' + U.faNum(submission.total), h('small', { text: ' نمره' })));
        if (submission.manualPending) {
          card.appendChild(D.notice('نمره سؤال‌های تشریحی هنوز توسط معلم ثبت نشده است؛ نمره نهایی پس از تصحیح اعلام می‌شود.', 'warn'));
        }
      } else {
        card.appendChild(D.notice('نتیجه این آزمون پس از تصحیح کامل توسط معلم نمایش داده می‌شود.', 'info'));
      }
      if (submission.autoSubmitted) {
        card.appendChild(D.notice('این آزمون به‌صورت خودکار در پایان زمان ارسال شد.', 'warn'));
      }
      if (submission.feedback) {
        card.appendChild(D.notice('بازخورد معلم: ' + submission.feedback, 'info'));
      }
    }
    card.appendChild(h('div', { class: 'btn-row', style: { justifyContent: 'center', marginTop: '16px' } },
      D.button('بازگشت به پنل', { onclick: () => CM.shell.navigate('student') }),
      result && result.released ? D.button('مشاهده جزئیات', { variant: 'secondary', icon: 'eye', onclick: () => openResultDetail(result.id, student) }) : null
    ));
    shell.appendChild(card);
    container.appendChild(shell);
  }

  function renderClosed(container, student, message) {
    container.textContent = '';
    const shell = h('div', { class: 'student-shell' });
    shell.appendChild(studentTop({ name: student.fullName }));
    shell.appendChild(h('div', { class: 'result-screen' },
      h('div', { class: 'signin-badge', style: { margin: '0 auto 12px', background: '#eef1f6', color: '#6b7a94' } }, D.icon('clock', 26)),
      h('h2', { text: 'این آزمون بسته شده است' }),
      h('p', { text: message || 'زمان این آزمون به پایان رسیده و امکان ادامه یا ارسال وجود ندارد.' }),
      h('div', { class: 'btn-row', style: { justifyContent: 'center', marginTop: '14px' } },
        D.button('بازگشت به پنل', { onclick: () => CM.shell.navigate('student') })
      )
    ));
    container.appendChild(shell);
  }

  function renderRun(container, params) {
    const student = currentStudent();
    if (!student) {
      CM.shell.navigate('student');
      return;
    }
    let data;
    try {
      data = CM.Service.getAttempt(params.attemptId, student.id);
    } catch (err) {
      renderClosed(container, student, err.message);
      return;
    }
    if (data.attempt.status === 'submitted') {
      renderResultScreen(container, student, data.submission);
      return;
    }
    if (data.attempt.status === 'expired') {
      renderClosed(container, student, 'این آزمون بسته شده است.');
      return;
    }
    if (data.attempt.expiresAt && new Date(data.attempt.expiresAt).getTime() <= Date.now()) {
      try {
        CM.Service.syncExpiredAttempts(student.id);
      } catch (err) {
        D.toast(err.message, 'error');
      }
      CM.shell.render();
      return;
    }

    const attempt = data.attempt;
    const exam = attempt.examSnapshot;
    const answers = Object.assign({}, attempt.answers || {});
    const dirty = new Set();
    const debouncers = new Map();
    const flagged = new Set();
    let index = 0;
    let submitting = false;
    let finished = false;

    container.textContent = '';
    const timerEl = h('span', { class: 'runner-timer' }, D.icon('clock', 16), h('span', { text: attempt.expiresAt ? '—' : 'بدون محدودیت' }));
    const saveEl = h('span', { class: 'save-state', 'aria-live': 'polite' }, D.icon('check', 13), h('span', { text: 'آماده' }));
    const questionHost = h('div');
    const palette = h('div', { class: 'palette' });
    const progressText = h('div', { class: 'tiny muted', style: { marginBottom: '8px' } });
    const side = h('div', { class: 'runner-side' },
      h('h4', { text: 'سؤال‌ها' }),
      progressText,
      palette,
      h('div', { class: 'btn-row' },
        D.button('مرور و ارسال', { variant: 'success', small: true, icon: 'check', onclick: () => promptSubmit() })
      ),
      h('p', { class: 'tiny muted', style: { marginTop: '10px', lineHeight: '1.9' }, text: 'پاسخ‌ها به‌صورت خودکار ذخیره می‌شوند. اگر صفحه را ببندی، با همین کد می‌توانی ادامه دهی.' })
    );
    const exitBtn = D.button('خروج موقت', { variant: 'ghost', small: true, icon: 'logout', onclick: () => promptExit() });
    const top = h('div', { class: 'runner-top' },
      h('div', { class: 'runner-title' },
        D.icon('exam', 20),
        h('div', null, h('b', { text: exam.title }), h('small', { text: [exam.subject, exam.grade, U.faNum(exam.questions.length) + ' سؤال'].filter(Boolean).join(' · ') }))
      ),
      h('div', { class: 'inline' }, saveEl, timerEl, exitBtn)
    );
    const body = h('div', { class: 'runner-body' }, h('div', { class: 'runner-card' }, questionHost), side);
    container.appendChild(h('div', { class: 'runner-shell' }, top, body));

    function setSaveState(state, text) {
      saveEl.className = 'save-state ' + state;
      saveEl.textContent = '';
      D.append(saveEl, [D.icon(state === 'saved' ? 'check' : state === 'saving' ? 'refresh' : 'warning', 13), h('span', { text: text })]);
    }

    function persist(qid) {
      if (finished) return;
      try {
        const result = CM.Service.saveAttemptAnswer(attempt.id, qid, answers[qid], student.id);
        dirty.delete(qid);
        setSaveState('saved', 'ذخیره شد');
        if (result && result.expired) {
          finished = true;
          stopTimer();
          if (result.submission) {
            D.toast('زمان آزمون به پایان رسید و پاسخ‌ها ثبت شد.', 'error');
            CM.shell.render();
          } else {
            renderClosed(container, student, 'زمان آزمون به پایان رسید.');
          }
        }
      } catch (err) {
        if (err.code === 'ATTEMPT_CLOSED' || err.code === 'FORBIDDEN') {
          finished = true;
          stopTimer();
          CM.shell.render();
          return;
        }
        setSaveState('error', 'ذخیره نشد');
        D.toast(err.message || 'ذخیره پاسخ انجام نشد.', 'error');
      }
    }

    function markDirty(qid) {
      dirty.add(qid);
      setSaveState('saving', 'در حال ذخیره…');
      if (!debouncers.has(qid)) {
        debouncers.set(qid, U.debounce(() => persist(qid), 450));
      }
      debouncers.get(qid)();
      renderPalette();
    }

    function flush() {
      Array.from(dirty).forEach((qid) => {
        const d = debouncers.get(qid);
        if (d) d.cancel();
        persist(qid);
      });
    }

    function renderPalette() {
      palette.textContent = '';
      exam.questions.forEach((q, i) => {
        const cls = [];
        if (answeredValue(answers[q.id])) cls.push('answered');
        if (i === index) cls.push('current');
        if (flagged.has(q.id)) cls.push('flagged');
        palette.appendChild(h('button', {
          type: 'button',
          class: cls.join(' '),
          'aria-label': 'سؤال ' + U.faNum(i + 1) + (answeredValue(answers[q.id]) ? ' پاسخ داده شده' : ' بدون پاسخ'),
          text: U.faNum(i + 1),
          onclick: () => {
            index = i;
            renderCurrent();
          }
        }));
      });
      const answeredCount = exam.questions.filter((q) => answeredValue(answers[q.id])).length;
      progressText.textContent = U.faNum(answeredCount) + ' از ' + U.faNum(exam.questions.length) + ' سؤال پاسخ داده شده';
    }

    function optionButton(label, selected, onclick) {
      return h('button', { type: 'button', class: 'option-btn' + (selected ? ' selected' : ''), onclick: onclick },
        h('span', { class: 'letter', text: label }),
        h('span', { class: 'grow', style: { flex: 1 } })
      );
    }

    function renderCurrent() {
      const q = exam.questions[index];
      questionHost.textContent = '';
      const head = h('div', { class: 'runner-q-head' },
        h('span', { class: 'q-index', text: 'سؤال ' + U.faNum(index + 1) + ' از ' + U.faNum(exam.questions.length) }),
        h('div', { class: 'inline' },
          D.badge(U.faNum(q.points) + ' نمره', 'gray'),
          D.badge((S.QUESTION_TYPES[q.type] || {}).label || q.type, 'violet'),
          D.button(flagged.has(q.id) ? 'علامت‌گذاری شده' : 'علامت‌گذاری', {
            variant: 'ghost',
            small: true,
            icon: 'star',
            onclick: () => {
              if (flagged.has(q.id)) flagged.delete(q.id);
              else flagged.add(q.id);
              renderCurrent();
            }
          })
        )
      );
      // The student reads the same sentence the teacher wrote, with every
      // formula typeset where it stands inside it.
      const text = D.mathText(q.text, { class: 'runner-question math-text' });
      questionHost.appendChild(head);
      questionHost.appendChild(text);
      D.append(questionHost, D.formulas(q));
      const questionAssets = D.assetGallery(q.assets, { alt: 'تصویر سؤال' });
      if (questionAssets) questionHost.appendChild(questionAssets);

      // A grouped true/false question is answered statement by statement: each
      // statement keeps its own درست/نادرست choice, saved as a statement map.
      const groupedStatements = q.type === 'tf' && Array.isArray(q.statements) ? q.statements : [];
      if (groupedStatements.length) {
        const savedAnswer = answers[q.id];
        const savedMap = savedAnswer && typeof savedAnswer === 'object' && !Array.isArray(savedAnswer)
          ? (savedAnswer.statements && typeof savedAnswer.statements === 'object' && !Array.isArray(savedAnswer.statements) ? savedAnswer.statements : savedAnswer)
          : {};
        const box = h('div', { class: 'match-rows' });
        groupedStatements.forEach((statement) => {
          const row = h('div', { class: 'match-row' }, D.mathText(statement.text, { class: 'match-left math-text' }));
          const group = h('div', { class: 'inline' });
          [true, false].forEach((value) => {
            const btn = optionButton(value ? '✓' : '✗', savedMap[statement.id] === value, () => {
              const live = answers[q.id];
              const liveMap = live && typeof live === 'object' && !Array.isArray(live)
                ? (live.statements && typeof live.statements === 'object' && !Array.isArray(live.statements) ? live.statements : live)
                : {};
              const next = Object.assign({}, liveMap);
              next[statement.id] = value;
              answers[q.id] = { statements: next };
              markDirty(q.id);
              renderCurrent();
            });
            btn.appendChild(h('span', { text: value ? 'درست' : 'نادرست' }));
            group.appendChild(btn);
          });
          row.appendChild(group);
          box.appendChild(row);
        });
        questionHost.appendChild(box);
      } else if (q.type === 'mcq' || q.type === 'tf' || q.type === 'multi') {
        const opts = q.type === 'tf' ? ['درست', 'نادرست'] : q.options || [];
        const box = h('div', { class: 'runner-options' });
        opts.forEach((opt, i) => {
          if (q.type === 'multi') {
            const list = Array.isArray(answers[q.id]) ? answers[q.id] : [];
            const selected = list.indexOf(i) >= 0;
            const btn = optionButton(selected ? '☑' : '☐', selected, () => {
              let next = Array.isArray(answers[q.id]) ? answers[q.id].slice() : [];
              if (next.indexOf(i) >= 0) next = next.filter((item) => item !== i);
              else next.push(i);
              next.sort((a, b) => a - b);
              answers[q.id] = next;
              markDirty(q.id);
              renderCurrent();
            });
            btn.appendChild(D.mathText(opt, { tag: 'span', class: 'option-text math-text' }));
            box.appendChild(btn);
            return;
          }
          const value = q.type === 'mcq' ? i : i === 0;
          const selected = q.type === 'mcq' ? answers[q.id] === i : answers[q.id] === value;
          const btn = optionButton(q.type === 'mcq' ? String.fromCharCode(65 + i) : (i === 0 ? '✓' : '✗'), selected, () => {
            answers[q.id] = value;
            markDirty(q.id);
            renderCurrent();
          });
          btn.appendChild(D.mathText(opt, { tag: 'span', class: 'option-text math-text' }));
          box.appendChild(btn);
        });
        if (q.type === 'multi') {
          questionHost.appendChild(h('div', { class: 'notice', text: 'یک یا چند گزینه را انتخاب کن. برای دریافت نمره باید مجموعه پاسخ‌های صحیح به‌طور کامل و بدون گزینه اضافه انتخاب شود.' }));
        }
        questionHost.appendChild(box);
      } else if (q.type === 'matching') {
        const map = answers[q.id] && typeof answers[q.id] === 'object' && !Array.isArray(answers[q.id])
          ? Object.assign({}, answers[q.id])
          : {};
        const rows = h('div', { class: 'match-rows' });
        (q.pairs || []).forEach((pair, index) => {
          // A native select can only hold text, so the right column is listed
          // with its formula sources readable rather than with `$` delimiters.
          const options = [{ value: '', label: '— انتخاب کنید —' }].concat(
            (q.rightOptions || []).map((item) => ({
              value: item.id,
              label: CM.mathText ? CM.mathText.plain(item.text) : item.text
            }))
          );
          const select = D.select(options, map[pair.id] || '', {});
          select.setAttribute('aria-label', 'پاسخ مورد ' + U.faNum(index + 1));
          select.addEventListener('change', () => {
            if (select.value) map[pair.id] = select.value;
            else delete map[pair.id];
            answers[q.id] = Object.assign({}, map);
            markDirty(q.id);
          });
          rows.appendChild(h('div', { class: 'match-row' },
            D.mathText(pair.left, { class: 'match-left math-text' }),
            select
          ));
        });
        questionHost.appendChild(h('div', { class: 'notice', text: 'برای هر مورد در ستون اول، پاسخ درست را از ستون دوم انتخاب کن.' }));
        questionHost.appendChild(rows);
      } else if (q.type === 'numeric') {
        const field = D.input({
          class: 'runner-answer',
          inputmode: 'decimal',
          dir: 'ltr',
          placeholder: 'پاسخ عددی…',
          value: typeof answers[q.id] === 'string' ? answers[q.id] : ''
        });
        field.addEventListener('input', () => {
          answers[q.id] = field.value;
          markDirty(q.id);
        });
        questionHost.appendChild(h('div', { class: 'notice', text: 'پاسخ را فقط به‌صورت عدد بنویس؛ اعداد فارسی و جداکننده اعشاری هم پذیرفته می‌شوند.' }));
        questionHost.appendChild(field);
      } else if (q.type === 'essay') {
        const area = D.textarea({
          class: 'runner-answer',
          rows: 6,
          placeholder: 'پاسخ خود را بنویس…',
          value: typeof answers[q.id] === 'string' ? answers[q.id] : ''
        });
        area.addEventListener('input', () => {
          answers[q.id] = area.value;
          markDirty(q.id);
        });
        questionHost.appendChild(h('div', { class: 'notice', text: 'این سؤال توسط معلم تصحیح می‌شود. تا جای ممکن کامل بنویس.' }));
        questionHost.appendChild(area);
      } else {
        const field = D.input({
          class: 'runner-answer',
          placeholder: 'پاسخ خود را بنویس…',
          value: typeof answers[q.id] === 'string' ? answers[q.id] : '',
          style: { minHeight: '46px' }
        });
        field.addEventListener('input', () => {
          answers[q.id] = field.value;
          markDirty(q.id);
        });
        questionHost.appendChild(field);
      }

      const nav = h('div', { class: 'runner-nav' },
        D.button('قبلی', { variant: 'ghost', icon: 'arrowRight', disabled: index === 0, onclick: () => { index -= 1; renderCurrent(); } }),
        h('div', { class: 'spacer' }),
        index < exam.questions.length - 1
          ? D.button('بعدی', { icon: 'arrowLeft', onclick: () => { index += 1; renderCurrent(); } })
          : D.button('مرور و ارسال', { variant: 'success', icon: 'check', onclick: () => promptSubmit() })
      );
      questionHost.appendChild(nav);
      renderPalette();
    }

    async function promptSubmit() {
      if (submitting || finished) return;
      const unanswered = exam.questions.filter((q) => !answeredValue(answers[q.id])).length;
      const ok = await D.confirmDialog({
        title: 'ارسال نهایی آزمون',
        message: unanswered
          ? U.faNum(unanswered) + ' سؤال بی‌پاسخ دارید. با ارسال، امکان تغییر پاسخ‌ها وجود ندارد.'
          : 'همه سؤال‌ها پاسخ داده شده‌اند. آزمون ارسال شود؟',
        detail: 'پس از ارسال، این آزمون قابل ویرایش نیست.',
        confirmText: 'ارسال آزمون'
      });
      if (!ok) return;
      submit(false);
    }

    async function promptExit() {
      const ok = await D.confirmDialog({
        title: 'خروج موقت از آزمون',
        message: 'از صفحه آزمون خارج شوی؟',
        detail: attempt.expiresAt ? 'زمان آزمون همچنان ادامه دارد. با ورود دوباره می‌توانی ادامه دهی.' : 'پاسخ‌ها ذخیره شده‌اند و می‌توانی بعداً ادامه دهی.',
        confirmText: 'خروج'
      });
      if (!ok) return;
      flush();
      stopTimer();
      CM.shell.navigate('student');
    }

    function stopTimer() {
      if (timerHandle) {
        clearInterval(timerHandle);
        timerHandle = null;
      }
    }

    function autoSubmit() {
      if (submitting || finished) return;
      D.toast('زمان آزمون به پایان رسید؛ پاسخ‌ها به‌صورت خودکار ارسال می‌شوند.', 'error');
      submit(true);
    }

    function submit(auto) {
      if (submitting || finished) return;
      flush();
      if (finished) return;
      submitting = true;
      stopTimer();
      setSaveState('saving', 'در حال ارسال…');
      try {
        const result = CM.Service.submitAttempt(attempt.id, { studentId: student.id, auto: auto });
        finished = true;
        if (result.blocked) {
          renderClosed(container, student, 'زمان آزمون به پایان رسید و طبق تنظیم تخصیص، ارسال خودکار انجام نشد.');
          return;
        }
        D.toast('آزمون با موفقیت ارسال شد.');
        CM.shell.render();
      } catch (err) {
        submitting = false;
        setSaveState('error', 'ارسال نشد');
        D.toast(err.message || 'ارسال آزمون انجام نشد.', 'error');
        startTimer();
      }
    }

    let timerHandle = null;
    function tick() {
      if (finished) return;
      if (!attempt.expiresAt) {
        timerEl.textContent = '';
        D.append(timerEl, [D.icon('clock', 16), h('span', { text: 'بدون محدودیت زمانی' })]);
        return;
      }
      const remaining = Math.max(0, Math.round((new Date(attempt.expiresAt).getTime() - Date.now()) / 1000));
      timerEl.textContent = '';
      D.append(timerEl, [D.icon('clock', 16), h('span', { text: U.formatClock(remaining) })]);
      timerEl.classList.toggle('warn', remaining <= 300 && remaining > 60);
      timerEl.classList.toggle('danger', remaining <= 60);
      if (remaining <= 0) {
        stopTimer();
        autoSubmit();
      }
    }
    function startTimer() {
      stopTimer();
      tick();
      if (attempt.expiresAt) timerHandle = setInterval(tick, 1000);
    }

    CM.uiState.runnerCleanup = () => {
      stopTimer();
      finished = true;
    };
    renderCurrent();
    startTimer();
  }

  CM.views.student = {
    offlineExamWarning: OFFLINE_ANSWER_KEY_WARNING,
    confirmOfflineExamWarning: confirmOfflineExamWarning,
    renderPortal: renderPortal,
    renderRun: renderRun,
    openResultDetail: openResultDetail
  };
})(typeof window !== 'undefined' ? window : globalThis);
