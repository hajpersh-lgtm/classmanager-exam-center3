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

  /**
   * Historical snapshot of an exam as it was when an attempt started. Restores
   * never trust it blindly: unknown fields survive, known fields are normalized
   * and the question list is capped and sanitized like any other record.
   */
  function sanitizeExamSnapshot(raw) {
    if (!U.isPlainObject(raw)) return null;
    const questions = (Array.isArray(raw.questions) ? raw.questions : [])
      .slice(0, S.LIMITS.maxQuestionsPerExam)
      .map((q, index) => S.normalizeExamQuestion(q, index));
    return U.mergeKeepUnknown(raw, {
      id: U.safeId(raw.id) || null,
      title: U.safeText(raw.title || '', S.LIMITS.maxTitle),
      subject: U.safeText(raw.subject || '', 60),
      grade: U.safeText(raw.grade || '', 20),
      type: S.EXAM_TYPES[raw.type] ? raw.type : 'practice',
      instructions: U.safeText(raw.instructions || '', S.LIMITS.maxQuestionText),
      duration: U.clamp(Number(raw.duration) || 0, 0, 24 * 60),
      totalScore: U.roundTo(Number(raw.totalScore) || 0, 2),
      questions: questions
    });
  }

  /** Answers of an in-progress attempt: safe ids and primitive, bounded values only. */
  function sanitizeAttemptAnswers(raw) {
    const out = {};
    if (!U.isPlainObject(raw)) return out;
    Object.keys(raw).slice(0, S.LIMITS.maxQuestionsPerExam * 2).forEach((key) => {
      const id = U.safeId(key);
      if (!id) return;
      const value = raw[key];
      if (typeof value === 'string') out[id] = U.safeText(value, S.LIMITS.maxAnswerText);
      else if (typeof value === 'number' && Number.isFinite(value)) out[id] = value;
      else if (typeof value === 'boolean') out[id] = value;
      else if (Array.isArray(value)) {
        out[id] = value
          .slice(0, S.LIMITS.maxOptions)
          .filter((item) => typeof item === 'number' || typeof item === 'string')
          .map((item) => (typeof item === 'string' ? U.safeText(item, 300) : item));
      } else if (U.isPlainObject(value)) {
        // Two object answers exist: a matching answer (left pair id -> right
        // pair id) and a grouped true/false answer (statement id -> boolean),
        // stored either flat or under `statements`. A boolean value is kept as
        // it is; reading it as an id would turn every statement into «no
        // answer» when the backup is restored.
        const source = U.isPlainObject(value.statements) ? value.statements : value;
        const map = {};
        Object.keys(source).slice(0, S.LIMITS.maxOptions * 4).forEach((key) => {
          const left = U.safeId(key);
          if (!left) return;
          const right = source[key];
          if (typeof right === 'boolean') map[left] = right;
          else {
            const pair = U.safeId(right);
            if (pair) map[left] = pair;
          }
        });
        out[id] = source === value ? map : { statements: map };
      }
    });
    return out;
  }

  /** Nested structure checks that must reject a file before anything is written. */
  function validateNestedRecords(data, errors) {
    const collections = ['classes', 'students', 'questions', 'exams', 'assignments', 'attempts', 'submissions', 'games', 'imports'];
    collections.forEach((key) => {
      if (data[key] == null) return;
      if (!isRecordArray(data[key])) errors.push('بخش ' + key + ' در فایل پشتیبان باید آرایه‌ای از اشیاء باشد.');
    });
    if (errors.length) return;
    (data.questions || []).forEach((question, index) => {
      const label = 'سؤال بانک ' + U.faNum(index + 1);
      if (!U.isPlainObject(question)) {
        errors.push(label + ' معتبر نیست.');
        return;
      }
      if (question.type === 'multi' && question.correctIndexes != null && !Array.isArray(question.correctIndexes)) {
        errors.push(label + ': فهرست پاسخ‌های صحیح معتبر نیست.');
      }
      if (question.type === 'matching' && question.pairs != null && !Array.isArray(question.pairs)) {
        errors.push(label + ': فهرست جفت‌های تطبیق معتبر نیست.');
      }
    });
    (data.submissions || []).forEach((sub, index) => {
      const label = 'پاسخ‌برگ ' + U.faNum(index + 1);
      if (sub.answers != null && !Array.isArray(sub.answers)) errors.push(label + ': فهرست پاسخ‌ها معتبر نیست.');
      if (sub.examSnapshot != null) {
        if (!U.isPlainObject(sub.examSnapshot)) {
          errors.push(label + ': تصویر آزمون (examSnapshot) معتبر نیست.');
        } else if (sub.examSnapshot.questions != null && !Array.isArray(sub.examSnapshot.questions)) {
          errors.push(label + ': فهرست سؤال‌های تصویر آزمون معتبر نیست.');
        } else if (Array.isArray(sub.examSnapshot.questions) && sub.examSnapshot.questions.length > S.LIMITS.maxQuestionsPerExam) {
          errors.push(label + ': تعداد سؤال‌های تصویر آزمون بیش از حد مجاز است.');
        } else if (Array.isArray(sub.examSnapshot.questions) && !sub.examSnapshot.questions.every((q) => U.isPlainObject(q))) {
          errors.push(label + ': یکی از سؤال‌های تصویر آزمون معتبر نیست.');
        }
      }
      (Array.isArray(sub.answers) ? sub.answers : []).forEach((answer) => {
        if (!U.isPlainObject(answer)) errors.push(label + ': یکی از پاسخ‌ها معتبر نیست.');
      });
    });
    (data.attempts || []).forEach((attempt, index) => {
      const label = 'تلاش آزمون ' + U.faNum(index + 1);
      if (attempt.answers != null && !U.isPlainObject(attempt.answers)) errors.push(label + ': پاسخ‌های ذخیره‌شده معتبر نیستند.');
      if (attempt.examSnapshot != null) {
        if (!U.isPlainObject(attempt.examSnapshot)) {
          errors.push(label + ': تصویر آزمون معتبر نیست.');
        } else if (attempt.examSnapshot.questions != null && !Array.isArray(attempt.examSnapshot.questions)) {
          errors.push(label + ': فهرست سؤال‌های تصویر آزمون معتبر نیست.');
        } else if (Array.isArray(attempt.examSnapshot.questions) && attempt.examSnapshot.questions.length > S.LIMITS.maxQuestionsPerExam) {
          errors.push(label + ': تعداد سؤال‌های تصویر آزمون بیش از حد مجاز است.');
        } else if (Array.isArray(attempt.examSnapshot.questions) && !attempt.examSnapshot.questions.every((q) => U.isPlainObject(q))) {
          errors.push(label + ': یکی از سؤال‌های تصویر آزمون معتبر نیست.');
        }
      }
    });
  }

  /** Structural checks shared by file validation and merged-state validation. */
  function validateState(state) {
    const errors = [];
    const collections = ['classes', 'students', 'questions', 'exams', 'assignments', 'attempts', 'submissions', 'games', 'imports'];
    collections.forEach((key) => {
      const list = state[key] || [];
      if (!Array.isArray(list)) {
        errors.push('بخش ' + key + ' معتبر نیست.');
        return;
      }
      if (list.length > S.LIMITS.maxRecords) {
        errors.push('تعداد رکوردهای ' + key + ' بیش از حد مجاز است (' + U.faNum(list.length) + ').');
      }
      const dupes = duplicateIds(list);
      if (dupes.length) errors.push('شناسه تکراری در ' + key + ': ' + dupes.slice(0, 3).join('، '));
    });
    return errors;
  }

  function sanitizeImportQuestions(list) {
    return (Array.isArray(list) ? list : []).map((raw, index) => {
      const item = raw && typeof raw === 'object' ? raw : {};
      const type = S.QUESTION_TYPES[item.type] ? item.type : 'unsupported';
      const confidence = item.confidence && typeof item.confidence === 'object' ? item.confidence : {};
      const page = Number(item.page);
      const options = (Array.isArray(item.options) ? item.options : [])
        .map((o) => U.safeText(o, 400))
        .filter(Boolean)
        .slice(0, S.LIMITS.maxOptions);
      return {
        id: U.safeId(item.id) || S.newId('draftq'),
        cmqId: U.safeText(item.cmqId || '', 80),
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : index,
        number: U.safeText(item.number || '', 20),
        type: type,
        originalType: U.safeText(item.originalType || 'unknown', 40),
        text: U.safeText(item.text || '', S.LIMITS.maxQuestionText),
        options: options,
        correct: type === 'tf'
          ? (item.correct === true ? true : item.correct === false ? false : null)
          : (Number.isInteger(Number(item.correct)) && item.correct != null ? Number(item.correct) : null),
        correctIndexes: type === 'multi' ? S.normalizeCorrectIndexes(item.correctIndexes, options.length) : [],
        pairs: type === 'matching' ? S.normalizeMatchingPairs(item.pairs) : [],
        // A grouped true/false draft keeps its statements across a backup, so a
        // restored review queue still shows each statement and its answer. The
        // rows are kept as they are — including a count the review must report
        // as invalid — instead of being clamped or re-spread here.
        statements: (Array.isArray(item.statements) ? item.statements : [])
          .filter((statement) => statement && typeof statement === 'object')
          .map((statement) => ({
            id: U.safeText(statement.id || '', 80),
            text: U.safeText(statement.text != null ? statement.text : statement.statement, 1000),
            correct: statement.correct === true ? true : statement.correct === false ? false : null,
            points: Number.isFinite(Number(statement.points)) ? U.roundTo(Number(statement.points), 2) : null,
            scoreState: U.safeText(statement.scoreState || '', 20)
          })),
        shuffleRight: item.shuffleRight === true,
        numericAnswer: item.numericAnswer != null && String(item.numericAnswer).trim() !== '' && Number.isFinite(Number(item.numericAnswer))
          ? Number(item.numericAnswer)
          : null,
        tolerance: Number.isFinite(Number(item.tolerance)) && Number(item.tolerance) >= 0 ? Number(item.tolerance) : 0,
        caseSensitive: item.caseSensitive === true,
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

  /**
   * PIN hashes and salts are credential material: a 4-digit PIN hashed with
   * PBKDF2 is trivially brute-forced offline, so a backup file must never carry
   * them. Restoring on the same workspace re-links the existing PINs by student
   * id/code (see relinkStudentPins); other devices require the teacher to set
   * the PINs again.
   */
  function stripPinSecrets(state) {
    (state.students || []).forEach((student) => {
      delete student.pinHash;
      delete student.pinSalt;
    });
    return state;
  }

  function createBackup(state) {
    return {
      format: CURRENT_FORMAT,
      schemaVersion: S.SCHEMA_VERSION,
      app: S.APP_NAME,
      appVersion: S.APP_VERSION,
      exportedAt: U.nowIso(),
      counts: countState(state),
      data: stripPinSecrets(U.deepClone(state))
    };
  }

  /**
   * Keeps the PIN a workspace already holds when a restored student record has
   * none, so a restore never silently downgrades PIN-protected sign-in.
   */
  function relinkStudentPins(currentState, nextState) {
    const byId = new Map();
    const byCode = new Map();
    ((currentState && currentState.students) || []).forEach((student) => {
      if (!student || !student.pinHash || !student.pinSalt) return;
      byId.set(student.id, student);
      if (student.studentCode) byCode.set(U.normalizeSearch(student.studentCode), student);
    });
    let relinked = 0;
    ((nextState && nextState.students) || []).forEach((student) => {
      if (!student || student.pinHash || student.pinSalt) return;
      const source = byId.get(student.id) || byCode.get(U.normalizeSearch(student.studentCode || ''));
      if (!source) return;
      student.pinHash = source.pinHash;
      student.pinSalt = source.pinSalt;
      relinked += 1;
    });
    return relinked;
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
        classId: U.safeId(a.classId) || null,
        studentId: U.safeId(a.studentId),
        status: ['in_progress', 'submitted', 'expired'].indexOf(a.status) >= 0 ? a.status : 'submitted',
        answers: sanitizeAttemptAnswers(a.answers),
        examSnapshot: sanitizeExamSnapshot(a.examSnapshot),
        startedAt: a.startedAt || U.nowIso(),
        expiresAt: a.expiresAt || null,
        lastSavedAt: a.lastSavedAt || null,
        submittedAt: a.submittedAt || null,
        submissionId: U.safeId(a.submissionId) || null,
        autoSubmitted: a.autoSubmitted === true
      })
    );
    next.submissions = next.submissions.map((sub) => {
      const answers = (Array.isArray(sub.answers) ? sub.answers : []).map((a, i) => {
        const row = {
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
        };
        // A grouped true/false question is marked statement by statement, so
        // its per-statement rows and the machine's own mark are part of the
        // grading record: dropping them on restore would erase the breakdown a
        // released result and the teacher's adjustment are read from.
        const statements = (Array.isArray(a && a.statements) ? a.statements : [])
          .filter((statement) => statement && typeof statement === 'object' && statement.id)
          .map((statement) => {
            const out = {
              id: U.safeText(statement.id, 80),
              points: U.roundTo(Number(statement.points) || 0, 2),
              answer: statement.answer === true || statement.answer === false ? statement.answer : null,
              isCorrect: statement.isCorrect === true,
              earned: U.roundTo(Number(statement.earned) || 0, 2)
            };
            if (statement.autoEarned != null && Number.isFinite(Number(statement.autoEarned))) {
              out.autoEarned = U.roundTo(Number(statement.autoEarned), 2);
            }
            if (statement.teacherScore != null && Number.isFinite(Number(statement.teacherScore))) {
              out.teacherScore = U.roundTo(Number(statement.teacherScore), 2);
            }
            return out;
          });
        if (statements.length) row.statements = statements;
        if (a && a.autoEarned != null && Number.isFinite(Number(a.autoEarned))) {
          row.autoEarned = U.roundTo(Number(a.autoEarned), 2);
        }
        return row;
      });
      const summary = CM.grading.summarizeAnswers(answers);
      // Saving grading progress never finalizes a result: a stored pending
      // submission stays pending even when every score happens to be filled.
      const keepPending = sub.status === 'pending_manual' || sub.manualPending === true;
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
        examSnapshot: sanitizeExamSnapshot(sub.examSnapshot),
        answers: answers,
        earned: summary.earned,
        total: summary.total,
        correctCount: summary.correctCount,
        unansweredCount: summary.unansweredCount,
        autoCount: summary.autoCount,
        manualCount: summary.manualCount,
        manualPending: keepPending ? true : summary.manualPending,
        status: keepPending ? 'pending_manual' : summary.status,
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
      validateNestedRecords(payload.data, errors);
      if (errors.length) {
        return { ok: false, errors: errors, warnings: warnings, state: null, legacy: false };
      }
      state = sanitizeState(payload.data);
      if (payload.schemaVersion && String(payload.schemaVersion) !== S.SCHEMA_VERSION) {
        warnings.push('نسخه شمای فایل (' + U.safeText(payload.schemaVersion, 20) + ') با نسخه فعلی (' + S.SCHEMA_VERSION + ') متفاوت است؛ فیلدهای ناشناخته حفظ می‌شوند.');
      }
    }

    validateState(state).forEach((error) => errors.push(error));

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
    validateState,
    mergeStates,
    sanitizeState,
    sanitizeExamSnapshot,
    sanitizeAttemptAnswers,
    relinkStudentPins
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.backup;
})(typeof window !== 'undefined' ? window : globalThis);
