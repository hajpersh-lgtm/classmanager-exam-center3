/*
 * Data migrations. Every migration is additive and keeps unknown fields so a
 * backup written by a newer minor release is not silently truncated.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;
  const S = CM.schema;

  function parseArray(raw) {
    if (raw == null || raw === '') return { list: [], corrupt: false };
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? { list: parsed, corrupt: false } : { list: [], corrupt: true };
    } catch (err) {
      return { list: [], corrupt: true };
    }
  }

  function parseObject(raw) {
    if (raw == null || raw === '') return { value: null, corrupt: false };
    try {
      const parsed = JSON.parse(raw);
      return { value: U.isPlainObject(parsed) ? parsed : null, corrupt: !U.isPlainObject(parsed) };
    } catch (err) {
      return { value: null, corrupt: true };
    }
  }

  function detectLegacy(adapter) {
    const present = {};
    const corrupt = [];
    Object.keys(S.LEGACY_KEYS).forEach((name) => {
      const key = S.LEGACY_KEYS[name];
      const raw = adapter.read(key);
      if (raw == null) return;
      present[name] = true;
      if (name === 'settings') {
        if (parseObject(raw).corrupt) corrupt.push(key);
      } else if (parseArray(raw).corrupt) {
        corrupt.push(key);
      }
    });
    return { found: Object.keys(present).length > 0, present: present, corrupt: corrupt };
  }

  function readLegacy(adapter) {
    return {
      exams: parseArray(adapter.read(S.LEGACY_KEYS.exams)).list,
      questions: parseArray(adapter.read(S.LEGACY_KEYS.questions)).list,
      submissions: parseArray(adapter.read(S.LEGACY_KEYS.submissions)).list,
      settings: parseObject(adapter.read(S.LEGACY_KEYS.settings)).value
    };
  }

  const LEGACY_KIND_MAP = {
    'تمرینی': 'practice',
    'نمره‌دار': 'graded',
    'زمان‌دار': 'timed',
    'تشخیصی': 'diagnostic'
  };

  function legacyExamQuestions(exam) {
    return (Array.isArray(exam.questions) ? exam.questions : []).map((q, index) => {
      const normalized = S.normalizeExamQuestion(
        Object.assign({}, q, {
          sourceQuestionId: q.bankQuestionId || q.sourceQuestionId || null,
          sourceVersion: q.bankVersion || q.sourceVersion || null,
          order: index
        }),
        index
      );
      return normalized;
    });
  }

  /**
   * Builds a 1.0 state document from the four 0.7.0 localStorage keys.
   * Never throws on individual malformed records: they are kept as-is where
   * possible and reported in `warnings`.
   */
  function migrateLegacy(legacy) {
    const data = legacy || {};
    const warnings = [];
    const state = S.emptyState();
    const workspace = state.workspaces[0];
    const settings = U.isPlainObject(data.settings) ? data.settings : {};

    workspace.name = U.safeText(settings.name || workspace.name, S.LIMITS.maxTitle);
    workspace.teacherName = U.safeText(settings.teacher || '', S.LIMITS.maxName);
    workspace.legacySettings = U.deepClone(settings);
    state.meta.migratedFrom = '0.7.0';
    state.meta.legacyKeys = Object.keys(S.LEGACY_KEYS).map((k) => S.LEGACY_KEYS[k]);

    const className = U.safeText(settings.className || 'کلاس من', S.LIMITS.maxTitle);
    const defaultClass = {
      id: S.newId('class'),
      workspaceId: workspace.id,
      name: className,
      grade: '',
      subject: '',
      academicYear: '',
      note: 'کلاس منتقل‌شده از نسخه ۰.۷.۰',
      legacy: true,
      createdAt: U.nowIso(),
      updatedAt: U.nowIso()
    };
    state.classes.push(defaultClass);

    const subjects = new Set(workspace.subjects.map((s) => s.name));
    const addSubject = (name) => {
      const clean = U.safeText(name, 60);
      if (!clean || subjects.has(clean)) return;
      subjects.add(clean);
      workspace.subjects.push({ id: S.newId('subj'), name: clean });
    };

    // Bank questions ------------------------------------------------------
    (Array.isArray(data.questions) ? data.questions : []).forEach((raw, index) => {
      if (!U.isPlainObject(raw) || !raw.text) {
        warnings.push('سؤال بانک شماره ' + U.faNum(index + 1) + ' معتبر نبود و منتقل نشد.');
        return;
      }
      const draft = S.normalizeQuestionDraft(raw);
      addSubject(draft.subject);
      state.questions.push(
        U.mergeKeepUnknown(raw, Object.assign({}, draft, {
          id: U.safeId(raw.id) || S.newId('bankq'),
          workspaceId: workspace.id,
          version: Number(raw.version) || 1,
          createdAt: raw.createdAt || U.nowIso(),
          updatedAt: raw.updatedAt || U.nowIso()
        }))
      );
    });

    // Exams ---------------------------------------------------------------
    (Array.isArray(data.exams) ? data.exams : []).forEach((raw, index) => {
      if (!U.isPlainObject(raw) || !raw.id) {
        warnings.push('آزمون شماره ' + U.faNum(index + 1) + ' معتبر نبود و منتقل نشد.');
        return;
      }
      const questions = legacyExamQuestions(raw);
      addSubject(raw.subject);
      const draft = S.normalizeExamDraft(Object.assign({}, raw, { questions: questions }));
      state.exams.push(
        U.mergeKeepUnknown(raw, Object.assign({}, draft, {
          id: U.safeId(raw.id) || S.newId('exam'),
          workspaceId: workspace.id,
          type: S.EXAM_TYPES[raw.type] ? raw.type : LEGACY_KIND_MAP[raw.kind] || 'practice',
          kind: raw.kind || '',
          status: raw.status === 'published' ? 'published' : 'draft',
          publishedAt: raw.status === 'published' ? raw.updatedAt || U.nowIso() : null,
          createdAt: raw.createdAt || raw.updatedAt || U.nowIso(),
          updatedAt: raw.updatedAt || U.nowIso(),
          questions: questions
        }))
      );
    });

    // Students are derived from legacy submissions because 0.7.0 had no roster.
    const studentByName = new Map();
    const findOrCreateStudent = (displayName) => {
      const name = U.safeText(displayName || 'دانش‌آموز بدون نام', S.LIMITS.maxName);
      const key = U.normalizeAnswer(name);
      if (studentByName.has(key)) return studentByName.get(key);
      const parts = name.split(/\s+/);
      const student = {
        id: S.newId('student'),
        workspaceId: workspace.id,
        firstName: parts[0] || name,
        lastName: parts.slice(1).join(' '),
        fullName: name,
        studentCode: 'S-' + String(studentByName.size + 1).padStart(4, '0'),
        classIds: [defaultClass.id],
        status: 'active',
        legacy: true,
        createdAt: U.nowIso(),
        updatedAt: U.nowIso()
      };
      studentByName.set(key, student);
      state.students.push(student);
      return student;
    };

    // Submissions ---------------------------------------------------------
    (Array.isArray(data.submissions) ? data.submissions : []).forEach((raw, index) => {
      if (!U.isPlainObject(raw) || !raw.id) {
        warnings.push('پاسخ‌برگ شماره ' + U.faNum(index + 1) + ' معتبر نبود و منتقل نشد.');
        return;
      }
      const exam = state.exams.find((x) => x.id === raw.examId) || null;
      const student = findOrCreateStudent(raw.studentName);
      const rawAnswers = Array.isArray(raw.answers) ? raw.answers : [];
      const answers = rawAnswers.map((a, i) => {
        const type = S.QUESTION_TYPES[a && a.type] ? a.type : 'essay';
        const points = Number(a && a.points) || 0;
        const teacherScore = a && a.teacherScore != null && Number.isFinite(Number(a.teacherScore)) ? Number(a.teacherScore) : null;
        const earned = teacherScore != null ? teacherScore : Number(a && a.earned) || 0;
        return U.mergeKeepUnknown(a, {
          questionId: U.safeId(a && a.questionId) || 'legacy_q_' + index + '_' + i,
          questionText: U.safeText(a && a.questionText, S.LIMITS.maxQuestionText),
          type: type,
          answer: U.safeText(a && a.answer, S.LIMITS.maxAnswerText),
          isCorrect: a && a.isCorrect === true ? true : a && a.isCorrect === false ? false : null,
          points: points,
          earned: U.roundTo(U.clamp(earned, 0, points), 2),
          teacherScore: teacherScore,
          feedback: U.safeText(a && a.feedback, S.LIMITS.maxFeedback)
        });
      });
      const total = Number(raw.total) || U.sum(answers, (a) => a.points);
      const manualPending = answers.some((a) => a.type === 'essay' && a.teacherScore == null);
      const examSnapshot = exam
        ? { title: exam.title, subject: exam.subject, totalScore: exam.totalScore, questions: U.deepClone(exam.questions) }
        : {
            title: U.safeText(raw.examTitle || 'آزمون منتقل‌شده', S.LIMITS.maxTitle),
            subject: '',
            totalScore: total,
            questions: answers.map((a) => ({
              id: a.questionId,
              type: a.type,
              text: a.questionText,
              points: a.points
            }))
          };
      state.submissions.push(
        U.mergeKeepUnknown(raw, {
          id: U.safeId(raw.id) || S.newId('submission'),
          workspaceId: workspace.id,
          assignmentId: null,
          attemptId: null,
          examId: exam ? exam.id : raw.examId || null,
          examTitle: U.safeText(raw.examTitle || examSnapshot.title, S.LIMITS.maxTitle),
          studentId: student.id,
          studentName: U.safeText(raw.studentName || student.fullName, S.LIMITS.maxName),
          classId: defaultClass.id,
          examSnapshot: examSnapshot,
          answers: answers,
          earned: U.roundTo(Number(raw.earned) || U.sum(answers, (a) => a.earned), 2),
          total: U.roundTo(total, 2),
          autoCount: answers.filter((a) => a.type !== 'essay').length,
          manualCount: answers.filter((a) => a.type === 'essay').length,
          correctCount: answers.filter((a) => a.isCorrect === true).length,
          unansweredCount: answers.filter((a) => !a.answer).length,
          manualPending: manualPending,
          status: manualPending ? 'pending_manual' : 'graded',
          feedback: U.safeText(raw.feedback || '', S.LIMITS.maxFeedback),
          startedAt: raw.startedAt || null,
          submittedAt: raw.submittedAt || U.nowIso(),
          gradedAt: manualPending ? null : raw.gradedAt || null,
          legacy: true
        })
      );
    });

    if (state.students.length) {
      defaultClass.studentCount = state.students.length;
    }

    return { state: state, warnings: warnings };
  }

  /** Fills in missing fields on an existing state without touching valid data. */
  function ensureStateShape(raw) {
    const base = S.emptyState();
    const state = Object.assign({}, base, raw || {});
    state.schemaVersion = S.SCHEMA_VERSION;
    state.appVersion = S.APP_VERSION;
    state.meta = Object.assign({}, base.meta, (raw && raw.meta) || {});
    state.workspaces = Array.isArray(raw && raw.workspaces) && raw.workspaces.length
      ? raw.workspaces.map((w) => {
          const ws = U.mergeKeepUnknown(w, S.createWorkspace(w));
          ws.settings = U.mergeKeepUnknown(w && w.settings, { grading: Object.assign({}, S.defaultGradingSettings(), (w && w.settings && w.settings.grading) || {}) });
          return ws;
        })
      : base.workspaces;
    state.activeWorkspaceId = U.safeId(raw && raw.activeWorkspaceId) || state.workspaces[0].id;
    if (!state.workspaces.some((w) => w.id === state.activeWorkspaceId)) state.activeWorkspaceId = state.workspaces[0].id;
    ['classes', 'students', 'questions', 'exams', 'assignments', 'attempts', 'submissions', 'games', 'imports'].forEach((key) => {
      if (!Array.isArray(state[key])) state[key] = [];
    });
    state.revision = Number(raw && raw.revision) || 0;
    state.updatedAt = (raw && raw.updatedAt) || U.nowIso();
    state.createdAt = (raw && raw.createdAt) || state.updatedAt;
    return state;
  }

  /**
   * Upgrades a stored state document. Returns {state, notes, changed}.
   */
  function migrateState(raw) {
    const notes = [];
    if (!U.isPlainObject(raw)) {
      return { state: S.emptyState(), notes: ['ساختار داده ذخیره‌شده معتبر نبود؛ یک فضای کاری تازه ساخته شد.'], changed: true };
    }
    const previous = String(raw.schemaVersion || '0');
    const state = ensureStateShape(raw);
    if (previous !== S.SCHEMA_VERSION) {
      notes.push('داده‌های ذخیره‌شده از نسخه ' + previous + ' به ' + S.SCHEMA_VERSION + ' به‌روزرسانی شد.');
    }
    return { state: state, notes: notes, changed: previous !== S.SCHEMA_VERSION };
  }

  CM.migrations = {
    detectLegacy,
    readLegacy,
    migrateLegacy,
    ensureStateShape,
    migrateState
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.migrations;
})(typeof window !== 'undefined' ? window : globalThis);
