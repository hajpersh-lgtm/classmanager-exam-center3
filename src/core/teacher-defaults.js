/*
 * Teacher profile and smart default grade/class selection.
 *
 * The profile itself is stored on the server (`teacher_profiles`); this module
 * holds the client-side rules: the same national-code/phone validation the API
 * enforces, and the rule that preselects the teacher's grade and the class they
 * last worked with. Nothing here is trusted by the server.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const PERSIAN_DIGITS = /[\u06F0-\u06F9]/g;
  const ARABIC_DIGITS = /[\u0660-\u0669]/g;

  /** Persian/Arabic digits become ASCII; spaces and separators are removed. */
  function normalizeDigits(value) {
    return String(value == null ? '' : value)
      .replace(PERSIAN_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x06f0))
      .replace(ARABIC_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x0660))
      .replace(/[\s\u200c\u200f\u200e()-]/g, '');
  }

  /** Iranian national code: ten digits, not repeated, correct check digit. */
  function isValidNationalCode(value) {
    const code = normalizeDigitsOnly(value);
    if (!/^\d{10}$/.test(code)) return false;
    if (/^(\d)\1{9}$/.test(code)) return false;
    let sum = 0;
    for (let i = 0; i < 9; i += 1) sum += Number(code[i]) * (10 - i);
    const remainder = sum % 11;
    const check = Number(code[9]);
    return remainder < 2 ? check === remainder : check === 11 - remainder;
  }

  /** Digits only (no +98 rewriting), used by the national-code rule. */
  function normalizeDigitsOnly(value) {
    return String(value == null ? '' : value)
      .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
      .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
      .replace(/[\s\u200c\u200f\u200e-]/g, '');
  }

  /** Iranian mobile number as 09xxxxxxxxx; +98/0098 prefixes are normalized. */
  function normalizePhone(value) {
    return String(value == null ? '' : value)
      .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
      .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
      .replace(/[\s\u200c\u200f\u200e()-]/g, '')
      .replace(/^\+98/, '0')
      .replace(/^0098/, '0');
  }

  function isValidPhone(value) {
    return /^09\d{9}$/.test(normalizePhone(value));
  }

  // The last class the teacher picked in this session, so switching pages keeps
  // the same selection before the server preference round-trip finishes.
  let remembered = '';

  function profile(me) {
    const session = me || (CM.server && CM.server.state ? CM.server.state.session : null);
    return (session && session.profile) || {};
  }

  /** The grade chosen in the teacher profile, or '' when none is set. */
  function grade(me) {
    const p = profile(me);
    return (p && p.grade) || '';
  }

  /**
   * The default class for a list of classes the teacher may access:
   * the session's last pick, then the saved default, then the only class, then
   * the first class of the profile's grade. Never invents a class id.
   */
  function resolveClass(classes, me) {
    const list = Array.isArray(classes) ? classes.filter(Boolean) : [];
    if (!list.length) return '';
    const has = (id) => !!id && list.some((row) => row.id === id);
    if (has(remembered)) return remembered;
    const p = profile(me);
    if (has(p.defaultClassId)) return p.defaultClassId;
    if (list.length === 1) return list[0].id;
    const chosenGrade = p.grade || '';
    if (chosenGrade) {
      const match = list.find((row) => row.grade === chosenGrade);
      if (match) return match.id;
    }
    return '';
  }

  /** Records a manual selection in this session. */
  function remember(classId) {
    remembered = classId || '';
    return remembered;
  }

  // The last grade/subject pair a question was saved with. It only preselects
  // the next form: every grade and subject stays selectable.
  let rememberedGrade = '';
  let rememberedSubject = '';

  /**
   * The grade of the class the teacher is working in: the one the caller names
   * as active, or the class they last picked in this session. `''` when there is
   * no such class, so every caller can fall through to its own next source.
   */
  function activeClassGrade(context) {
    const ctx = context || {};
    const classes = (Array.isArray(ctx.classes) ? ctx.classes : []).filter(Boolean);
    const classId = ctx.activeClassId || remembered;
    if (!classId) return '';
    const active = classes.find((row) => row.id === classId);
    return (active && active.grade) || '';
  }

  /**
   * The grade a form starts with, resolved from the context the teacher is
   * already working in — never from a constant:
   *   1. the class the teacher is working on (its own grade),
   *   2. the only class of the workspace,
   *   3. the workspace default grade,
   *   4. the grade stored on the teacher profile.
   * A grade a form shows is only a starting value; changing it there never
   * rewrites any of these sources.
   */
  function defaultGrade(context) {
    const ctx = context || {};
    const classes = (Array.isArray(ctx.classes) ? ctx.classes : []).filter(Boolean);
    const active = activeClassGrade(ctx);
    if (active) return active;
    if (classes.length === 1 && classes[0].grade) return classes[0].grade;
    const workspace = ctx.workspace || {};
    const stored = (workspace.settings && workspace.settings.defaultGrade) || workspace.defaultGrade || '';
    if (stored) return stored;
    return grade(ctx.session);
  }

  /**
   * The starting grade/subject of a new question, in this order:
   *   1. the grade of the class the teacher is working in,
   *   2. the pair this teacher saved last (a stored value, so only a fallback),
   *   3. the grade the workspace or the profile already states.
   * A grade the teacher picked in an open form is never rewritten here: the
   * form owns its own selection, and this only seeds a form that has none.
   */
  function taxonomyDefaults(me, context) {
    const p = profile(me);
    // The profile's first taught subject seeds a brand-new question; a subject
    // the teacher actually saved last wins over it.
    const taught = Array.isArray(p.teachingSubjects) ? p.teachingSubjects.filter(Boolean) : [];
    const ctx = Object.assign({}, context || {}, { session: me });
    return {
      grade: activeClassGrade(ctx) || rememberedGrade || defaultGrade(ctx) || (p && p.grade) || '',
      subject: rememberedSubject || taught[0] || ''
    };
  }

  /** Remembers the pair a saved question used, so the next form starts there. */
  function rememberTaxonomy(grade, subject) {
    rememberedGrade = grade || '';
    rememberedSubject = subject || '';
  }

  /**
   * Persists the manual selection as the account's default, so the next visit
   * and the next page start from the same class. A failure here never blocks
   * the screen: the choice already applies locally.
   */
  function persist(client, classId, me) {
    remember(classId);
    const p = profile(me);
    if (p) p.defaultClassId = classId || null;
    if (!client || !client.patch) return Promise.resolve();
    return client.patch('/auth/me/preferences', { defaultClassId: classId || null }).catch(() => undefined);
  }

  CM.teacherDefaults = {
    normalizeDigits: normalizeDigitsOnly,
    normalizePhone: normalizePhone,
    isValidNationalCode: isValidNationalCode,
    isValidPhone: isValidPhone,
    profile: profile,
    grade: grade,
    resolveClass: resolveClass,
    remember: remember,
    persist: persist,
    activeClassGrade: activeClassGrade,
    defaultGrade: defaultGrade,
    taxonomyDefaults: taxonomyDefaults,
    rememberTaxonomy: rememberTaxonomy
  };
})(typeof window !== 'undefined' ? window : globalThis);
