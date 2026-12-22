/*
 * CMQ import batches: the review workspace between a validated package and the
 * question bank. Nothing reaches the bank without an explicit teacher approval;
 * a committed batch is kept as an immutable import record.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;
  const S = CM.schema;
  const Q = CM.CMQ;

  const BATCH_STATUS = { review: 'در حال بازبینی', committed: 'منتقل‌شده به بانک' };

  function store() {
    return CM.store;
  }

  function activeWorkspace(st) {
    const state = st || store().getState();
    return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0];
  }

  function wsId(st) {
    return activeWorkspace(st).id;
  }

  function scopedBatches(st) {
    return (st.imports || []).filter((b) => b.workspaceId === wsId(st));
  }

  function mustBatch(st, id) {
    const batch = scopedBatches(st).find((b) => b.id === id);
    if (!batch) U.fail('NOT_FOUND', 'بسته ورودی پیدا نشد.');
    return batch;
  }

  function newDraftId() {
    return S.newId('draftq');
  }

  function thresholdsOf(ws) {
    const settings = (ws && ws.settings && ws.settings.cmq) || {};
    const high = Number(settings.high);
    const review = Number(settings.review);
    return {
      high: high > 0 && high <= 1 ? high : Q.THRESHOLDS.high,
      review: review > 0 && review < 1 ? review : Q.THRESHOLDS.review
    };
  }

  function getSettings() {
    const ws = activeWorkspace();
    return Object.assign({ promptVersion: CM.CMQ_PROMPT ? CM.CMQ_PROMPT.version : null }, thresholdsOf(ws));
  }

  function saveSettings(patch) {
    CM.auth.requireTeacher();
    const p = patch || {};
    const current = getSettings();
    const high = p.high == null ? current.high : Number(p.high);
    const review = p.review == null ? current.review : Number(p.review);
    if (!(high > 0 && high <= 1) || !(review > 0 && review < high)) {
      U.fail('VALIDATION', 'آستانه‌ها باید بین ۰ و ۱ و آستانه اطمینان بالا بزرگ‌تر از آستانه بازبینی باشد.');
    }
    return store().update((st) => {
      const ws = activeWorkspace(st);
      ws.settings = U.mergeKeepUnknown(ws.settings, { cmq: { high: high, review: review } });
      ws.updatedAt = U.nowIso();
      return { high: high, review: review };
    });
  }

  function summarizeBatch(batch) {
    const counts = { total: batch.questions.length, high: 0, review: 0, invalid: 0, rejected: 0, incomplete: 0, approved: 0, committed: 0 };
    batch.questions.forEach((q) => {
      counts[q.status] = (counts[q.status] || 0) + 1;
      // `rejected` is a legacy content verdict kept for old packages; the count
      // that decides the workflow now is how many questions are still missing a
      // mandatory field and therefore can not be approved yet.
      if (Q.isContentRejected(q)) counts.rejected += 1;
      if (!Q.isTeacherApprovable(q)) counts.incomplete += 1;
      if (q.approved) counts.approved += 1;
      if (q.bankQuestionId) counts.committed += 1;
    });
    return counts;
  }

  function batchSummary(batch) {
    return {
      id: batch.id,
      fileName: batch.fileName,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      status: batch.status,
      committedAt: batch.committedAt || null,
      manifest: batch.manifest,
      counts: summarizeBatch(batch)
    };
  }

  function listBatches() {
    return scopedBatches(store().getState())
      .map(batchSummary)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function getBatch(id) {
    const batch = scopedBatches(store().getState()).find((b) => b.id === id);
    return batch ? U.deepClone(batch) : null;
  }

  /**
   * Stores a validated package as a review batch. A package with blocking
   * errors is never stored — the caller shows the report instead.
   */
  function createBatch(result, fileMeta) {
    CM.auth.requireTeacher();
    if (!result || !result.ok) U.fail('VALIDATION', 'بسته معتبر نیست؛ ابتدا خطاهای گزارش را برطرف کنید.');
    const meta = fileMeta || {};
    return store().update((st) => {
      // The package states its own grade; a draft that carries none starts with
      // that value, exactly as the server payload already does. Nothing is
      // invented — a package that states no grade leaves the field empty, and the
      // mandatory-field rule then refuses approval until the teacher fills it.
      const manifestGrade = result.manifest && result.manifest.source ? result.manifest.source.grade : '';
      const questions = result.questions.map((draft, index) => Object.assign({}, draft, {
        id: newDraftId(),
        order: index,
        grade: draft.grade || manifestGrade || '',
        assets: (draft.assets || []).map((asset) => ({
          path: asset.path,
          mime: asset.mime,
          size: asset.size,
          dataUrl: asset.dataUrl || null,
          persisted: !!asset.persisted
        }))
      }));
      const batch = {
        id: S.newId('imp'),
        workspaceId: wsId(st),
        fileName: U.safeText(meta.fileName || 'exam-import.cmq.zip', 200),
        byteSize: Number(result.byteSize) || Number(meta.size) || 0,
        packageHash: result.packageHash || null,
        createdAt: U.nowIso(),
        updatedAt: U.nowIso(),
        status: 'review',
        manifest: result.manifest,
        // The extraction of the uploaded document the package was validated
        // against. Every later edit is re-grounded against it.
        source: result.source || null,
        report: {
          warnings: result.warnings || [],
          ignored: result.ignored || [],
          stats: result.stats || null
        },
        // The teacher's own exam total; empty until they state it. The package's
        // manifest total is only a fallback and is never invented here.
        totalScore: null,
        questions: questions,
        committedAt: null,
        committedCount: 0
      };
      st.imports.push(batch);
      return U.deepClone(batch);
    }, { reason: 'cmq-imported' });
  }

  function requireEditableBatch(st, batchId) {
    const batch = mustBatch(st, batchId);
    if (batch.status === 'committed') {
      U.fail('LOCKED', 'این بسته به بانک سؤال منتقل شده است و دیگر قابل ویرایش نیست.');
    }
    return batch;
  }

  function findDraft(batch, draftId) {
    const index = batch.questions.findIndex((q) => q.id === draftId);
    if (index < 0) U.fail('NOT_FOUND', 'سؤال موردنظر در این بسته پیدا نشد.');
    return index;
  }

  function reindex(batch) {
    batch.questions.forEach((q, index) => {
      q.order = index;
    });
  }

  function updateDraftQuestion(batchId, draftId, patch) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const index = findDraft(batch, draftId);
      const current = batch.questions[index];
      // Re-grounded against the extraction of the uploaded document this batch
      // was validated with, never the package's own page text.
      const next = Q.applyDraftPatch(current, patch, {
        source: batch.source || null,
        claimedHash: batch.manifest && batch.manifest.source ? batch.manifest.source.sha256 : null
      });
      next.id = current.id;
      next.order = current.order;
      next.cmqId = current.cmqId;
      next.assets = current.assets;
      next.page = current.page;
      next.bankQuestionId = current.bankQuestionId || null;
      batch.questions[index] = next;
      batch.updatedAt = U.nowIso();
      return U.deepClone(next);
    }, { reason: 'cmq-draft-updated' });
  }

  function addDraftQuestion(batchId, input) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const draft = Q.createDraftQuestion(input, batch.questions.length);
      draft.id = newDraftId();
      batch.questions.push(draft);
      reindex(batch);
      batch.updatedAt = U.nowIso();
      return U.deepClone(draft);
    }, { reason: 'cmq-draft-added' });
  }

  function deleteDraftQuestion(batchId, draftId) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const index = findDraft(batch, draftId);
      batch.questions.splice(index, 1);
      reindex(batch);
      batch.updatedAt = U.nowIso();
      return { deleted: draftId, remaining: batch.questions.length };
    }, { reason: 'cmq-draft-deleted' });
  }

  function moveDraftQuestion(batchId, draftId, delta) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const index = findDraft(batch, draftId);
      const target = index + (Number(delta) || 0);
      if (target < 0 || target >= batch.questions.length) return { moved: false };
      const moved = batch.questions.splice(index, 1)[0];
      batch.questions.splice(target, 0, moved);
      reindex(batch);
      batch.updatedAt = U.nowIso();
      return { moved: true, order: target };
    }, { reason: 'cmq-draft-moved' });
  }

  function setApproval(batchId, draftId, approved) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const index = findDraft(batch, draftId);
      const draft = batch.questions[index];
      if (approved && draft.status === 'invalid') {
        U.fail('NOT_APPROVABLE', 'این سؤال هنوز ناقص است؛ ابتدا خطاهای مشخص‌شده را برطرف کنید.');
      }
      // Approval is the teacher's decision about a complete question: no source
      // document is required and a content verdict never overrides it. An
      // incomplete question is refused here with the fields it still needs, so
      // the same rule decides the button in the browser and this call.
      if (approved && !Q.isTeacherApprovable(draft)) {
        const missing = Q.missingMandatoryFields(draft).map((row) => row.label).join('، ');
        U.fail('NOT_APPROVABLE', 'این سؤال کامل نیست و تأیید نمی‌شود؛ فیلدهای ناقص: ' + missing);
      }
      draft.approved = !!approved;
      draft.approvedAt = approved ? U.nowIso() : null;
      batch.updatedAt = U.nowIso();
      return { approved: draft.approved, status: draft.status };
    }, { reason: 'cmq-approval' });
  }

  /** Bulk approval covers only questions the validator already marked clean. */
  function approveHighConfidence(batchId) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      let approved = 0;
      batch.questions.forEach((q) => {
        if (q.status === 'high' && !q.approved && Q.isTeacherApprovable(q)) {
          q.approved = true;
          q.approvedAt = U.nowIso();
          approved += 1;
        }
      });
      batch.updatedAt = U.nowIso();
      return { approved: approved };
    }, { reason: 'cmq-bulk-approval' });
  }

  /** Re-derives every review state after the thresholds were changed. */
  function revalidateBatch(batchId) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const thresholds = thresholdsOf(activeWorkspace(st));
      batch.questions.forEach((q) => {
        q.status = Q.deriveStatus(q, thresholds);
        if (q.status === 'invalid') q.approved = false;
      });
      batch.updatedAt = U.nowIso();
      return summarizeBatch(batch);
    }, { reason: 'cmq-revalidated' });
  }

  /**
   * The exam total this batch is measured against: the teacher's own value
   * first, the package's stated total second, nothing at all when neither
   * exists. No number is ever made up to fill the gap.
   */
  function totalScoreOf(batch) {
    if (!batch) return null;
    const own = CM.scoring.readScore(batch.totalScore);
    if (own.state === 'ok') return own.value;
    const stated = CM.scoring.readScore(batch.manifest && batch.manifest.totalScore);
    return stated.state === 'ok' ? stated.value : null;
  }

  /**
   * The rows the allocation helpers work on. A score the PDF stated, or one on
   * a question the teacher already approved (or that is already in the bank),
   * is their decision and is never redistributed.
   */
  function scoreRows(batch) {
    return batch.questions.map((q) => ({
      id: q.id,
      points: q.points,
      type: q.type,
      difficulty: q.difficulty,
      answer: q.answer,
      explanation: q.explanation,
      acceptedAnswers: q.acceptedAnswers,
      locked: q.scoreState === 'pdf' || q.approved === true || !!q.bankQuestionId
    }));
  }

  const ALLOCATION_MESSAGES = {
    TOTAL_UNKNOWN: 'بارم کل آزمون مشخص نیست؛ ابتدا «بارم کل آزمون» را در همین صفحه وارد کنید.',
    TARGET_INVALID: 'بارم کل آزمون معتبر نیست.',
    TARGET_TOO_LOW: 'بارم کل آزمون از حداقل لازم برای سؤال‌های قابل تغییر کمتر است (بارم سؤال‌های قفل‌شده هم حساب شده است).',
    TARGET_TOO_HIGH: 'بارم کل آزمون از حداکثر مجاز (۱۰۰ برای هر سؤال) بیشتر است.',
    NO_ADJUSTABLE: 'همهٔ سؤال‌های این بسته قفل شده‌اند؛ بارم آنها تغییر نمی‌کند.'
  };

  /** A proposed split, computed without writing anything. */
  function planScores(batch, mode) {
    const total = totalScoreOf(batch);
    if (total == null) return { ok: false, reason: 'TOTAL_UNKNOWN' };
    const rows = scoreRows(batch);
    const scoring = CM.scoring;
    const result = mode === 'even'
      ? scoring.allocateEven(rows, total)
      : mode === 'remaining'
        ? scoring.redistributeRemaining(rows, total)
        : scoring.allocateByComplexity(rows, total);
    if (!result.ok) return { ok: false, reason: result.reason, total: total };
    return {
      ok: true,
      mode: mode || 'complexity',
      total: total,
      rows: result.rows.map((row) => ({ id: row.id, points: row.points })),
      adjustable: result.adjustable,
      fixed: result.fixed
    };
  }

  function previewScores(batchId, mode) {
    const batch = getBatch(batchId);
    if (!batch) U.fail('NOT_FOUND', 'بسته ورودی پیدا نشد.');
    return planScores(batch, mode);
  }

  /**
   * Applies a proposed split. Only the teacher's click gets here, and the
   * locked rows keep their score exactly.
   */
  function allocateScores(batchId, mode) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      const plan = planScores(batch, mode);
      if (!plan.ok) U.fail('SCORE_ALLOCATION', ALLOCATION_MESSAGES[plan.reason] || 'توزیع بارم انجام نشد.');
      const byId = new Map(plan.rows.map((row) => [row.id, row.points]));
      const thresholds = thresholdsOf(activeWorkspace(st));
      let applied = 0;
      batch.questions.forEach((q) => {
        const points = byId.get(q.id);
        if (points == null || points === q.points) return;
        q.points = points;
        q.scoreState = q.scoreState === 'pdf' ? 'pdf' : 'teacher';
        q.warnings = (q.warnings || []).filter((w) => w.code !== 'SCORE_MISSING' && w.code !== 'SCORE_INVALID');
        q.status = Q.deriveStatus(q, thresholds);
        applied += 1;
      });
      batch.updatedAt = U.nowIso();
      return { total: plan.total, applied: applied, adjustable: plan.adjustable, fixed: plan.fixed };
    }, { reason: 'cmq-scores-allocated' });
  }

  /** The teacher states the exam total; an empty value clears it again. */
  function setTotalScore(batchId, value) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = requireEditableBatch(st, batchId);
      if (value == null || value === '') {
        batch.totalScore = null;
        batch.updatedAt = U.nowIso();
        return { totalScore: null };
      }
      const scored = CM.scoring.readScore(value);
      if (scored.state !== 'ok') {
        U.fail('VALIDATION', 'بارم کل آزمون باید عددی بین ۰٫۲۵ و ۱۰۰ باشد.');
      }
      batch.totalScore = scored.value;
      batch.updatedAt = U.nowIso();
      return { totalScore: batch.totalScore };
    }, { reason: 'cmq-total-score' });
  }

  function bankDraft(batch, draft) {
    const grade = batch.manifest && batch.manifest.source ? batch.manifest.source.grade : '';
    return {
      text: draft.text,
      type: draft.type,
      subject: draft.subject || '',
      grade: S.GRADES.indexOf(grade) >= 0 ? grade : '',
      chapter: draft.chapter || '',
      lesson: draft.lesson == null ? null : draft.lesson,
      lessonTo: draft.lessonTo == null ? null : draft.lessonTo,
      topic: draft.topic || '',
      difficulty: draft.difficulty || '',
      // The score the package stated (or the teacher set) travels with the
      // question exactly; `scoreState` keeps an explicit PDF score locked.
      points: draft.points,
      scoreState: draft.scoreState,
      explanation: draft.explanation || '',
      options: draft.options || [],
      correct: draft.correct,
      correctIndexes: draft.correctIndexes || [],
      pairs: draft.pairs || [],
      shuffleRight: draft.shuffleRight === true,
      numericAnswer: draft.numericAnswer,
      tolerance: draft.tolerance || 0,
      caseSensitive: draft.caseSensitive === true,
      acceptedAnswers: draft.acceptedAnswers || [],
      formulas: draft.formulas || [],
      tags: ['CMQ'],
      assets: (draft.assets || []).map((asset) => ({
        path: asset.path,
        mime: asset.mime,
        size: asset.size,
        dataUrl: asset.dataUrl || null
      })),
      cmq: {
        packageId: batch.id,
        questionId: draft.cmqId,
        originalType: draft.originalType,
        page: draft.page,
        provenance: draft.provenance,
        confidence: draft.confidence,
        sourceFile: batch.manifest && batch.manifest.source ? batch.manifest.source.fileName : batch.fileName,
        importedAt: U.nowIso()
      }
    };
  }

  /**
   * Copies approved drafts into the question bank. Each question is created
   * through the normal bank service, so it gets the same validation and
   * versioning as a manually written question; the batch keeps the mapping.
   */
  function commitApproved(batchId) {
    CM.auth.requireTeacher();
    const batch = getBatch(batchId);
    if (!batch) U.fail('NOT_FOUND', 'بسته ورودی پیدا نشد.');
    if (batch.status === 'committed') U.fail('LOCKED', 'این بسته قبلاً به بانک سؤال منتقل شده است.');
    const approved = batch.questions.filter((q) => q.approved && q.status !== 'invalid' && !q.bankQuestionId && Q.isTeacherApprovable(q));
    if (!approved.length) U.fail('EMPTY', 'هیچ سؤال تأییدشده‌ای برای انتقال به بانک وجود ندارد.');

    // The exam total is the reference the teacher stated. A batch whose marks do
    // not add up is stopped here with the difference named; nothing is repaired
    // silently on the way into the bank.
    const total = totalScoreOf(batch);
    if (total != null) {
      const score = Q.scoreSummary(batch.questions);
      if (Math.abs(score.sum - total) > 0.005) {
        U.fail('SCORE_MISMATCH',
          'مجموع بارم سؤال‌ها (' + U.faNum(score.sum) + ') با بارم کل آزمون (' + U.faNum(total) + ') برابر نیست؛ اختلاف ' +
          U.faNum(U.roundTo(Math.abs(score.sum - total), 2)) + ' است. بارم‌ها را اصلاح کنید یا یکی از دکمه‌های «توزیع پیشنهادی بر اساس پیچیدگی»، «توزیع مجدد باقی‌مانده» یا «تقسیم مساوی» را اجرا کنید تا مجموع دقیقاً برابر شود.'
        );
      }
    }

    const created = [];
    const errors = [];
    approved.forEach((draft) => {
      try {
        const question = CM.Service.saveQuestion(bankDraft(batch, draft));
        created.push({ draftId: draft.id, bankQuestionId: question.id, text: question.text });
      } catch (err) {
        errors.push({ draftId: draft.id, message: err && err.message ? err.message : 'ثبت سؤال انجام نشد.' });
      }
    });

    if (created.length) {
      store().update((st) => {
        const current = mustBatch(st, batchId);
        created.forEach((item) => {
          const draft = current.questions.find((q) => q.id === item.draftId);
          if (draft) draft.bankQuestionId = item.bankQuestionId;
        });
        current.committedCount = current.questions.filter((q) => q.bankQuestionId).length;
        // A partial transfer must remain retryable. Successful drafts already
        // carry bankQuestionId and are excluded from the next attempt.
        current.status = errors.length === 0 ? 'committed' : 'review';
        current.committedAt = errors.length === 0 ? U.nowIso() : null;
        current.updatedAt = U.nowIso();
        st.meta = U.mergeKeepUnknown(st.meta, { lastImportAt: U.nowIso(), lastImportKind: 'cmq' });
        return current.committedCount;
      }, { reason: 'cmq-committed' });
    }

    return {
      created: created.length,
      skipped: approved.length - created.length,
      errors: errors,
      batch: getBatch(batchId)
    };
  }

  function discardBatch(batchId) {
    CM.auth.requireTeacher();
    return store().update((st) => {
      const batch = mustBatch(st, batchId);
      if (batch.status === 'committed') U.fail('LOCKED', 'بسته منتقل‌شده به بانک حذف نمی‌شود؛ فقط سؤال‌های بانک قابل مدیریت‌اند.');
      st.imports = st.imports.filter((b) => b.id !== batch.id);
      return { discarded: batch.id };
    }, { reason: 'cmq-discarded' });
  }

  CM.ImportService = {
    BATCH_STATUS,
    getSettings,
    saveSettings,
    listBatches,
    getBatch,
    createBatch,
    summarizeBatch,
    updateDraftQuestion,
    addDraftQuestion,
    deleteDraftQuestion,
    moveDraftQuestion,
    setApproval,
    approveHighConfidence,
    revalidateBatch,
    totalScoreOf,
    setTotalScore,
    previewScores,
    allocateScores,
    commitApproved,
    discardBatch
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.ImportService;
})(typeof window !== 'undefined' ? window : globalThis);
