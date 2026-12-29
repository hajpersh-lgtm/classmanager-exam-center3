/*
 * Educational game engine.
 *
 * One implementation is used by the browser (builder preview and gameplay) and
 * by the NestJS API (authoritative grading and analytics): the backend loads
 * this exact file through backend/src/shared/engine.ts. A score is therefore
 * always produced by the same code, and the client never sends a score.
 *
 * A game is a type plus an ordered list of stages:
 *   mcq        — multiple-choice challenge (one correct option)
 *   truefalse  — true/false challenge
 *   matching   — matching pairs (partial credit per pair)
 *   word       — word / vocabulary answer (normalized text compare)
 *   timed      — timed quiz challenge (multiple choice + a game time limit)
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  const GAME_TYPES = {
    mcq: {
      label: 'چالش چندگزینه‌ای',
      short: 'چندگزینه‌ای',
      description: 'هر مرحله یک پرسش با چند گزینه و یک پاسخ درست دارد.',
      stage: 'choice',
      defaultPoints: 1,
      defaultTimeLimitSeconds: 0
    },
    truefalse: {
      label: 'چالش درست / نادرست',
      short: 'درست / نادرست',
      description: 'هر مرحله یک گزاره است که دانش‌آموز درست یا نادرست بودن آن را انتخاب می‌کند.',
      stage: 'boolean',
      defaultPoints: 1,
      defaultTimeLimitSeconds: 0
    },
    matching: {
      label: 'تطبیق جفت‌ها',
      short: 'تطبیق',
      description: 'دانش‌آموز هر مورد سمت راست را به جفت درست خود وصل می‌کند؛ هر جفت نمرهٔ جزئی دارد.',
      stage: 'matching',
      defaultPoints: 2,
      defaultTimeLimitSeconds: 0
    },
    word: {
      label: 'بازی واژه و املا',
      short: 'واژه',
      description: 'دانش‌آموز با توجه به سرنخ، واژه یا املای درست را می‌نویسد.',
      stage: 'text',
      defaultPoints: 1,
      defaultTimeLimitSeconds: 0
    },
    timed: {
      label: 'آزمون زمان‌دار',
      short: 'زمان‌دار',
      description: 'چند پرسش چندگزینه‌ای با یک محدودیت زمانی مشخص برای کل بازی.',
      stage: 'choice',
      defaultPoints: 1,
      defaultTimeLimitSeconds: 300
    }
  };

  const GAME_TYPE_ORDER = ['mcq', 'truefalse', 'matching', 'word', 'timed'];
  const FORMAT_LABELS = { native: 'بازی بومی ایکس درس', html5: 'بازی HTML5 (بارگذاری‌شده)' };
  const RESULT_MODE_LABELS = {
    server_verified: 'امتیاز تأییدشده توسط سرور',
    self_reported: 'امتیاز خودگزارش‌شده',
    none: 'بدون امتیاز'
  };
  const GAME_STATUS = { draft: 'پیش‌نویس', published: 'منتشرشده', archived: 'بایگانی‌شده' };
  const GAME_VISIBILITY = { private: 'خصوصی', shared: 'بانک اشتراکی' };
  const DIFFICULTIES = ['آسان', 'متوسط', 'دشوار'];
  const MAX_STAGES = 60;
  const MAX_POINTS = 100;

  function typeInfo(type) {
    return GAME_TYPES[type] || null;
  }

  function typeLabel(type) {
    const info = GAME_TYPES[type];
    if (info) return info.label;
    return FORMAT_LABELS[type] || String(type || '');
  }

  function resultModeLabel(mode) {
    return RESULT_MODE_LABELS[mode] || RESULT_MODE_LABELS.server_verified;
  }

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function text(value, max) {
    return U.safeText(value, max == null ? 2000 : max);
  }

  function pointsOf(value, fallback) {
    return U.roundTo(clampNumber(value, 0, MAX_POINTS, fallback), 2);
  }

  function isAnswered(value) {
    if (value == null) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') {
      return Object.keys(value).some((key) => value[key] != null && String(value[key]).trim() !== '');
    }
    return false;
  }

  function uniqueStageId(raw, index, used) {
    const candidate = typeof raw === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw) ? raw : 'stg_' + (index + 1);
    let id = candidate;
    let suffix = 2;
    while (used.has(id)) {
      id = candidate + '_' + suffix;
      suffix += 1;
    }
    used.add(id);
    return id;
  }

  function fail(message) {
    const error = new Error(message);
    error.code = 'VALIDATION';
    throw error;
  }

  function normalizeStage(type, raw, index, usedIds) {
    const row = raw && typeof raw === 'object' ? raw : {};
    const id = uniqueStageId(row.id, index, usedIds);
    const base = {
      id,
      prompt: text(row.prompt, 1000),
      points: pointsOf(row.points, (GAME_TYPES[type] || {}).defaultPoints || 1)
    };
    const kind = (GAME_TYPES[type] || {}).stage;

    if (kind === 'choice') {
      const options = (Array.isArray(row.options) ? row.options : [])
        .map((option) => text(option, 300))
        .filter((option) => option.length > 0)
        .slice(0, 8);
      if (!base.prompt) fail('متن پرسش مرحلهٔ ' + U.faNum(index + 1) + ' را وارد کنید.');
      if (options.length < 2) fail('مرحلهٔ ' + U.faNum(index + 1) + ' باید دست‌کم دو گزینه داشته باشد.');
      const correct = Number(row.correctIndex != null ? row.correctIndex : row.correct);
      if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) {
        fail('پاسخ درست مرحلهٔ ' + U.faNum(index + 1) + ' را انتخاب کنید.');
      }
      return Object.assign(base, { kind: 'choice', options, correctIndex: correct });
    }

    if (kind === 'boolean') {
      if (!base.prompt) fail('متن گزارهٔ ' + U.faNum(index + 1) + ' را وارد کنید.');
      const correct = row.correct === true || row.correct === 'true' || row.correct === 1 || row.correct === '1';
      return Object.assign(base, { kind: 'boolean', correct });
    }

    if (kind === 'matching') {
      const pairs = settleMatchingIds({
        pairs: (Array.isArray(row.pairs) ? row.pairs : [])
          .map((pair, pairIndex) => ({
            id: 'p' + (pairIndex + 1),
            rightId: pair && pair.rightId,
            left: text(pair && pair.left, 300),
            right: text(pair && pair.right, 300)
          }))
          .filter((pair) => pair.left && pair.right)
          .slice(0, 10)
      });
      if (pairs.length < 2) fail('بازی تطبیق مرحلهٔ ' + U.faNum(index + 1) + ' باید دست‌کم دو جفت کامل داشته باشد.');
      return Object.assign(base, { kind: 'matching', pairs });
    }

    if (kind === 'text') {
      if (!base.prompt) fail('سرنخ مرحلهٔ ' + U.faNum(index + 1) + ' را وارد کنید.');
      const answer = text(row.answer, 200);
      if (!answer) fail('پاسخ مرحلهٔ ' + U.faNum(index + 1) + ' را وارد کنید.');
      const accepted = (Array.isArray(row.accepted) ? row.accepted : [])
        .map((value) => text(value, 200))
        .filter((value) => value.length > 0)
        .slice(0, 10);
      return Object.assign(base, { kind: 'text', answer, accepted });
    }

    fail('نوع بازی پشتیبانی نمی‌شود.');
    return null;
  }

  function normalizeSettings(raw, type) {
    const row = raw && typeof raw === 'object' ? raw : {};
    const info = GAME_TYPES[type] || {};
    const fallbackLimit = info.defaultTimeLimitSeconds || 0;
    let limit = Number(row.timeLimitSeconds);
    if (!Number.isFinite(limit) || limit < 0) limit = fallbackLimit;
    if (limit > 0 && limit < 20) limit = 20;
    if (limit > 7200) limit = 7200;
    return {
      timeLimitSeconds: limit > 0 ? Math.round(limit) : 0,
      maxAttempts: Math.round(clampNumber(row.maxAttempts, 1, 10, 1)),
      allowReplay: row.allowReplay === true,
      showScore: row.showScore !== false,
      shuffleStages: row.shuffleStages === true
    };
  }

  /**
   * Validates and normalizes a whole game definition. Returns
   * `{ ok, errors, game }`; `game.content.stages` is the canonical content that
   * is stored on the server and later frozen into a published snapshot.
   */
  function validateGame(input) {
    const raw = input && typeof input === 'object' ? input : {};
    const errors = [];
    const type = String(raw.type || raw.gameType || '');
    if (!GAME_TYPES[type]) errors.push('نوع بازی را انتخاب کنید.');

    const title = text(raw.title, 200);
    if (title.length < 2) errors.push('عنوان بازی باید دست‌کم دو نویسه باشد.');

    const difficulty = DIFFICULTIES.indexOf(String(raw.difficulty || '')) >= 0 ? String(raw.difficulty) : 'متوسط';
    const rawStages = raw.content && Array.isArray(raw.content.stages)
      ? raw.content.stages
      : Array.isArray(raw.stages)
        ? raw.stages
        : [];

    if (!rawStages.length) errors.push('بازی باید دست‌کم یک مرحله داشته باشد.');
    if (rawStages.length > MAX_STAGES) errors.push('تعداد مرحله‌ها بیش از حد مجاز است.');

    const stages = [];
    if (GAME_TYPES[type]) {
      const usedIds = new Set();
      rawStages.slice(0, MAX_STAGES).forEach((stage, index) => {
        try {
          stages.push(normalizeStage(type, stage, index, usedIds));
        } catch (error) {
          errors.push(error.message);
        }
      });
    }

    const estimated = Math.round(clampNumber(raw.estimatedMinutes, 0, 240, 0));
    const game = {
      type: GAME_TYPES[type] ? type : '',
      title,
      description: text(raw.description, 2000),
      grade: text(raw.grade, 60),
      subject: text(raw.subject, 120),
      chapter: text(raw.chapter, 160),
      topic: text(raw.topic, 160),
      difficulty,
      instructions: text(raw.instructions, 2000),
      estimatedMinutes: estimated,
      coverImage: text(raw.coverImage, 1000),
      content: { stages },
      settings: normalizeSettings(raw.settings, GAME_TYPES[type] ? type : 'mcq')
    };

    return { ok: errors.length === 0, errors, game };
  }

  function shuffle(list) {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  function stagePrompt(stage) {
    if (!stage) return '';
    if (stage.prompt) return stage.prompt;
    if (stage.kind === 'matching') return 'جفت‌های درست را به هم وصل کنید.';
    return '';
  }

  /**
   * The id a matching answer must carry for this pair.
   *
   * New snapshots give every pair an opaque `rightId`, so the student payload
   * (and the answer it echoes) never reveals which left item completes which
   * right item. Snapshots stored before that change have no `rightId`; for
   * those the pair id remains the answer value, so already-stored answers keep
   * grading exactly as before.
   */
  function rightIdOf(pair) {
    if (!pair) return '';
    return pair.rightId ? String(pair.rightId) : String(pair.id || '');
  }

  function freshRightId(pairIds, used) {
    let id = U.uid('r');
    // Keep the right-column token opaque even under substring-based consumers:
    // generated pair ids are short (p1, p2, ...), and may coincidentally occur
    // inside the timestamp/random portion of a generated right id.
    const echoesPairId = (candidate) => Array.from(pairIds).some((pairId) => candidate.includes(pairId));
    while (pairIds.has(id) || used.has(id) || echoesPairId(id)) id = U.uid('r');
    return id;
  }

  /**
   * Settles the ids of one matching stage, in place.
   *
   * Pair ids key the student's answer map and each pair's right-column item
   * carries its own opaque `rightId` — the only value an answer may hold. Both
   * sets are made unique, and a right-column id may never equal a pair id of
   * the same stage: the student sees both columns, so an echoed id would link a
   * left item to the right item that completes it.
   *
   * A well-formed `rightId` already on a pair is kept, so a snapshot rebuilt
   * from an existing one stays stable and its stored answers keep grading.
   * Anything else — missing, echoing a pair id, or a duplicate — is replaced
   * instead of trusted, so an invalid stored id never becomes an answer key.
   */
  function settleMatchingIds(stage) {
    const pairs = Array.isArray(stage && stage.pairs) ? stage.pairs : [];
    // Pass 1: settle pair ids first, so a right-column id can be checked
    // against every pair id of the stage — including the rows that come later.
    const reserved = new Set();
    pairs.forEach((pair) => {
      const id = U.safeId(pair && pair.id);
      if (id && !reserved.has(id)) reserved.add(id);
    });
    const pairIds = new Set();
    pairs.forEach((pair, index) => {
      let id = U.safeId(pair.id);
      if (!id || pairIds.has(id)) {
        let candidate = 'p' + (index + 1);
        let suffix = 2;
        while (reserved.has(candidate) || pairIds.has(candidate)) {
          candidate = 'p' + (index + 1) + '_' + suffix;
          suffix += 1;
        }
        id = candidate;
      }
      pairIds.add(id);
      pair.id = id;
    });
    // Pass 2: right-column ids, none of them echoing any pair id.
    const usedRightIds = new Set();
    pairs.forEach((pair) => {
      const current = U.safeId(pair.rightId);
      let rightId = current;
      if (!rightId || pairIds.has(rightId) || usedRightIds.has(rightId)) {
        rightId = freshRightId(pairIds, usedRightIds);
      }
      usedRightIds.add(rightId);
      pair.rightId = rightId;
    });
    return pairs;
  }

  /**
   * Freezes a game into an immutable assignment snapshot. Everything grading
   * needs — including the answer key — lives here, so editing the game later
   * never changes an assignment that was already given to students.
   */
  function buildSnapshot(game) {
    const source = game && typeof game === 'object' ? game : {};
    const stages = (source.content && Array.isArray(source.content.stages) ? source.content.stages : []).map((stage) => {
      const copy = U.deepClone(stage);
      if (copy.kind === 'matching') {
        // Each pair carries its own opaque right-column id, so a submitted
        // answer never doubles as the answer key. A valid id already on the
        // pair is preserved (a snapshot rebuilt from an existing one stays
        // stable); a duplicate or an id echoing a pair id is replaced.
        settleMatchingIds(copy);
        // A fixed, non-identity order for the right column: stable across
        // reloads, and never the answer order.
        const ids = copy.pairs.map(rightIdOf);
        let order = shuffle(ids);
        if (ids.length > 1 && order.join('|') === ids.join('|')) order = order.slice().reverse();
        copy.rightOrder = order;
      }
      return copy;
    });
    const totalPoints = U.roundTo(U.sum(stages, (stage) => Number(stage.points) || 0), 2);
    return {
      gameId: source.id || null,
      title: source.title || '',
      type: source.type || '',
      description: source.description || '',
      instructions: source.instructions || '',
      grade: source.grade || '',
      subject: source.subject || '',
      chapter: source.chapter || '',
      topic: source.topic || '',
      difficulty: source.difficulty || 'متوسط',
      coverImage: source.coverImage || '',
      // An uploaded HTML5 game carries a package instead of native stages.
      format: source.format === 'html5' ? 'html5' : 'native',
      packageId: source.packageId || null,
      resultMode: ['server_verified', 'self_reported', 'none'].indexOf(source.resultMode) >= 0
        ? source.resultMode
        : 'server_verified',
      entryPath: source.entryPath || null,
      version: Number(source.version) || 1,
      publishedAt: new Date().toISOString(),
      settings: Object.assign({}, source.settings || {}),
      stages,
      totalPoints
    };
  }

  /** The snapshot a student may see: no answer key of any kind. */
  function toStudentSnapshot(snapshot) {
    const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const stages = (Array.isArray(source.stages) ? source.stages : []).map((stage) => {
      const out = {
        id: stage.id,
        kind: stage.kind,
        prompt: stagePrompt(stage),
        points: Number(stage.points) || 0
      };
      if (stage.kind === 'choice') out.options = (stage.options || []).slice();
      if (stage.kind === 'matching') {
        // Left items keep the pair id; the right column is keyed by its own
        // opaque id only, so nothing in this payload links a left item to the
        // right item that completes it.
        const pairs = stage.pairs || [];
        // A snapshot that carries right-column ids never falls back to a pair
        // id for the student: that would hand back the answer. Only a legacy
        // snapshot (no rightId anywhere) keeps the pair-id form it grades by.
        const keyed = pairs.some((pair) => pair && pair.rightId);
        const byRightId = new Map();
        pairs.forEach((pair) => {
          if (keyed && !(pair && pair.rightId)) return;
          const id = rightIdOf(pair);
          if (!byRightId.has(id)) byRightId.set(id, pair.right);
        });
        out.lefts = pairs.map((pair) => ({ id: pair.id, text: pair.left }));
        const order = Array.isArray(stage.rightOrder) && stage.rightOrder.length
          ? stage.rightOrder
          : pairs.map(rightIdOf);
        const seen = new Set();
        out.rights = order
          .filter((id) => {
            if (!byRightId.has(id) || seen.has(id)) return false;
            seen.add(id);
            return true;
          })
          .map((id) => ({ id: id, text: byRightId.get(id) }));
      }
      return out;
    });
    return {
      gameId: source.gameId,
      title: source.title,
      type: source.type,
      format: source.format === 'html5' ? 'html5' : 'native',
      packageId: source.packageId || null,
      resultMode: source.resultMode || 'server_verified',
      entryPath: source.entryPath || null,
      instructions: source.instructions,
      grade: source.grade,
      subject: source.subject,
      difficulty: source.difficulty,
      totalPoints: Number(source.totalPoints) || 0,
      settings: {
        timeLimitSeconds: Number((source.settings || {}).timeLimitSeconds) || 0,
        showScore: (source.settings || {}).showScore !== false
      },
      stages
    };
  }

  /** Validates one submitted answer against a snapshot stage. Throws on junk. */
  function sanitizeAnswer(stage, value) {
    if (!stage) fail('مرحلهٔ بازی پیدا نشد.');
    if (stage.kind === 'choice') {
      if (value == null || value === '') return null;
      const index = Number(value);
      if (!Number.isInteger(index) || index < 0 || index >= (stage.options || []).length) {
        fail('گزینهٔ انتخاب‌شده معتبر نیست.');
      }
      return index;
    }
    if (stage.kind === 'boolean') {
      if (value == null || value === '') return null;
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 1 || value === '1') return true;
      if (value === 'false' || value === 0 || value === '0') return false;
      fail('پاسخ درست/نادرست معتبر نیست.');
    }
    if (stage.kind === 'matching') {
      if (value == null) return null;
      if (typeof value !== 'object' || Array.isArray(value)) fail('پاسخ تطبیق معتبر نیست.');
      const pairIds = new Set((stage.pairs || []).map((pair) => pair.id));
      // A submitted value must be a right-column id; a pair id is not an
      // answer (it is only the legacy form of snapshots stored before
      // `rightId` existed, where `rightIdOf` falls back to the pair id).
      const rightIds = new Set((stage.pairs || []).map(rightIdOf));
      const out = {};
      Object.keys(value).forEach((key) => {
        const target = value[key];
        if (!pairIds.has(key)) fail('یکی از جفت‌های تطبیق معتبر نیست.');
        if (target == null || target === '') return;
        if (!rightIds.has(String(target))) fail('یکی از جفت‌های تطبیق معتبر نیست.');
        out[key] = String(target);
      });
      return out;
    }
    if (stage.kind === 'text') {
      if (value == null) return null;
      if (typeof value !== 'string') fail('پاسخ واژه باید متن باشد.');
      if (value.length > 500) fail('پاسخ واژه بیش از حد طولانی است.');
      return value;
    }
    fail('نوع مرحلهٔ بازی پشتیبانی نمی‌شود.');
    return null;
  }

  function gradeStage(stage, raw) {
    const points = U.roundTo(Number(stage && stage.points) || 0, 2);
    const answered = isAnswered(raw);
    const out = { stageId: stage && stage.id, answered, correct: false, earned: 0, points };
    if (!answered) return out;

    if (stage.kind === 'choice') {
      out.correct = Number(raw) === Number(stage.correctIndex);
      out.earned = out.correct ? points : 0;
      return out;
    }
    if (stage.kind === 'boolean') {
      out.correct = raw === stage.correct;
      out.earned = out.correct ? points : 0;
      return out;
    }
    if (stage.kind === 'matching') {
      const pairs = stage.pairs || [];
      const answer = raw && typeof raw === 'object' ? raw : {};
      const correctPairs = pairs.filter((pair) => answer[pair.id] === rightIdOf(pair)).length;
      out.correctPairs = correctPairs;
      out.totalPairs = pairs.length;
      out.correct = pairs.length > 0 && correctPairs === pairs.length;
      out.earned = pairs.length ? U.roundTo((points * correctPairs) / pairs.length, 2) : 0;
      return out;
    }
    if (stage.kind === 'text') {
      const given = U.normalizeAnswer(raw);
      const accepted = [stage.answer].concat(stage.accepted || []).map((value) => U.normalizeAnswer(value));
      out.correct = given.length > 0 && accepted.indexOf(given) >= 0;
      out.earned = out.correct ? points : 0;
      return out;
    }
    return out;
  }

  /** Server-authoritative grading of a whole attempt. */
  function gradeAttempt(snapshot, answers) {
    const stages = Array.isArray(snapshot && snapshot.stages) ? snapshot.stages : [];
    const byId = answers && typeof answers === 'object' ? answers : {};
    const results = stages.map((stage) => gradeStage(stage, byId[stage.id]));
    const score = U.roundTo(U.sum(results, (row) => row.earned), 2);
    const maxScore = U.roundTo(U.sum(results, (row) => row.points), 2);
    return {
      score,
      maxScore,
      correctCount: results.filter((row) => row.correct).length,
      incorrectCount: results.filter((row) => row.answered && !row.correct).length,
      unansweredCount: results.filter((row) => !row.answered).length,
      stages: results.map((row, index) => Object.assign({}, row, {
        prompt: stagePrompt(stages[index]),
        kind: stages[index].kind
      }))
    };
  }

  function rate(part, total) {
    return total > 0 ? U.roundTo((part / total) * 100, 1) : 0;
  }

  /**
   * Participation and score analytics for one assignment.
   *
   * `rosterIds` is the assigned student set; `attempts` are finalized attempt
   * rows (`status` submitted/expired) with a per-stage grading breakdown. Only
   * real persisted rows are passed in — nothing here invents a metric.
   */
  function summarizeAssignment(options) {
    const opts = options || {};
    const roster = Array.from(new Set((opts.rosterIds || []).map(String)));
    const attempts = (Array.isArray(opts.attempts) ? opts.attempts : [])
      .filter((row) => row && row.studentId && (row.status === 'submitted' || row.status === 'expired'))
      .map((row) => Object.assign({}, row, {
        score: Number(row.score) || 0,
        maxScore: Number(row.maxScore) || 0,
        attemptNumber: Number(row.attemptNumber) || 1
      }));

    const byStudent = new Map();
    attempts.forEach((row) => {
      const key = String(row.studentId);
      if (!byStudent.has(key)) byStudent.set(key, []);
      byStudent.get(key).push(row);
    });

    const latest = new Map();
    const best = new Map();
    byStudent.forEach((rows, studentId) => {
      const ordered = rows.slice().sort((a, b) => a.attemptNumber - b.attemptNumber);
      latest.set(studentId, ordered[ordered.length - 1]);
      best.set(studentId, ordered.reduce((top, row) => (row.score > top.score ? row : top), ordered[0]));
    });

    const started = new Set(attempts.map((row) => String(row.studentId)));
    const completed = new Set(Array.from(byStudent.keys()));
    const latestScores = Array.from(latest.values()).map((row) => row.score);
    const durations = Array.from(latest.values())
      .map((row) => Number(row.durationSeconds))
      .filter((value) => Number.isFinite(value) && value >= 0);
    const maxScore = Math.max(
      0,
      ...attempts.map((row) => Number(row.maxScore) || 0),
      ...(Array.isArray(opts.stages) ? opts.stages.map((stage) => Number(stage.points) || 0) : [])
    );

    const stageRows = new Map();
    attempts.forEach((row) => {
      (Array.isArray(row.stages) ? row.stages : []).forEach((stage) => {
        const key = String(stage.stageId);
        if (!stageRows.has(key)) {
          stageRows.set(key, { stageId: stage.stageId, prompt: stage.prompt || '', attempts: 0, answered: 0, correct: 0 });
        }
        const entry = stageRows.get(key);
        entry.attempts += 1;
        if (stage.answered) entry.answered += 1;
        if (stage.correct) entry.correct += 1;
      });
    });

    return {
      assigned: roster.length,
      started: started.size,
      completed: completed.size,
      notParticipated: Math.max(0, roster.length - started.size),
      participationRate: rate(started.size, roster.length),
      completionRate: rate(completed.size, roster.length),
      attemptCount: attempts.length,
      averageScore: latestScores.length ? U.roundTo(U.sum(latestScores) / latestScores.length, 1) : null,
      averagePercent: latestScores.length && maxScore > 0
        ? rate(U.sum(latestScores) / latestScores.length, maxScore)
        : null,
      highestScore: latestScores.length ? Math.max.apply(null, latestScores) : null,
      lowestScore: latestScores.length ? Math.min.apply(null, latestScores) : null,
      averageDurationSeconds: durations.length ? Math.round(U.sum(durations) / durations.length) : null,
      maxScore,
      latest: latest,
      best: best,
      stagePerformance: Array.from(stageRows.values()).map((entry) => Object.assign({}, entry, {
        rate: rate(entry.correct, entry.attempts)
      }))
    };
  }

  CM.gameEngine = {
    GAME_TYPES,
    GAME_TYPE_ORDER,
    GAME_STATUS,
    GAME_VISIBILITY,
    DIFFICULTIES,
    MAX_STAGES,
    FORMAT_LABELS,
    RESULT_MODE_LABELS,
    typeInfo,
    typeLabel,
    resultModeLabel,
    isAnswered,
    stagePrompt,
    rightIdOf,
    validateGame,
    buildSnapshot,
    toStudentSnapshot,
    sanitizeAnswer,
    gradeStage,
    gradeAttempt,
    summarizeAssignment
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.gameEngine;
})(typeof window !== 'undefined' ? window : globalThis);
