/*
 * Backup export/import with full validation, legacy (0.7.0) support and
 * merge/replace modes. Validation happens on a complete copy before any write.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;
  const S = CM.schema;
  const M = CM.migrations;

  const CURRENT_FORMAT = 'cmec-backup';
  const KNOWN_FORMATS = ['cmec-backup', 'cmec-backup-v2', 'cmec-backup-v1'];

  function countState(state) {
    return {
      classes: state.classes.length,
      students: state.students.length,
      questions: state.questions.length,
      exams: state.exams.length,
      assignments: state.assignments.length,
      attempts: state.attempts.length,
      submissions: state.submissions.length,
      games: state.games.length,
      imports: (state.imports || []).length
    };
  }

  function confidenceValue(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
  }

  const PROVENANCE_VALUES = ['explicit', 'inferred', 'teacher_confirmed', 'unknown'];

  function sanitizeImportQuestions(list) {
    return (Array.isArray(list) ? list : []).map((raw, index) => {
      const item = raw && typeof raw === 'object' ? raw : {};
      const type = S.QUESTION_TYPES[item.type] ? item.type : 'unsupported';
      const confidence = item.confidence && typeof item.confidence === 'object' ? item.confidence : {};
      const page = Number(item.page);
      return {
        id: U.safeId(item.id) || S.newId('draftq'),
        cmqId: U.safeText(item.cmqId || '', 80),
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : index,
        number: U.safeText(item.number || '', 20),
        type: type,
        originalType: U.safeText(item.originalType || 'unknown', 40),
        text: U.safeText(item.text || '', S.LIMITS.maxQuestionText),
        options: (Array.isArray(item.options) ? item.options : []).map((o) => U.safeText(o, 400)).filter(Boolean).slice(0, S.LIMITS.maxOptions),
        correct: type === 'tf' ? item.correct === true : (Number.isInteger(Number(item.correct)) && item.correct != null ? Number(item.correct) : null),
        acceptedAnswers: (Array.isArray(item.acceptedAnswers) ? item.acceptedAnswers : []).map((a) => U.safeText(a, 300)).filter(Boolean),
        points: Number(item.points) > 0 ? U.roundTo(Number(item.points), 2) : 1,
        subject: U.safeText(item.subject || '', 60),
        topic: U.safeText(item.topic || '', 60),
        chapter: U.safeText(item.chapter || '', 120),
        difficulty: S.DIFFICULTIES.indexOf(item.difficulty) >= 0 ? item.difficulty : '',
        explanation: U.safeText(item.explanation || '', S.LIMITS.maxQuestionText),
        page: Number.isFinite(page) && page > 0 ? page : null,
        formulas: (Array.isArray(item.formulas) ? item.formulas : []).map((f) => U.safeText(f, 500)).filter(Boolean).slice(0, 20),
        assets: (Array.isArray(item.assets) ? item.assets : []).slice(0, 8).map((rawAsset) => {
          const asset = rawAsset && typeof rawAsset === 'object' ? rawAsset : {};
          const dataUrl = typeof asset.dataUrl === 'string' && asset.dataUrl.indexOf('data:image/') === 0 ? asset.dataUrl : null;
          return {
            path: U.safeText(asset.path || '', 200),
            mime: /^image\/(png|jpeg|gif|webp)$/.test(String(asset.mime)) ? String(asset.mime) : 'image/png',
            size: Number(asset.size) || 0,
            dataUrl: dataUrl,
            persisted: dataUrl != null
          };
        }).filter((asset) => asset.path),
        provenance: PROVENANCE_VALUES.indexOf(item.provenance) >= 0 ? item.provenance : 'unknown',
        confidence: {
          overall: confidenceValue(confidence.overall),
          text: confidenceValue(confidence.text),
          options: confidenceValue(confidence.options),
          answer: confidenceValue(confidence.answer),
          score: confidenceValue(confidence.score),
          image: confidenceValue(confidence.image)
        },
        extractorWarnings: (Array.isArray(item.extractorWarnings) ? item.extractorWarnings : []).map((w) => U.safeText(w, 300)).filter(Boolean).slice(0, 20),
        warnings: (Array.isArray(item.warnings) ? item.warnings : []).slice(0, 40).map((w) => ({
          code: U.safeText((w && w.code) || 'WARNING', 60),
          message: U.safeText((w && w.message) || '', 400),
          severity: ['error', 'warn', 'info'].indexOf(w && w.severity) >= 0 ? w.severity : 'warn'
        })),
        status: ['high', 'review', 'invalid'].indexOf(item.status) >= 0 ? item.status : 'review',
        approved: item.approved === true,
        approvedAt: item.approvedAt || null,
        edited: item.edited === true,
        bankQuestionId: U.safeId(item.bankQuestionId) || null
      };
    });
  }

  function createBackup(state) {
    return {
      format: CURRENT_FORMAT,
      schemaVersion: S.SCHEMA_VERSION,
      app: S.APP_NAME,
      appVersion: S.APP_VERSION,
      exportedAt: U.nowIso(),
      counts: countState(state),
      data: U.deepClone(state)
    };
  }

  function isRecordArray(value) {
    return Array.isArray(value) && value.every((item) => U.isPlainObject(item));
  }

  function duplicateIds(list) {
    const seen = new Set();
    const dupes = new Set();
    list.forEach((item) => {
      if (!item || !item.id) return;
      if (seen.has(item.id)) dupes.add(item.id);
      seen.add(item.id);
    });
    return Array.from(dupes);
  }

  function sanitizeState(state) {
    const next = M.ensureStateShape(U.deepClone(state));
    const wsId = next.activeWorkspaceId;
    next.workspaces = next.workspaces.map((w) => {
      const ws = U.mergeKeepUnknown(w, S.createWorkspace(w));
      ws.id = U.safeId(w.id) || ws.id;
      return ws;
    });
    next.classes = next.classes.map((c) =>
      U.mergeKeepUnknown(c, Object.assign({}, S.normalizeClassDraft(c), {
        id: U.safeId(c.id) || S.newId('class'),
        workspaceId: wsId,
        createdAt: c.createdAt || U.nowIso(),
        updatedAt: c.updatedAt || U.nowIso()
      }))
    );
    next.students = next.students.map((st) => {
      const draft = S.normalizeStudentDraft(st);
      return U.mergeKeepUnknown(st, {
        id: U.safeId(st.id) || S.newId('student'),
        workspaceId: wsId,
        firstName: draft.firstName,
        lastName: draft.lastName,
        fullName: draft.fullName,
        studentCode: draft.studentCode,
        classIds: draft.classIds,
        status: draft.status,
        pinHash: U.safeText(st.pinHash || '', 200) || null,
        pinSalt: U.safeText(st.pinSalt || '', 100) || null,
        createdAt: st.createdAt || U.nowIso(),
        updatedAt: st.updatedAt || U.nowIso()
      });
    });
    next.questions = next.questions.map((q) =>
      U.mergeKeepUnknown(q, Object.assign({}, S.normalizeQuestionDraft(q), {
        id: U.safeId(q.id) || S.newId('bankq'),
        workspaceId: wsId,
        version: Number(q.version) || 1,
        createdAt: q.createdAt || U.nowIso(),
        updatedAt: q.updatedAt || U.nowIso()
      }))
    );
    next.exams = next.exams.map((ex) => {
      const questions = (Array.isArray(ex.questions) ? ex.questions : []).map(S.normalizeExamQuestion);
      const draft = S.normalizeExamDraft(Object.assign({}, ex, { questions: questions }));
      return U.mergeKeepUnknown(ex, Object.assign({}, draft, {
        id: U.safeId(ex.id) || S.newId('exam'),
        workspaceId: wsId,
        createdAt: ex.createdAt || U.nowIso(),
        updatedAt: ex.updatedAt || U.nowIso()
      }));
    });
    next.assignments = next.assignments.map((a) =>
      U.mergeKeepUnknown(a, Object.assign({}, S.normalizeAssignmentDraft(a), {
        id: U.safeId(a.id) || S.newId('assignment'),
        workspaceId: wsId,
        createdAt: a.createdAt || U.nowIso(),
        updatedAt: a.updatedAt || U.nowIso(),
        deleted: a.deleted === true
      }))
    );
    next.attempts = next.attempts.map((a) =>
      U.mergeKeepUnknown(a, {
        id: U.safeId(a.id) || S.newId('attempt'),
        workspaceId: wsId,
        assignmentId: U.safeId(a.assignmentId),
        examId: U.safeId(a.examId),
        studentId: U.safeId(a.studentId),
        status: ['in_progress', 'submitted', 'expired'].indexOf(a.status) >= 0 ? a.status : 'submitted',
        answers: U.isPlainObject(a.answers) ? a.answers : {},
        startedAt: a.startedAt || U.nowIso(),
        expiresAt: a.expiresAt || null,
        lastSavedAt: a.lastSavedAt || null,
        submittedAt: a.submittedAt || null,
        submissionId: U.safeId(a.submissionId) || null
      })
    );
    next.submissions = next.submissions.map((sub) => {
      const answers = (Array.isArray(sub.answers) ? sub.answers : []).map((a, i) => ({
        questionId: U.safeId(a && a.questionId) || 'imported_q_' + i,
        questionText: U.safeText(a && a.questionText, S.LIMITS.maxQuestionText),
        type: S.QUESTION_TYPES[a && a.type] ? a.type : 'essay',
        points: U.roundTo(Number(a && a.points) || 0, 2),
        answer: typeof (a && a.answer) === 'string' ? U.safeText(a.answer, S.LIMITS.maxAnswerText) : a && a.answer,
        isCorrect: a && a.isCorrect === true ? true : a && a.isCorrect === false ? false : null,
        earned: U.roundTo(Number(a && a.earned) || 0, 2),
        teacherScore: a && a.teacherScore != null && Number.isFinite(Number(a.teacherScore)) ? U.roundTo(Number(a.teacherScore), 2) : null,
        feedback: U.safeText(a && a.feedback, S.LIMITS.maxFeedback),
        requiresManual: !!(a && a.requiresManual) || (a && a.type === 'essay')
      }));
      const summary = CM.grading.summarizeAnswers(answers);
      return U.mergeKeepUnknown(sub, {
        id: U.safeId(sub.id) || S.newId('submission'),
        workspaceId: wsId,
        assignmentId: U.safeId(sub.assignmentId) || null,
        attemptId: U.safeId(sub.attemptId) || null,
        examId: U.safeId(sub.examId) || null,
        studentId: U.safeId(sub.studentId) || null,
        studentName: U.safeText(sub.studentName, S.LIMITS.maxName),
        examTitle: U.safeText(sub.examTitle, S.LIMITS.maxTitle),
        classId: U.safeId(sub.classId) || null,
        answers: answers,
        earned: summary.earned,
        total: summary.total,
        correctCount: summary.correctCount,
        unansweredCount: summary.unansweredCount,
        autoCount: summary.autoCount,
        manualCount: summary.manualCount,
        manualPending: summary.manualPending,
        status: summary.status,
        feedback: U.safeText(sub.feedback || '', S.LIMITS.maxFeedback),
        submittedAt: sub.submittedAt || U.nowIso(),
        gradedAt: sub.gradedAt || null
      });
    });
    next.games = next.games.map((g) => ({
      id: U.safeId(g.id) || S.newId('game'),
      workspaceId: wsId,
      title: U.safeText(g.title, S.LIMITS.maxTitle),
      subject: U.safeText(g.subject, 60),
      grade: U.safeText(g.grade, 20),
      description: U.safeText(g.description || '', 1000),
      status: 'metadata_only',
      createdAt: g.createdAt || U.nowIso()
    }));
    next.imports = (Array.isArray(next.imports) ? next.imports : []).map((b) => {
      const batch = b && typeof b === 'object' ? b : {};
      const questions = sanitizeImportQuestions(batch.questions);
      return {
        id: U.safeId(batch.id) || S.newId('imp'),
        workspaceId: wsId,
        fileName: U.safeText(batch.fileName || '', 200),
        byteSize: Number(batch.byteSize) || 0,
        packageHash: U.safeText(batch.packageHash || '', 80) || null,
        createdAt: batch.createdAt || U.nowIso(),
        updatedAt: batch.updatedAt || U.nowIso(),
        status: batch.status === 'committed' ? 'committed' : 'review',
        manifest: U.isPlainObject(batch.manifest) ? batch.manifest : null,
        report: U.isPlainObject(batch.report) ? batch.report : { warnings: [], ignored: [], stats: null },
        questions: questions,
        committedAt: batch.committedAt || null,
        committedCount: questions.filter((q) => q.bankQuestionId).length
      };
    });
    return next;
  }

  /**
   * Validates a backup payload completely and returns a normalized state.
   * Nothing is written by this function.
   */
  function validatePayload(payload) {
    const errors = [];
    let warnings = [];
    if (!U.isPlainObject(payload)) {
      return { ok: false, errors: ['فایل پشتیبان باید یک شیء JSON باشد.'], warnings: warnings, state: null, legacy: false };
    }
    const format = payload.format;
    if (!format || KNOWN_FORMATS.indexOf(format) < 0) {
      errors.push('قالب فایل پشتیبان شناخته‌شده نیست (format: ' + U.safeText(format, 40) + ').');
      return { ok: false, errors: errors, warnings: warnings, state: null, legacy: false };
    }
    if (!U.isPlainObject(payload.data)) {
      errors.push('بخش data در فایل پشتیبان وجود ندارد یا معتبر نیست.');
      return { ok: false, errors: errors, warnings: warnings, state: null, legacy: false };
    }
    const legacy = format === 'cmec-backup-v1';
    let state;
    if (legacy) {
      const d = payload.data;
      if (!Array.isArray(d.exams) || !Array.isArray(d.questions) || !Array.isArray(d.submissions)) {
        errors.push('ساختار پشتیبان نسخه ۰.۷.۰ معتبر نیست: exams، questions و submissions باید آرایه باشند.');
        return { ok: false, errors: errors, warnings: warnings, state: null, legacy: true };
      }
      const migrated = M.migrateLegacy(d);
      state = migrated.state;
      warnings.push('این فایل پشتیبان نسخه ۰.۷.۰ است و در حین بازیابی به نسخه ' + S.SCHEMA_VERSION + ' منتقل می‌شود.');
      warnings = warnings.concat(migrated.warnings);
    } else {
      if (!Array.isArray(payload.data.classes) || !Array.isArray(payload.data.students) ||
          !Array.isArray(payload.data.exams) || !Array.isArray(payload.data.assignments) ||
          !Array.isArray(payload.data.submissions)) {
        errors.push('ساختار پشتیبان معتبر نیست: بخش‌های اصلی داده وجود ندارند.');
        return { ok: false, errors: errors, warnings: warnings, state: null, legacy: false };
      }
      state = sanitizeState(payload.data);
      if (payload.schemaVersion && String(payload.schemaVersion) !== S.SCHEMA_VERSION) {
        warnings.push('نسخه شمای فایل (' + U.safeText(payload.schemaVersion, 20) + ') با نسخه فعلی (' + S.SCHEMA_VERSION + ') متفاوت است؛ فیلدهای ناشناخته حفظ می‌شوند.');
      }
    }

    const collections = ['classes', 'students', 'questions', 'exams', 'assignments', 'attempts', 'submissions', 'games', 'imports'];
    collections.forEach((key) => {
      const list = state[key] || [];
      if (list.length > S.LIMITS.maxRecords) {
        errors.push('تعداد رکوردهای ' + key + ' بیش از حد مجاز است (' + U.faNum(list.length) + ').');
      }
      const dupes = duplicateIds(list);
      if (dupes.length) errors.push('شناسه تکراری در ' + key + ': ' + dupes.slice(0, 3).join('، '));
    });

    const classIds = new Set(state.classes.map((c) => c.id));
    const examIds = new Set(state.exams.map((e) => e.id));
    const studentIds = new Set(state.students.map((s) => s.id));
    const assignmentIds = new Set(state.assignments.map((a) => a.id));

    state.students.forEach((st) => {
      const missing = st.classIds.filter((id) => !classIds.has(id));
      if (missing.length) warnings.push('دانش‌آموز «' + (st.fullName || st.id) + '» به کلاس ناموجود اشاره می‌کند؛ کلاس حذف می‌شود.');
      st.classIds = st.classIds.filter((id) => classIds.has(id));
    });
    state.assignments.forEach((a) => {
      if (!examIds.has(a.examId)) warnings.push('تخصیص «' + a.id + '» به آزمون ناموجود اشاره می‌کند.');
      if (!classIds.has(a.classId)) warnings.push('تخصیص «' + a.id + '» به کلاس ناموجود اشاره می‌کند.');
    });
    state.submissions.forEach((sub) => {
      if (sub.assignmentId && !assignmentIds.has(sub.assignmentId)) {
        warnings.push('پاسخ‌برگ «' + sub.id + '» به تخصیص ناموجود اشاره می‌کند؛ تاریخچه حفظ می‌شود.');
      }
      if (sub.studentId && !studentIds.has(sub.studentId)) {
        warnings.push('پاسخ‌برگ «' + sub.id + '» به دانش‌آموز ناموجود اشاره می‌کند؛ تاریخچه حفظ می‌شود.');
      }
    });
    state.attempts.forEach((a) => {
      if (a.status === 'in_progress') {
        warnings.push('یک آزمون در حال اجرا در فایل پشتیبان وجود دارد؛ وضعیت آن حفظ می‌شود.');
      }
    });
    state.exams.forEach((ex) => {
      if (ex.status === 'published' && (!Array.isArray(ex.questions) || !ex.questions.length)) {
        warnings.push('آزمون منتشرشده «' + ex.title + '» سؤال ندارد؛ در فهرست آزمون‌ها قابل تخصیص نخواهد بود.');
      }
    });

    const summary = countState(state);
    return {
      ok: errors.length === 0,
      errors: errors,
      warnings: U.uniqueBy(warnings, (w) => w),
      state: errors.length ? null : state,
      legacy: legacy,
      summary: summary,
      exportedAt: payload.exportedAt || null,
      appVersion: payload.appVersion || payload.version || null
    };
  }

  /** Merge mode never overwrites an existing record; conflicts are counted. */
  function mergeStates(current, incoming) {
    const next = U.deepClone(current);
    const wsId = next.activeWorkspaceId;
    const added = {};
    const skipped = {};
    const collections = ['classes', 'students', 'questions', 'exams', 'assignments', 'attempts', 'submissions', 'games', 'imports'];
    collections.forEach((key) => {
      added[key] = 0;
      skipped[key] = 0;
      const existing = new Set(next[key].map((item) => item.id));
      (incoming[key] || []).forEach((item) => {
        if (!item || !item.id || existing.has(item.id)) {
          skipped[key] += 1;
          return;
        }
        next[key].push(Object.assign({}, item, { workspaceId: wsId }));
        existing.add(item.id);
        added[key] += 1;
      });
    });
    // Workspace settings from the incoming file are applied only if the current
    // workspace still has its default name (i.e. nothing to overwrite).
    const incomingWorkspace = incoming.workspaces && incoming.workspaces[0];
    if (incomingWorkspace) {
      const currentWs = next.workspaces.find((w) => w.id === wsId);
      if (currentWs && (currentWs.name === 'فضای کاری من' || !currentWs.name)) {
        currentWs.name = incomingWorkspace.name || currentWs.name;
        currentWs.schoolName = incomingWorkspace.schoolName || currentWs.schoolName;
        currentWs.teacherName = incomingWorkspace.teacherName || currentWs.teacherName;
        currentWs.subjects = incomingWorkspace.subjects || currentWs.subjects;
      }
    }
    return { state: next, added: added, skipped: skipped };
  }

  CM.backup = {
    CURRENT_FORMAT,
    KNOWN_FORMATS,
    countState,
    createBackup,
    validatePayload,
    mergeStates,
    sanitizeState
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.backup;
})(typeof window !== 'undefined' ? window : globalThis);
