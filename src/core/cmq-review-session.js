/*
 * Server-mode CMQ review session — the reviewable state behind the teacher's
 * per-question review screen.
 *
 * The rules that matter live here, not in the DOM, so they are pinned by tests:
 *
 *  - a draft starts unapproved; validation success never approves anything,
 *  - an edit always withdraws the approval, because the approval was given for
 *    the previous content (the server enforces the same rule by hash),
 *  - an invalid draft can not be approved at all,
 *  - excluding a draft withdraws its approval,
 *  - reordering never changes approval, only the final import order,
 *  - the importable set is exactly the approved, not-excluded, still-valid
 *    drafts, in the teacher's current order,
 *  - the server's approval list is the authority: `reconcile` adopts the
 *    approvals (and content hashes) it holds and drops the ones it does not.
 *
 * Nothing here talks to the network; the caller persists approvals and sends
 * the final import, and the server re-checks all of it independently.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const Q = CM.CMQ;
  const U = CM.util;

  function find(session, key) {
    const item = (session.items || []).find((row) => row.key === key);
    if (!item) throw new Error('سؤال موردنظر در این بازبینی پیدا نشد.');
    return item;
  }

  /** Builds a session from a validated package report. Nothing is approved. */
  function create(report, options) {
    const opts = options || {};
    // The manifest's grade is the review's starting value; the teacher may
    // correct it per question and the corrected value is what gets imported.
    const manifestGrade = report && report.manifest && report.manifest.source ? report.manifest.source.grade : '';
    // The package information the teacher stated before generating the file.
    // It fills a question the package left blank — the package-level grade is
    // never invented, it is the teacher's own answer — and a value the question
    // already carries always wins.
    const info = opts.packageInfo || {};
    const fallbackGrade = info.grade || manifestGrade || '';
    const items = (report && report.questions ? report.questions : []).map((draft, index) => {
      draft.order = index;
      if (!draft.grade) draft.grade = fallbackGrade;
      if (!draft.subject && info.subject) draft.subject = info.subject;
      if (!draft.chapter && !draft.topic && info.chapter) draft.chapter = info.chapter;
      draft.status = Q.deriveStatus(draft);
      return {
        key: 'q-' + (index + 1),
        draft: draft,
        approved: false,
        approvalHash: null,
        excluded: false,
        imported: false
      };
    });
    return {
      reviewId: opts.reviewId || '',
      sourceFile: opts.sourceFile || '',
      autoGradeOnly: opts.autoGradeOnly === true,
      report: report || {},
      items: items
    };
  }

  function summarize(session) {
    const counts = {
      total: 0,
      high: 0,
      review: 0,
      invalid: 0,
      complete: 0,
      incomplete: 0,
      approved: 0,
      excluded: 0,
      imported: 0,
      importable: 0
    };
    (session.items || []).forEach((item) => {
      counts.total += 1;
      const status = item.draft.status;
      if (counts[status] != null) counts[status] += 1;
      if (Q.isTeacherApprovable(item.draft)) counts.complete += 1;
      else counts.incomplete += 1;
      if (item.approved) counts.approved += 1;
      if (item.excluded) counts.excluded += 1;
      if (item.imported) counts.imported += 1;
      if (isImportable(item, session)) counts.importable += 1;
    });
    return counts;
  }

  function isImportable(item, session) {
    if (!(item && item.approved && !item.excluded && !item.imported && item.draft && item.draft.status !== 'invalid')) return false;
    // Only a complete question the teacher approved is imported. An approval
    // given before the question was finished does not carry it in.
    if (!Q.isTeacherApprovable(item.draft)) return false;
    if (session && session.autoGradeOnly && !Q.isAutoGradableDraft(item.draft)) return false;
    return true;
  }

  /**
   * Applies a teacher edit. The draft is patched by the same function the
   * offline workspace uses, so validation is identical, and the approval is
   * withdrawn because it was given for the content that no longer exists.
   */
  function update(session, key, patch) {
    const item = find(session, key);
    // The edit is validated by the same function the offline workspace uses, and
    // it is not compared with any document: the teacher's own review is what
    // decides, and no PDF, extracted text or match verdict takes part here.
    item.draft = Q.applyDraftPatch(item.draft, patch || {});
    item.draft.status = Q.deriveStatus(item.draft);
    item.approved = false;
    item.approvalHash = null;
    // The answer confirmation was given for the key that existed then; the edit
    // cleared it on the draft itself, so the review screen asks the server for a
    // new one before the question may be approved again.
    return item;
  }

  /**
   * Records the server's answer confirmation for one draft.
   *
   * The flag lives on the draft, where the automatic-mode rule reads it, and it
   * is only the screen's memory of a decision the server already stored: the
   * caller sets it after the confirmation route answered, and the approval and
   * import gates re-check the server's own signed record.
   */
  function confirmAnswer(session, key) {
    const item = find(session, key);
    item.draft.answerConfirmed = true;
    return item;
  }

  /**
   * Records the teacher's approval. Returns `{ approved, reason }`; an invalid
   * draft, an excluded draft or an imported one can not be approved.
   */
  function approve(session, key, contentHash) {
    const item = find(session, key);
    if (item.imported) return { approved: false, reason: 'imported' };
    if (item.excluded) return { approved: false, reason: 'excluded' };
    // The teacher approves a complete question. No source document is involved:
    // what blocks an approval is a missing mandatory field, and the reason names
    // it so the screen can show exactly that field.
    if (!Q.isTeacherApprovable(item.draft)) {
      return { approved: false, reason: 'incomplete', missing: Q.missingMandatoryFields(item.draft) };
    }
    if (item.draft.status === 'invalid') return { approved: false, reason: 'invalid' };
    if (session.autoGradeOnly && !Q.isAutoGradableDraft(item.draft)) return { approved: false, reason: 'auto_grade_required' };
    item.approved = true;
    item.approvalHash = contentHash || null;
    return { approved: true, reason: null };
  }

  function revoke(session, key) {
    const item = find(session, key);
    item.approved = false;
    item.approvalHash = null;
    return item;
  }

  /** Excluding a question also withdraws any approval it had. */
  function exclude(session, key, excluded) {
    const item = find(session, key);
    item.excluded = excluded !== false;
    if (item.excluded) {
      item.approved = false;
      item.approvalHash = null;
    }
    return item;
  }

  /** Moves one draft by `delta` places; approval state is untouched. */
  function move(session, key, delta) {
    const index = session.items.findIndex((row) => row.key === key);
    if (index < 0) return { moved: false };
    const target = index + (Number(delta) || 0);
    if (target < 0 || target >= session.items.length) return { moved: false };
    const moved = session.items.splice(index, 1)[0];
    session.items.splice(target, 0, moved);
    session.items.forEach((item, order) => {
      item.draft.order = order;
    });
    return { moved: true, order: target };
  }

  /**
   * Reconciles the session's approvals with the server's own list.
   *
   * The server is the authority: an approval it holds is adopted with the
   * content hash it stored, and one it does not hold is dropped. Only a server
   * row can mark a draft approved, so a local click can never survive a reload
   * the server knows nothing about. Returns the keys that changed, so the screen
   * repaints exactly those cards.
   */
  function reconcile(session, approvals) {
    const byKey = new Map((approvals || []).map((row) => [String(row.draftKey), row]));
    const changed = [];
    (session.items || []).forEach((item) => {
      const row = byKey.get(item.key);
      const nextApproved = !!(row && !item.imported && !item.excluded);
      const nextHash = nextApproved ? row.contentHash || null : null;
      if (item.approved !== nextApproved || item.approvalHash !== nextHash) {
        item.approved = nextApproved;
        item.approvalHash = nextHash;
        changed.push(item.key);
      }
    });
    return { changed: changed };
  }

  /** The questions this session may import, in the teacher's current order. */
  function importable(session) {
    return (session.items || []).filter((item) => isImportable(item, session));
  }

  /** The exact request body for the import route. */
  function payloads(session) {
    return importable(session).map((item) => ({
      draftKey: item.key,
      question: Q.toServerPayload(item.draft, session.report)
    }));
  }

  /**
   * The exam the approved questions turn into, without a detour through the
   * question bank screen.
   *
   * `importedQuestions` is the array the import route returned, in the same
   * order as `payloads(session)` — so every approved draft is paired with the
   * bank question it just became. Only the importable drafts are planned, so a
   * rejected, unapproved or excluded question can never reach the exam.
   */
  function examPlan(session, importedQuestions, plannedItems) {
    const rows = Array.isArray(importedQuestions) ? importedQuestions : [];
    // The import clears each draft's approval as it stores it, so the exam is
    // planned from the items that were sent to the import route. Re-reading the
    // session here would find nothing left to plan.
    const items = Array.isArray(plannedItems) ? plannedItems : importable(session);
    const questions = [];
    items.forEach((item, index) => {
      const stored = rows[index];
      const questionId = stored && (stored.id || stored.questionId);
      if (!questionId) return;
      questions.push({
        draftKey: item.key,
        questionId: questionId,
        points: Number(item.draft.points) || 0
      });
    });
    const total = U.roundTo(questions.reduce((sum, row) => sum + row.points, 0), 2);
    const manifest = (session.report && session.report.manifest) || {};
    const source = manifest.source || {};
    const subjects = {};
    items.forEach((item) => {
      const name = item.draft.subject || '';
      if (name) subjects[name] = (subjects[name] || 0) + 1;
    });
    const subject = Object.keys(subjects).sort((a, b) => subjects[b] - subjects[a])[0] || '';
    const base = String(session.sourceFile || source.fileName || '').replace(/\.(zip|pdf)$/i, '');
    return {
      count: questions.length,
      total: total,
      questions: questions,
      title: base ? 'آزمون ' + base : 'آزمون از بستهٔ CMQ',
      grade: source.grade || '',
      subject: subject,
      sourceFile: source.fileName || session.sourceFile || ''
    };
  }

  /** Marks the drafts a completed (chunked) import actually stored. */
  function markImported(session, keys) {
    const set = new Set(keys || []);
    (session.items || []).forEach((item) => {
      if (set.has(item.key)) {
        item.imported = true;
        item.approved = false;
        item.approvalHash = null;
      }
    });
    return session;
  }

  CM.CMQReview = {
    create: create,
    summarize: summarize,
    isImportable: isImportable,
    update: update,
    approve: approve,
    confirmAnswer: confirmAnswer,
    revoke: revoke,
    reconcile: reconcile,
    exclude: exclude,
    move: move,
    importable: importable,
    payloads: payloads,
    examPlan: examPlan,
    markImported: markImported
  };
})(typeof window !== 'undefined' ? window : globalThis);
