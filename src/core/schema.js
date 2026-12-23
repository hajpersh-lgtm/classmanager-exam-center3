/*
 * Xdars — schema, defaults and entity validation.
 * Pure data: no storage or DOM access.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  const APP_NAME = 'Xdars';
  // Set once in src/core/version.js so the UI, backups and build agree.
  const APP_VERSION = CM.VERSION;
  const SCHEMA_VERSION = '1.1.0';
  const STORAGE_KEY = 'cmec_state_v1';
  const PRE_RESTORE_KEY = 'cmec_state_prerestore_v1';

  const LEGACY_KEYS = {
    exams: 'cmec_exams_v1',
    questions: 'cmec_questions_v1',
    submissions: 'cmec_submissions_v1',
    settings: 'cmec_workspace_settings_v1'
  };

  const LIMITS = {
    maxQuestionsPerExam: 300,
    maxOptions: 8,
    maxQuestionText: 4000,
    maxAnswerText: 8000,
    maxFeedback: 4000,
    maxTitle: 160,
    maxName: 80,
    maxRecords: 50000,
    maxImportBytes: 25 * 1024 * 1024,
    // A question carries a bounded set of LaTeX formula sources (the CMQ
    // contract); each one is stored as written and typeset by the renderer.
    maxFormulas: 20,
    maxFormulaLength: 500
  };

  // The names a teacher reads. They are the approved CMQ 3.0 wording and are
  // the single source for creation, editing, preview, the bank, exam preview
  // and grading screens — an internal identifier is never shown.
  const QUESTION_TYPES = {
    mcq: { label: 'چهارگزینه‌ای (تک‌پاسخ)', auto: true },
    multi: { label: 'چهارگزینه‌ای (چندپاسخ)', auto: true },
    tf: { label: 'درست و نادرست', auto: true },
    essay: { label: 'تشریحی', auto: false },
    fill: { label: 'جای خالی', auto: true },
    matching: { label: 'جورکردنی', auto: true },
    numeric: { label: 'پاسخ عددی', auto: true },
    short: { label: 'پاسخ کوتاه', auto: true }
  };

  const EXAM_TYPES = {
    practice: 'تمرینی',
    graded: 'نمره‌دار',
    timed: 'زمان‌دار',
    diagnostic: 'تشخیصی'
  };

  const EXAM_STATUS = {
    draft: 'پیش‌نویس',
    published: 'منتشرشده',
    archived: 'بایگانی‌شده'
  };

  const ASSIGNMENT_TYPES = {
    practice: 'تمرینی',
    graded: 'نمره‌دار'
  };

  const DEADLINE_POLICIES = {
    auto_submit: 'ارسال خودکار پاسخ‌ها در پایان مهلت',
    block: 'بستن آزمون در پایان مهلت'
  };

  const DIFFICULTIES = ['آسان', 'متوسط', 'دشوار'];
  const GRADES = ['اول', 'دوم', 'سوم', 'چهارم', 'پنجم', 'ششم', 'هفتم', 'هشتم', 'نهم', 'دهم', 'یازدهم', 'دوازدهم'];
  const DEFAULT_SUBJECTS = ['ریاضی', 'علوم', 'فارسی', 'مطالعات اجتماعی', 'عربی', 'هدیه‌های آسمان'];
  const STUDENT_STATUS = { active: 'فعال', inactive: 'غیرفعال' };

  function defaultGradingSettings() {
    return {
      whitespace: true,
      persian: true,
      caseInsensitive: true,
      digits: true,
      punctuation: true,
      diacritics: true
    };
  }

  function createWorkspace(input) {
    const data = input || {};
    const now = U.nowIso();
    return {
      id: data.id || 'ws_default',
      name: U.safeText(data.name || 'فضای کاری من', LIMITS.maxTitle),
      schoolName: U.safeText(data.schoolName || '', LIMITS.maxTitle),
      teacherName: U.safeText(data.teacherName || '', LIMITS.maxName),
      academicYear: U.safeText(data.academicYear || '', 20),
      language: 'fa',
      grades: Array.isArray(data.grades) && data.grades.length ? data.grades.slice() : GRADES.slice(),
      subjects: Array.isArray(data.subjects) && data.subjects.length
        ? data.subjects.map((s, i) => ({ id: (s && s.id) || 'subj_' + i + '_' + U.uid('x').slice(-4), name: U.safeText((s && s.name) || s, 60) }))
        : DEFAULT_SUBJECTS.map((name, i) => ({ id: 'subj_default_' + i, name: name })),
      settings: Object.assign({ grading: defaultGradingSettings() }, data.settings || {}),
      legacySettings: data.legacySettings || null,
      createdAt: data.createdAt || now,
      updatedAt: now
    };
  }

  function emptyState() {
    const workspace = createWorkspace({});
    return {
      schemaVersion: SCHEMA_VERSION,
      appVersion: APP_VERSION,
      createdAt: U.nowIso(),
      updatedAt: U.nowIso(),
      revision: 0,
      activeWorkspaceId: workspace.id,
      workspaces: [workspace],
      classes: [],
      students: [],
      questions: [],
      exams: [],
      assignments: [],
      attempts: [],
      submissions: [],
      games: [],
      imports: [],
      meta: {
        migratedFrom: null,
        legacyKeys: [],
        lastBackupAt: null,
        lastImportAt: null,
        lastRestoreUndoAt: null
      }
    };
  }

  function newId(prefix) {
    return U.uid(prefix);
  }

  function cleanQuestionType(type) {
    return QUESTION_TYPES[type] ? type : 'mcq';
  }

  /** A bank question's default mark; never negative, capped at 100. */
  /**
   * Keeps the score exactly as given. Only a value that cannot be a score at
   * all falls back to 1 (a question written by hand always needs one); the
   * allowed range is enforced by validateQuestionDraft, never by silently
   * clamping a stated score.
   */
  function normalizePoints(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 1;
    return number;
  }

  function normalizeAcceptedAnswers(input) {
    let list = [];
    if (Array.isArray(input)) list = input;
    else if (typeof input === 'string') list = input.split(/\r?\n|\|/);
    return U.uniqueBy(
      list
        .map((value) => U.safeText(value, 300))
        .filter((value) => value.length > 0),
      (value) => U.normalizeAnswer(value)
    );
  }

  /**
   * Formula sources (LaTeX) travel with the question exactly as the package
   * states them. They are bounded here and never interpreted: the renderer
   * receives the same string the teacher can edit and export. A CMQ entry may
   * be a plain string or an object with a `latex` field.
   */
  function normalizeFormulas(input) {
    const list = Array.isArray(input) ? input : [];
    return list
      .map((entry) => U.safeText(typeof entry === 'string' ? entry : (entry && entry.latex) || '', LIMITS.maxFormulaLength))
      .filter((entry) => entry.length > 0)
      .slice(0, LIMITS.maxFormulas);
  }

  /**
   * A lesson number is a whole number, never free text and never a chapter.
   * `lesson` is the start of the range (or the only lesson) and `lessonTo` the
   * end of a range; both stay null when the source does not state them, so a
   * missing lesson is visible instead of being invented.
   */
  function normalizeLesson(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 99) return null;
    return n;
  }

  function normalizeLessonRange(input) {
    const data = input || {};
    const fromRaw = data.lesson != null ? data.lesson : data.lessonFrom;
    let from = normalizeLesson(fromRaw);
    let to = normalizeLesson(data.lessonTo);
    // A range written backwards is still the same range; it is stored the way
    // it reads (start, end) instead of being rejected as a different value.
    if (from != null && to != null && to < from) {
      const swap = from;
      from = to;
      to = swap;
    }
    return { lesson: from, lessonTo: from != null && to != null && to !== from ? to : null };
  }

  /** Unique, in-range option indexes for a multiple-select answer key. */
  function normalizeCorrectIndexes(input, optionCount) {
    const list = Array.isArray(input) ? input : (input == null || input === '' ? [] : [input]);
    const out = [];
    list.forEach((value) => {
      const n = Number(value);
      if (Number.isInteger(n) && n >= 0 && n < optionCount && out.indexOf(n) < 0) out.push(n);
    });
    return out.sort((a, b) => a - b);
  }

  /**
   * Matching pairs keep a stable id per pair: the student's answer map and the
   * grading snapshot refer to these ids, never to display order.
   *
   * The right column also carries its own id (`rightId`). It is the only value
   * the student's answer may hold, and it is deliberately unrelated to the
   * pair id: the student payload lists the two columns separately, so nothing
   * in it links a left item to the right item that completes it.
   */
  function normalizeMatchingPairs(input) {
    const list = Array.isArray(input) ? input : [];
    const seen = new Set();
    // Pair ids are settled for the whole question first, so a right-column id
    // can be checked against every pair id — including rows that come later.
    const rows = list.map((raw) => {
      const pair = raw && typeof raw === 'object' ? raw : {};
      let id = U.safeId(pair.id);
      if (!id || seen.has(id)) id = newId('pair');
      seen.add(id);
      return {
        id: id,
        rightId: U.safeId(pair.rightId),
        left: U.safeText(pair.left, 400),
        right: U.safeText(pair.right, 400)
      };
    });
    const seenRight = new Set();
    return rows.map((row) => {
      // A right-column id must never repeat any pair id of the question: the
      // student sees both columns, so an echoed id would link a left item to
      // the right item that completes it.
      let rightId = row.rightId;
      if (!rightId || seen.has(rightId) || seenRight.has(rightId)) {
        do {
          rightId = newId('right');
        } while (seen.has(rightId) || seenRight.has(rightId));
      }
      seenRight.add(rightId);
      row.rightId = rightId;
      return row;
    });
  }

  /**
   * A grouped true/false question: several related statements that belong to one
   * coherent question, each with its own text and its own true/false answer.
   *
   * The rows are normalized here so a form, a backup and a CMQ package all
   * produce the same shape. A row without text or without a real boolean is
   * dropped; a question keeps its group only when at least two rows survive,
   * which is what makes the group distinct from a single statement.
   */
  function normalizeTrueFalseStatements(input) {
    const list = Array.isArray(input) ? input : [];
    return list
      .map((raw) => {
        const row = raw && typeof raw === 'object' ? raw : {};
        const rawText = row.text != null ? row.text : row.statement;
        const rawValue = row.correct != null
          ? row.correct
          : (row.answer != null && typeof row.answer === 'object' ? row.answer.value : (row.answer != null ? row.answer : row.value));
        let correct = null;
        if (rawValue === true || rawValue === 'true' || rawValue === 'درست' || rawValue === 1 || rawValue === '1') correct = true;
        else if (rawValue === false || rawValue === 'false' || rawValue === 'نادرست' || rawValue === 0 || rawValue === '0') correct = false;
        return { text: U.safeText(rawText == null ? '' : rawText, LIMITS.maxQuestionText), correct: correct };
      })
      .filter((row) => row.text.length > 0)
      .slice(0, 12);
  }

  /** The statements of a grouped true/false question, or an empty list. */
  function trueFalseStatements(question) {
    const rows = question && Array.isArray(question.statements) ? question.statements : [];
    return rows.filter((row) => row && row.text);
  }

  /**
   * The one-line-per-statement form every teacher form uses:
   * «متن گزاره = درست» on each line. The same text round-trips through
   * `statementsFromText`, so a form, a card and the bank agree on the shape.
   */
  function statementsToText(statements) {
    return (Array.isArray(statements) ? statements : [])
      .filter((row) => row && row.text)
      .map((row) => row.text + ' = ' + (row.correct === true ? 'درست' : 'نادرست'))
      .join('\n');
  }

  function statementsFromText(text) {
    return String(text == null ? '' : text)
      .split(/\r?\n/)
      .map((line) => {
        const raw = line.trim();
        if (!raw) return null;
        const parts = raw.split(/\s*=\s*/);
        const answer = parts.length > 1 ? parts.pop() : '';
        const statement = parts.join(' = ').trim();
        if (!statement) return null;
        const normalized = answer.trim();
        const correct = normalized === 'درست' || normalized === 'true' || normalized === 'صحیح' || normalized === '1'
          ? true
          : (normalized === 'نادرست' || normalized === 'false' || normalized === 'غلط' || normalized === '0' ? false : null);
        return { text: statement, correct: correct };
      })
      .filter(Boolean);
  }

  /**
   * The id a student's answer stores for this pair's right-column item. A
   * snapshot published before right-column ids existed keyed that answer by the
   * pair id itself, so such a snapshot keeps grading exactly as it did.
   */
  function matchingRightId(pair) {
    if (pair && typeof pair.rightId === 'string' && pair.rightId) return pair.rightId;
    return pair && pair.id ? pair.id : '';
  }

  /**
   * Freezes a right-column id onto every pair of a matching question. Used when
   * a snapshot is created from question data written before the split, so the
   * student's payload never carries the pair id as an answer value.
   */
  function ensureMatchingRightIds(question) {
    if (!question || question.type !== 'matching') return question;
    const pairs = Array.isArray(question.pairs) ? question.pairs : [];
    // Every pair id of the question, so a right-column id may never echo one.
    const pairIds = new Set(pairs.filter((pair) => pair && pair.id).map((pair) => pair.id));
    const seen = new Set();
    const next = pairs.map((pair) => {
      if (!pair || !pair.id) return pair;
      const current = typeof pair.rightId === 'string' ? pair.rightId : '';
      let rightId = current;
      if (!rightId || pairIds.has(rightId) || seen.has(rightId)) {
        do {
          rightId = newId('right');
        } while (pairIds.has(rightId) || seen.has(rightId));
      }
      seen.add(rightId);
      return Object.assign({}, pair, { rightId: rightId });
    });
    return Object.assign({}, question, { pairs: next });
  }

  /**
   * Normalizes a question draft coming from a form or an imported backup.
   * Unknown fields are preserved by the caller through mergeKeepUnknown.
   */
  function normalizeQuestionDraft(input) {
    const data = input || {};
    const type = cleanQuestionType(data.type);
    const lessonRange = normalizeLessonRange(data);
    const draft = {
      text: U.safeText(data.text, LIMITS.maxQuestionText),
      type: type,
      subject: U.safeText(data.subject || '', 60),
      grade: U.safeText(data.grade || '', 20),
      // شاخه و رشته: only دوره دوم متوسطه has them; older data leaves them empty.
      branch: U.safeText(data.branch || '', 40),
      field: U.safeText(data.field || '', 80),
      chapter: U.safeText(data.chapter || '', 120),
      // درس (شماره) is separate from فصل: a lesson number is numeric metadata,
      // a chapter is its own named field.
      lesson: lessonRange.lesson,
      lessonTo: lessonRange.lessonTo,
      topic: U.safeText(data.topic || '', 120),
      skill: U.safeText(data.skill || '', 120),
      difficulty: DIFFICULTIES.indexOf(data.difficulty) >= 0
        ? data.difficulty
        // A legacy value outside the standard list is preserved, never rewritten.
        : (U.safeText(data.difficulty || '', 20) || 'آسان'),
      points: normalizePoints(data.points),
      // How the score was decided: `pdf` (stated by the source document) is
      // never rebalanced; a teacher value or an accepted suggestion may be.
      scoreState: CM.scoring.SCORE_STATES.indexOf(data.scoreState) >= 0 ? data.scoreState : 'teacher',
      tags: Array.isArray(data.tags)
        ? U.uniqueBy(data.tags.map((t) => U.safeText(t, 40)).filter(Boolean), (t) => t)
        : String(data.tags || '').split(/[,،]/).map((t) => U.safeText(t, 40)).filter(Boolean),
      explanation: U.safeText(data.explanation || '', LIMITS.maxQuestionText),
      mediaUrl: U.safeText(data.mediaUrl || '', 500),
      formulas: normalizeFormulas(data.formulas),
      options: [],
      correct: null,
      correctIndexes: [],
      pairs: [],
      shuffleRight: data.shuffleRight === true,
      // A grouped true/false question carries its statements here; a single
      // statement keeps using `correct` exactly as before.
      statements: [],
      numericAnswer: null,
      tolerance: 0,
      caseSensitive: data.caseSensitive === true,
      accepted: '',
      acceptedAnswers: []
    };
    if (type === 'mcq' || type === 'multi') {
      const rawOptions = Array.isArray(data.options) ? data.options : [];
      draft.options = rawOptions.map((o) => U.safeText(o, 400)).filter((o) => o.length > 0);
      if (type === 'mcq') {
        const correct = Number(data.correct);
        draft.correct = Number.isInteger(correct) ? correct : 0;
      } else {
        const rawCorrect = Array.isArray(data.correctIndexes) && data.correctIndexes.length
          ? data.correctIndexes
          : data.correct;
        draft.correctIndexes = normalizeCorrectIndexes(rawCorrect, draft.options.length);
      }
    } else if (type === 'tf') {
      const statements = normalizeTrueFalseStatements(data.statements);
      if (statements.length >= 2) {
        // A group of related statements: each has its own answer and its own
        // grading result, so the single `correct` key stays empty.
        draft.statements = statements;
        draft.correct = null;
      } else {
        // One statement keeps the historical shape. A package that states a
        // single row inside `statements` is read as that one statement instead
        // of being turned into a one-row group.
        draft.correct = data.correct === true || data.correct === 'true' ||
          (statements.length === 1 && statements[0].correct === true);
      }
    } else if (type === 'matching') {
      draft.pairs = normalizeMatchingPairs(data.pairs);
    } else if (type === 'numeric') {
      const hasExpected = data.numericAnswer != null && String(data.numericAnswer).trim() !== '';
      const expected = hasExpected
        ? Number(data.numericAnswer)
        : (typeof data.correct === 'number' ? Number(data.correct) : NaN);
      draft.numericAnswer = Number.isFinite(expected) ? expected : null;
      const tolerance = Number(data.tolerance);
      draft.tolerance = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 0;
    } else if (type === 'short' || type === 'fill') {
      draft.acceptedAnswers = normalizeAcceptedAnswers(
        data.acceptedAnswers && data.acceptedAnswers.length ? data.acceptedAnswers : data.accepted
      );
      draft.accepted = draft.acceptedAnswers[0] || '';
    }
    return draft;
  }

  /**
   * Indexes of repeated options, compared the way the grader compares text, so
   * «تهران» and « تهران » are the same option. A duplicated option makes a key
   * ambiguous: the teacher can not tell which row the answer refers to.
   */
  function duplicateOptionIndexes(options) {
    const seen = new Set();
    const duplicates = [];
    (Array.isArray(options) ? options : []).forEach((option, index) => {
      const key = U.normalizeAnswer(option);
      if (!key) return;
      if (seen.has(key)) duplicates.push(index);
      else seen.add(key);
    });
    return duplicates;
  }

  function validateQuestionDraft(draft) {
    const errors = [];
    if (!draft.text) errors.push('متن سؤال الزامی است.');
    if (draft.text.length > LIMITS.maxQuestionText) errors.push('متن سؤال بیش از حد طولانی است.');
    if (!Number.isFinite(Number(draft.points)) || Number(draft.points) <= 0 || Number(draft.points) > 100) {
      errors.push('بارم سؤال باید عددی بین ۰ و ۱۰۰ باشد.');
    }
    if (draft.lesson != null && draft.lessonTo != null && draft.lessonTo < draft.lesson) {
      errors.push('بازه شماره درس معتبر نیست.');
    }
    if (draft.type === 'mcq') {
      if (draft.options.length < 2) errors.push('سؤال تک‌گزینه‌ای باید حداقل دو گزینه داشته باشد.');
      if (draft.options.length > LIMITS.maxOptions) errors.push('تعداد گزینه‌ها بیش از حد مجاز است.');
      if (!Number.isInteger(draft.correct) || draft.correct < 0 || draft.correct >= draft.options.length) {
        errors.push('گزینه صحیح باید یکی از گزینه‌های موجود باشد.');
      }
      if (duplicateOptionIndexes(draft.options).length) errors.push('گزینه‌های تکراری مجاز نیستند.');
    }
    if (draft.type === 'multi') {
      if (draft.options.length < 2) errors.push('سؤال چندگزینه‌ای باید حداقل دو گزینه داشته باشد.');
      if (draft.options.length > LIMITS.maxOptions) errors.push('تعداد گزینه‌ها بیش از حد مجاز است.');
      if (!draft.correctIndexes || !draft.correctIndexes.length) {
        errors.push('برای سؤال چندگزینه‌ای حداقل یک پاسخ صحیح انتخاب کنید.');
      } else if (draft.correctIndexes.some((index) => index < 0 || index >= draft.options.length)) {
        errors.push('یکی از پاسخ‌های صحیح خارج از گزینه‌های موجود است.');
      }
      if (duplicateOptionIndexes(draft.options).length) errors.push('گزینه‌های تکراری مجاز نیستند.');
    }
    if (draft.type === 'tf') {
      const statements = Array.isArray(draft.statements) ? draft.statements : [];
      if (statements.length) {
        if (statements.length < 2) errors.push('سؤال درست و نادرست گروهی باید حداقل دو گزاره داشته باشد.');
        statements.forEach((row, index) => {
          const label = 'گزارهٔ ' + U.faNum(index + 1);
          if (!row || !row.text) errors.push(label + ' متن ندارد.');
          if (!row || typeof row.correct !== 'boolean') errors.push(label + ' باید پاسخ درست یا نادرست داشته باشد.');
        });
      }
    }
    if (draft.type === 'matching') {
      const pairs = draft.pairs || [];
      if (pairs.length < 2) errors.push('سؤال تطبیق باید حداقل دو جفت داشته باشد.');
      const ids = new Set();
      const lefts = new Set();
      const rights = new Set();
      pairs.forEach((pair, index) => {
        const label = 'جفت ' + U.faNum(index + 1);
        if (!pair || !pair.left || !pair.right) errors.push(label + ' باید هر دو طرف را داشته باشد.');
        if (pair && pair.id) {
          if (ids.has(pair.id)) errors.push('شناسه ' + label + ' تکراری است.');
          ids.add(pair.id);
        }
        if (pair && pair.left) {
          const key = U.normalizeAnswer(pair.left);
          if (lefts.has(key)) errors.push('متن ستون اول ' + label + ' تکراری است.');
          lefts.add(key);
        }
        if (pair && pair.right) {
          const key = U.normalizeAnswer(pair.right);
          if (rights.has(key)) errors.push('متن ستون دوم ' + label + ' تکراری است.');
          rights.add(key);
        }
      });
    }
    if (draft.type === 'numeric') {
      if (draft.numericAnswer == null || !Number.isFinite(Number(draft.numericAnswer))) errors.push('پاسخ عددی صحیح را وارد کنید.');
      if (!Number.isFinite(Number(draft.tolerance)) || Number(draft.tolerance) < 0) {
        errors.push('مقدار خطای مجاز باید عددی نامنفی باشد.');
      }
    }
    if (draft.type === 'short' || draft.type === 'fill') {
      if (!draft.acceptedAnswers || !draft.acceptedAnswers.length) {
        errors.push('برای تصحیح خودکار، حداقل یک پاسخ پذیرفته‌شده وارد کنید.');
      }
    }
    return errors;
  }

  function normalizeExamQuestion(input, index) {
    const data = input || {};
    const base = normalizeQuestionDraft(data);
    const points = Number(data.points);
    return U.mergeKeepUnknown(data, {
      id: U.safeId(data.id) || newId('examq'),
      sourceQuestionId: U.safeId(data.sourceQuestionId || data.bankQuestionId) || null,
      sourceVersion: Number(data.sourceVersion || data.bankVersion) || null,
      order: Number.isFinite(Number(data.order)) ? Number(data.order) : index,
      type: base.type,
      text: base.text,
      subject: base.subject,
      grade: base.grade,
      branch: base.branch,
      field: base.field,
      chapter: base.chapter,
      lesson: base.lesson,
      lessonTo: base.lessonTo,
      topic: base.topic,
      skill: base.skill,
      difficulty: base.difficulty,
      tags: base.tags,
      explanation: base.explanation,
      mediaUrl: base.mediaUrl,
      // A published snapshot keeps the formula sources it was published with;
      // a later bank edit never reaches a frozen exam.
      formulas: base.formulas,
      options: base.options,
      correct: base.correct,
      correctIndexes: base.correctIndexes,
      pairs: base.pairs,
      shuffleRight: base.shuffleRight,
      statements: base.statements,
      numericAnswer: base.numericAnswer,
      tolerance: base.tolerance,
      caseSensitive: base.caseSensitive,
      accepted: base.accepted,
      acceptedAnswers: base.acceptedAnswers,
      points: Number.isFinite(points) && points > 0 ? points : 1
    });
  }

  function normalizeExamDraft(input) {
    const data = input || {};
    const questions = (Array.isArray(data.questions) ? data.questions : []).map(normalizeExamQuestion);
    return {
      title: U.safeText(data.title, LIMITS.maxTitle),
      subject: U.safeText(data.subject || '', 60),
      grade: U.safeText(data.grade || '', 20),
      branch: U.safeText(data.branch || '', 40),
      field: U.safeText(data.field || '', 80),
      chapter: U.safeText(data.chapter || '', 120),
      topic: U.safeText(data.topic || '', 120),
      type: EXAM_TYPES[data.type] ? data.type : 'practice',
      instructions: U.safeText(data.instructions || data.description || '', LIMITS.maxQuestionText),
      duration: U.clamp(Number(data.duration) || 0, 0, 24 * 60),
      status: EXAM_STATUS[data.status] ? data.status : 'draft',
      questions: questions,
      totalScore: U.roundTo(U.sum(questions, (q) => q.points), 2)
    };
  }

  function validateExamDraft(draft, options) {
    const opts = options || {};
    const errors = [];
    if (!draft.title) errors.push('عنوان آزمون الزامی است.');
    if (!draft.subject) errors.push('درس آزمون را انتخاب کنید.');
    if (draft.questions.length > LIMITS.maxQuestionsPerExam) errors.push('تعداد سؤال‌ها بیش از حد مجاز است.');
    if (opts.requireQuestions !== false && draft.questions.length === 0) {
      errors.push('آزمون باید حداقل یک سؤال داشته باشد.');
    }
    const ids = new Set();
    draft.questions.forEach((q, i) => {
      if (ids.has(q.id)) errors.push('شناسه سؤال ' + U.faNum(i + 1) + ' تکراری است.');
      ids.add(q.id);
      if (!q.text) errors.push('متن سؤال ' + U.faNum(i + 1) + ' خالی است.');
      if (!Number.isFinite(q.points) || q.points <= 0) {
        errors.push('بارم سؤال ' + U.faNum(i + 1) + ' باید بیشتر از صفر باشد.');
      }
      if (q.points > 100) errors.push('بارم سؤال ' + U.faNum(i + 1) + ' بیش از حد مجاز است.');
      if (q.type === 'mcq') {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          errors.push('سؤال ' + U.faNum(i + 1) + ' باید حداقل دو گزینه داشته باشد.');
        } else if (!Number.isInteger(q.correct) || q.correct < 0 || q.correct >= q.options.length) {
          errors.push('گزینه صحیح سؤال ' + U.faNum(i + 1) + ' معتبر نیست.');
        }
      }
      if (q.type === 'multi') {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          errors.push('سؤال ' + U.faNum(i + 1) + ' باید حداقل دو گزینه داشته باشد.');
        } else if (!Array.isArray(q.correctIndexes) || !q.correctIndexes.length) {
          errors.push('پاسخ صحیح سؤال ' + U.faNum(i + 1) + ' مشخص نشده است.');
        } else if (q.correctIndexes.some((index) => !Number.isInteger(index) || index < 0 || index >= q.options.length)) {
          errors.push('یکی از پاسخ‌های صحیح سؤال ' + U.faNum(i + 1) + ' معتبر نیست.');
        }
      }
      if (q.type === 'matching') {
        const pairs = Array.isArray(q.pairs) ? q.pairs : [];
        if (pairs.length < 2) {
          errors.push('سؤال تطبیق ' + U.faNum(i + 1) + ' باید حداقل دو جفت داشته باشد.');
        } else if (pairs.some((pair) => !pair || !pair.left || !pair.right || !pair.id)) {
          errors.push('جفت‌های سؤال ' + U.faNum(i + 1) + ' کامل نیستند.');
        }
      }
      if (q.type === 'tf') {
        const statements = Array.isArray(q.statements) ? q.statements : [];
        if (statements.length) {
          if (statements.length < 2) errors.push('سؤال درست و نادرست گروهی ' + U.faNum(i + 1) + ' باید حداقل دو گزاره داشته باشد.');
          else if (statements.some((row) => !row || !row.text || typeof row.correct !== 'boolean')) {
            errors.push('گزاره‌های سؤال ' + U.faNum(i + 1) + ' کامل نیستند.');
          }
        } else if (typeof q.correct !== 'boolean') {
          errors.push('پاسخ درست یا نادرست سؤال ' + U.faNum(i + 1) + ' مشخص نشده است.');
        }
      }
      if (q.type === 'numeric' && (q.numericAnswer == null || !Number.isFinite(Number(q.numericAnswer)))) {
        errors.push('پاسخ عددی سؤال ' + U.faNum(i + 1) + ' مشخص نشده است.');
      }
      if ((q.type === 'short' || q.type === 'fill') && (!q.acceptedAnswers || !q.acceptedAnswers.length)) {
        errors.push('پاسخ پذیرفته‌شده سؤال ' + U.faNum(i + 1) + ' مشخص نشده است.');
      }
    });
    const sum = U.roundTo(U.sum(draft.questions, (q) => q.points), 2);
    if (Math.abs(sum - U.roundTo(draft.totalScore, 2)) > 0.001) {
      errors.push('مجموع بارم سؤال‌ها با نمره کل آزمون هم‌خوانی ندارد.');
    }
    return errors;
  }

  function normalizeStudentDraft(input) {
    const data = input || {};
    const first = U.safeText(data.firstName, LIMITS.maxName);
    const last = U.safeText(data.lastName, LIMITS.maxName);
    return {
      firstName: first,
      lastName: last,
      fullName: (first + ' ' + last).trim(),
      studentCode: U.safeText(data.studentCode || '', 40),
      classIds: Array.isArray(data.classIds) ? data.classIds.filter((id) => U.safeId(id)) : [],
      status: STUDENT_STATUS[data.status] ? data.status : 'active'
    };
  }

  function validateStudentDraft(draft) {
    const errors = [];
    if (!draft.firstName) errors.push('نام دانش‌آموز الزامی است.');
    if (!draft.classIds.length) errors.push('حداقل یک کلاس برای دانش‌آموز انتخاب کنید.');
    return errors;
  }

  function normalizeClassDraft(input) {
    const data = input || {};
    return {
      name: U.safeText(data.name, LIMITS.maxTitle),
      grade: U.safeText(data.grade || '', 20),
      subject: U.safeText(data.subject || '', 60),
      academicYear: U.safeText(data.academicYear || '', 20),
      note: U.safeText(data.note || '', 500)
    };
  }

  function validateClassDraft(draft) {
    const errors = [];
    if (!draft.name) errors.push('نام کلاس الزامی است.');
    return errors;
  }

  function normalizeAssignmentDraft(input) {
    const data = input || {};
    return {
      examId: U.safeId(data.examId),
      classId: U.safeId(data.classId),
      type: ASSIGNMENT_TYPES[data.type] ? data.type : 'graded',
      startsAt: data.startsAt || U.nowIso(),
      dueAt: data.dueAt || null,
      active: data.active !== false,
      instructions: U.safeText(data.instructions || '', LIMITS.maxQuestionText),
      deadlinePolicy: DEADLINE_POLICIES[data.deadlinePolicy] ? data.deadlinePolicy : 'auto_submit'
    };
  }

  function validateAssignmentDraft(draft, exam, klass) {
    const errors = [];
    if (!draft.examId) errors.push('آزمون را انتخاب کنید.');
    else if (!exam) errors.push('آزمون انتخاب‌شده پیدا نشد.');
    else if (exam.status !== 'published') errors.push('فقط آزمون منتشرشده را می‌توان تخصیص داد.');
    else if (!Array.isArray(exam.questions) || !exam.questions.length) errors.push('آزمون انتخاب‌شده سؤالی ندارد.');
    if (!draft.classId) errors.push('کلاس را انتخاب کنید.');
    else if (!klass) errors.push('کلاس انتخاب‌شده پیدا نشد.');
    const start = U.parseDate(draft.startsAt);
    if (!start) errors.push('زمان شروع معتبر نیست.');
    if (draft.dueAt) {
      const due = U.parseDate(draft.dueAt);
      if (!due) errors.push('مهلت پایان معتبر نیست.');
      else if (start && due.getTime() <= start.getTime()) errors.push('مهلت پایان باید بعد از زمان شروع باشد.');
    }
    return errors;
  }

  function snapshotFromBankQuestion(question, points) {
    return normalizeExamQuestion(
      Object.assign({}, question, {
        id: newId('examq'),
        sourceQuestionId: question.id,
        sourceVersion: question.version || 1,
        points: points
      })
    );
  }

  CM.schema = {
    APP_NAME,
    APP_VERSION,
    SCHEMA_VERSION,
    STORAGE_KEY,
    PRE_RESTORE_KEY,
    LEGACY_KEYS,
    LIMITS,
    QUESTION_TYPES,
    EXAM_TYPES,
    EXAM_STATUS,
    ASSIGNMENT_TYPES,
    DEADLINE_POLICIES,
    DIFFICULTIES,
    GRADES,
    DEFAULT_SUBJECTS,
    STUDENT_STATUS,
    defaultGradingSettings,
    createWorkspace,
    emptyState,
    newId,
    normalizePoints,
    normalizeFormulas,
    normalizeQuestionDraft,
    validateQuestionDraft,
    normalizeExamQuestion,
    normalizeExamDraft,
    validateExamDraft,
    normalizeStudentDraft,
    validateStudentDraft,
    normalizeClassDraft,
    validateClassDraft,
    normalizeAssignmentDraft,
    validateAssignmentDraft,
    normalizeAcceptedAnswers,
    normalizeTrueFalseStatements,
    trueFalseStatements,
    statementsToText,
    statementsFromText,
    duplicateOptionIndexes,
    normalizeLesson,
    normalizeLessonRange,
    normalizeCorrectIndexes,
    normalizeMatchingPairs,
    matchingRightId,
    ensureMatchingRightIds,
    snapshotFromBankQuestion
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.schema;
})(typeof window !== 'undefined' ? window : globalThis);
