/*
 * Exam analytics: the statistical rules shared by the API and the dashboard.
 *
 * The server computes every number with these functions and the dashboard only
 * draws them, so a chart can never disagree with the stored data. Nothing here
 * invents a value: when the sample is too small, the taxonomy is incomplete or
 * the answer was graded by hand, the result says so instead of guessing.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  /** Below this many graded answer sheets a class-level claim is a hint only. */
  const MIN_SAMPLE = 5;
  /** A topic needs this many answered questions before it may be called weak. */
  const MIN_TOPIC_SAMPLE = 3;
  /** Upper/lower group comparison needs at least this many answer sheets. */
  const MIN_DISCRIMINATION_SAMPLE = 6;
  /** A single wrong option chosen this share of the time suggests a trap. */
  const DISTRACTOR_SHARE = 0.4;

  function round(value, digits) {
    return U.roundTo(value, digits === undefined ? 2 : digits);
  }

  function numeric(list) {
    return (list || [])
      .filter((value) => value !== null && value !== undefined && value !== '')
      .map(Number)
      .filter((value) => Number.isFinite(value));
  }

  /** Count, mean, median, extremes and spread of a list of scores. */
  function describe(values) {
    const list = numeric(values).sort((a, b) => a - b);
    if (!list.length) return { count: 0, mean: null, median: null, min: null, max: null, stdDev: null };
    const count = list.length;
    const mean = list.reduce((sum, value) => sum + value, 0) / count;
    const middle = Math.floor(count / 2);
    const median = count % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
    const variance = list.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / count;
    return {
      count: count,
      mean: round(mean, 2),
      median: round(median, 2),
      min: round(list[0], 2),
      max: round(list[count - 1], 2),
      stdDev: round(Math.sqrt(variance), 2)
    };
  }

  function percent(part, whole) {
    const p = Number(part) || 0;
    const w = Number(whole) || 0;
    if (w <= 0) return null;
    return round((p / w) * 100, 1);
  }

  /**
   * Percentage bands, lowest first. Each band reports how many answer sheets
   * fell into it and its share of the whole, which is what the distribution
   * chart draws.
   */
  function distribution(percentages, bands) {
    const size = Number(bands) || 5;
    const width = 100 / size;
    const list = numeric(percentages).map((value) => U.clamp(value, 0, 100));
    const out = [];
    for (let index = 0; index < size; index += 1) {
      const from = round(index * width, 0);
      const to = round((index + 1) * width, 0);
      const count = list.filter((value) => (index === size - 1 ? value >= from && value <= to : value >= from && value < to)).length;
      out.push({ from: from, to: to, count: count, share: percent(count, list.length) || 0, label: U.faNum(from) + '–' + U.faNum(to) });
    }
    return out;
  }

  /** How often each option was chosen; `choices` holds the chosen indexes. */
  function optionFrequency(choices, optionCount) {
    const counts = new Array(Math.max(0, Number(optionCount) || 0)).fill(0);
    (choices || []).forEach((indexes) => {
      if (indexes === null || indexes === undefined) return;
      (Array.isArray(indexes) ? indexes : [indexes]).forEach((index) => {
        if (index === null || index === undefined || index === '') return;
        const at = Number(index);
        if (Number.isInteger(at) && at >= 0 && at < counts.length) counts[at] += 1;
      });
    });
    return counts;
  }

  /** Accuracy level of one question, or `unknown` without enough answers. */
  function difficultyOf(accuracy, answered) {
    if (accuracy == null || Number(answered) < 3) return 'unknown';
    if (accuracy < 40) return 'hard';
    if (accuracy < 70) return 'medium';
    return 'easy';
  }

  const LEVEL_LABELS = { hard: 'دشوار', medium: 'متوسط', easy: 'آسان', unknown: 'داده کم' };

  function levelLabel(level) {
    return LEVEL_LABELS[level] || LEVEL_LABELS.unknown;
  }

  /**
   * Upper/lower 27% discrimination for one question: how much better the
   * strongest answer sheets did than the weakest. Null when the group is too
   * small to compare; a value near zero on a mid-difficulty question is the
   * signal that the question may be unclear rather than hard.
   */
  function discrimination(rows) {
    const list = (rows || [])
      .filter((row) => row && row.percentage != null && typeof row.isCorrect === 'boolean' && !row.requiresManual)
      .slice()
      .sort((a, b) => b.percentage - a.percentage);
    if (list.length < MIN_DISCRIMINATION_SAMPLE) return null;
    const size = Math.max(1, Math.round(list.length * 0.27));
    const upper = list.slice(0, size);
    const lower = list.slice(-size);
    const upperRate = upper.filter((row) => row.isCorrect).length / upper.length;
    const lowerRate = lower.filter((row) => row.isCorrect).length / lower.length;
    return round(upperRate - lowerRate, 2);
  }

  /**
   * Two independent hints that a question may be unclear: a distractor that
   * attracted a large share of the class, and a mid-difficulty question that
   * separates strong from weak answer sheets no better than chance.
   */
  function ambiguityHints(question) {
    const hints = [];
    const answered = Number(question && question.answered) || 0;
    if (!question || answered < MIN_DISCRIMINATION_SAMPLE) return hints;
    const options = Array.isArray(question.options) ? question.options : [];
    const trap = options
      .filter((option) => !option.isCorrect && answered > 0 && option.count / answered >= DISTRACTOR_SHARE)
      .sort((a, b) => b.count - a.count)[0];
    if (trap) {
      hints.push('گزینهٔ «' + trap.label + '» توسط ' + U.faNum(round((trap.count / answered) * 100, 0)) + '٪ پاسخ‌دهندگان انتخاب شده است.');
    }
    const accuracy = question.accuracy;
    if (question.discrimination != null && question.discrimination < 0.1 && accuracy != null && accuracy >= 20 && accuracy <= 80) {
      hints.push('بین پاسخ‌برگ‌های قوی و ضعیف تفاوتی در پاسخ درست دیده نمی‌شود (تمایز ' + U.faNum(question.discrimination) + ').');
    }
    return hints;
  }

  /** The taxonomy label a question is grouped under, most specific first. */
  function topicOf(question) {
    const data = (question && (question.taxonomy || question)) || {};
    const topic = String(data.topic || '').trim();
    const chapter = String(data.chapter || '').trim();
    const subject = String(data.subject || '').trim();
    return { topic: topic || chapter || subject, chapter: chapter, subject: subject };
  }

  /**
   * Accuracy per topic from per-question rows. A row is `{accuracy, answered,
   * correct, taxonomy}`; only automatically graded answers contribute.
   */
  function topicAccuracy(rows) {
    const groups = new Map();
    (rows || []).forEach((row) => {
      if (!row || row.accuracy == null) return;
      const key = topicOf(row);
      if (!key.topic) return;
      const id = [key.subject, key.chapter, key.topic].join('|');
      if (!groups.has(id)) {
        groups.set(id, { topic: key.topic, chapter: key.chapter, subject: key.subject, answered: 0, correct: 0, questions: 0, wrong: 0 });
      }
      const entry = groups.get(id);
      entry.answered += Number(row.answered) || 0;
      entry.correct += Number(row.correct) || 0;
      entry.questions += 1;
      entry.wrong += Math.max(0, (Number(row.answered) || 0) - (Number(row.correct) || 0));
    });
    return Array.from(groups.values())
      .map((entry) =>
        Object.assign(entry, {
          accuracy: entry.answered > 0 ? round((entry.correct / entry.answered) * 100, 1) : null
        })
      )
      .sort((a, b) => {
        const left = a.accuracy == null ? 101 : a.accuracy;
        const right = b.accuracy == null ? 101 : b.accuracy;
        return left - right;
      });
  }

  function actionFor(accuracy) {
    if (accuracy == null) return 'داده کافی برای پیشنهاد نیست.';
    if (accuracy < 40) return 'بازآموزی کامل مبحث با مثال پایه و سپس تمرین هدایت‌شده.';
    if (accuracy < 60) return 'مرور هدفمند مبحث و حل تمرین‌های مشابه سؤال‌های نادرست.';
    if (accuracy < 75) return 'تمرین کوتاه و رفع اشکال برای تثبیت مبحث.';
    return 'مرور سریع و تمرین پیشرفته برای تثبیت.';
  }

  /**
   * The next-session teaching plan. Every suggestion comes from a measured
   * topic weakness; when the data cannot support a suggestion the limitation is
   * reported instead of a generic recommendation.
   */
  function teachingPlan(topicRows, meta) {
    const info = meta || {};
    const limitations = [];
    const validAttempts = Number(info.validAttempts) || 0;
    const questionCount = Number(info.questionCount) || 0;
    const missingTaxonomy = Number(info.missingTaxonomy) || 0;

    if (!validAttempts) {
      limitations.push('هیچ پاسخ‌برگ معتبری برای این آزمون ثبت نشده است؛ پیشنهاد تدریس ممکن نیست.');
    } else if (validAttempts < MIN_SAMPLE) {
      limitations.push('تعداد پاسخ‌برگ معتبر (' + U.faNum(validAttempts) + ') کمتر از ' + U.faNum(MIN_SAMPLE) + ' است؛ پیشنهادها فقط نشانه‌اند.');
    }
    if (questionCount && missingTaxonomy) {
      limitations.push('برای ' + U.faNum(missingTaxonomy) + ' سؤال از ' + U.faNum(questionCount) + ' سؤال مبحث یا فصل ثبت نشده است؛ تحلیل مبحثی کامل نیست.');
    }
    if (Number(info.pendingManual) > 0) {
      limitations.push(U.faNum(info.pendingManual) + ' سؤال در انتظار تصحیح دستی است و در محاسبات وارد نشده.');
    }

    const topics = (topicRows || []).filter((row) => row && row.topic);
    const weak = topics.filter(
      (row) => row.samples >= MIN_TOPIC_SAMPLE && row.accuracy != null && row.accuracy < 75
    );
    const suggestions = weak.slice(0, 6).map((row) => ({
      topic: row.topic,
      chapter: row.chapter || '',
      subject: row.subject || '',
      accuracy: row.accuracy,
      samples: row.samples,
      wrong: row.wrong,
      action: actionFor(row.accuracy),
      reason:
        U.faNum(row.wrong) + ' پاسخ نادرست از ' + U.faNum(row.samples) + ' پاسخ در این مبحث (دقت ' + U.faNum(row.accuracy) + '٪).'
    }));

    if (validAttempts && !suggestions.length) {
      limitations.push('با دادهٔ فعلی هیچ مبحثی با نمونهٔ کافی زیر آستانهٔ ضعف (۷۵٪) نیست.');
    }

    return {
      topics: topics,
      suggestions: suggestions,
      limitations: limitations,
      confidence: validAttempts >= MIN_SAMPLE ? 'قابل اتکا' : validAttempts ? 'نمونهٔ کم' : 'بدون داده'
    };
  }

  /** Direction of a series of exam averages, lowest sample tolerance 2 points. */
  function trendOf(points) {
    const list = (points || []).filter((point) => point && point.percentage != null);
    if (list.length < 2) return { delta: null, direction: 'none' };
    const last = list[list.length - 1];
    const previous = list[list.length - 2];
    const delta = round(last.percentage - previous.percentage, 1);
    return { delta: delta, direction: delta > 2 ? 'up' : delta < -2 ? 'down' : 'flat' };
  }

  CM.analytics = {
    MIN_SAMPLE: MIN_SAMPLE,
    MIN_TOPIC_SAMPLE: MIN_TOPIC_SAMPLE,
    MIN_DISCRIMINATION_SAMPLE: MIN_DISCRIMINATION_SAMPLE,
    describe: describe,
    percent: percent,
    distribution: distribution,
    optionFrequency: optionFrequency,
    difficultyOf: difficultyOf,
    levelLabel: levelLabel,
    discrimination: discrimination,
    ambiguityHints: ambiguityHints,
    topicOf: topicOf,
    topicAccuracy: topicAccuracy,
    actionFor: actionFor,
    teachingPlan: teachingPlan,
    trendOf: trendOf
  };
})(typeof window !== 'undefined' ? window : globalThis);
