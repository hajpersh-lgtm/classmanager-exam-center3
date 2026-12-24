/*
 * Application service layer: every business rule lives here. UI code never
 * mutates the state document directly, which keeps authorization, validation
 * and persistence in one place.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;
  const S = CM.schema;
  const G = CM.grading;
  const B = CM.backup;

  function store() {
    return CM.store;
  }

  function getState() {
    return store().getState();
  }

  function activeWorkspace(st) {
    const state = st || getState();
    return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0];
  }

  function wsId(st) {
    return activeWorkspace(st).id;
  }

  function inWorkspace(st, key) {
    const id = wsId(st);
    return (st[key] || []).filter((item) => item.workspaceId === id);
  }

  function findIn(st, key, id) {
    return inWorkspace(st, key).find((item) => item.id === id) || null;
  }

  function mustFind(st, key, id, label) {
    const item = findIn(st, key, id);
    if (!item) U.fail('NOT_FOUND', (label || 'رکورد') + ' پیدا نشد.');
    return item;
  }

  function gradingSettings(st) {
    const ws = activeWorkspace(st);
    return (ws.settings && ws.settings.grading) || S.defaultGradingSettings();
  }

  function classMap(st) {
    const map = new Map();
    inWorkspace(st, 'classes').forEach((c) => map.set(c.id, c));
    return map;
  }

  function studentMap(st) {
    const map = new Map();
    inWorkspace(st, 'students').forEach((s) => map.set(s.id, s));
    return map;
  }

  function examMap(st) {
    const map = new Map();
    inWorkspace(st, 'exams').forEach((e) => map.set(e.id, e));
    return map;
  }

  // ---------------------------------------------------------------- workspace
  function getWorkspace() {
    return U.deepClone(activeWorkspace(getState()));
  }

  function updateWorkspace(patch) {
    CM.auth.requireTeacher();
    return store().update((draft) => {
      const ws = activeWorkspace(draft);
      const input = patch || {};
      ws.name = U.safeText(input.name != null ? input.name : ws.name, S.LIMITS.maxTitle);
      ws.schoolName = U.safeText(input.schoolName != null ? input.schoolName : ws.schoolName, S.LIMITS.maxTitle);
      ws.teacherName = U.safeText(input.teacherName != null ? input.teacherName : ws.teacherName, S.LIMITS.maxName);
      ws.academicYear = U.safeText(input.academicYear != null ? input.academicYear : ws.academicYear, 20);
      ws.updatedAt = U.nowIso();
      if (!ws.name) U.fail('VALIDATION', 'نام فضای کاری الزامی است.');
      return U.deepClone(ws);
    });
  }

  function saveGradingSettings(patch) {
    CM.auth.requireTeacher();
    return store().update((draft) => {
      const ws = activeWorkspace(draft);
      ws.settings = U.mergeKeepUnknown(ws.settings, {
        grading: Object.assign({}, S.defaultGradingSettings(), (ws.settings && ws.settings.grading) || {}, patch || {})
      });
      ws.updatedAt = U.nowIso();
      return ws.settings.grading;
    });
  }

  function addSubject(name) {
    CM.auth.requireTeacher();
    const clean = U.safeText(name, 60);
    if (!clean) U.fail('VALIDATION', 'نام درس را وارد کنید.');
    return store().update((draft) => {
      const ws = activeWorkspace(draft);
      if (ws.subjects.some((s) => U.normalizeSearch(s.name) === U.normalizeSearch(clean))) {
        U.fail('DUPLICATE', 'این درس قبلاً ثبت شده است.');
      }
      const subject = { id: S.newId('subj'), name: clean };
      ws.subjects.push(subject);
      return subject;
    });
  }

  function removeSubject(id) {
    CM.auth.requireTeacher();
    return store().update((draft) => {
      const ws = activeWorkspace(draft);
      const subject = ws.subjects.find((s) => s.id === id);
      if (!subject) U.fail('NOT_FOUND', 'درس پیدا نشد.');
      const usedByExam = inWorkspace(draft, 'exams').some((e) => e.subject === subject.name);
      const usedByQuestion = inWorkspace(draft, 'questions').some((q) => q.subject === subject.name);
      if (usedByExam || usedByQuestion) {
        U.fail('IN_USE', 'این درس در آزمون یا بانک سؤال استفاده شده و حذف آن مجاز نیست.');
      }
      ws.subjects = ws.subjects.filter((s) => s.id !== id);
      return true;
    });
  }

  // ------------------------------------------------------------------ classes
  function listClasses() {
    const st = getState();
    const counts = new Map();
    inWorkspace(st, 'students').forEach((s) => {
      s.classIds.forEach((id) => counts.set(id, (counts.get(id) || 0) + 1));
    });
    return inWorkspace(st, 'classes')
      .map((c) => Object.assign({}, c, { studentCount: counts.get(c.id) || 0 }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'fa'));
  }

  function createClass(input) {
    CM.auth.requireTeacher();
    const draft = S.normalizeClassDraft(input);
    const errors = S.validateClassDraft(draft);
    if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
    return store().update((state) => {
      const exists = inWorkspace(state, 'classes').some(
        (c) => U.normalizeSearch(c.name) === U.normalizeSearch(draft.name)
      );
      if (exists) U.fail('DUPLICATE', 'کلاسی با همین نام وجود دارد.');
      const klass = U.mergeKeepUnknown(input, Object.assign({}, draft, {
        id: S.newId('class'),
        workspaceId: wsId(state),
        createdAt: U.nowIso(),
        updatedAt: U.nowIso()
      }));
      state.classes.push(klass);
      // The first class of a workspace also states that workspace's grade, so
      // every later form starts from it instead of asking the teacher again.
      // A default that is already recorded is never overwritten here.
      const ws = activeWorkspace(state);
      ws.settings = ws.settings || {};
      if (!ws.settings.defaultGrade && klass.grade && inWorkspace(state, 'classes').length === 1) {
        ws.settings.defaultGrade = klass.grade;
      }
      return klass;
    });
  }

  function updateClass(id, input) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const klass = mustFind(state, 'classes', id, 'کلاس');
      const draft = S.normalizeClassDraft(Object.assign({}, klass, input || {}));
      const errors = S.validateClassDraft(draft);
      if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
      const duplicate = inWorkspace(state, 'classes').some(
        (c) => c.id !== id && U.normalizeSearch(c.name) === U.normalizeSearch(draft.name)
      );
      if (duplicate) U.fail('DUPLICATE', 'کلاسی با همین نام وجود دارد.');
      Object.assign(klass, draft, { updatedAt: U.nowIso() });
      return klass;
    });
  }

  function deleteClass(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const klass = mustFind(state, 'classes', id, 'کلاس');
      const hasStudents = inWorkspace(state, 'students').some((s) => s.classIds.includes(id));
      const hasAssignments = inWorkspace(state, 'assignments').some((a) => a.classId === id && !a.deleted);
      if (hasStudents) U.fail('IN_USE', 'این کلاس دانش‌آموز دارد؛ ابتدا دانش‌آموزان را جابه‌جا یا حذف کنید.');
      if (hasAssignments) U.fail('IN_USE', 'برای این کلاس تخصیص فعال وجود دارد؛ ابتدا تخصیص‌ها را حذف کنید.');
      state.classes = state.classes.filter((c) => c.id !== klass.id);
      return true;
    });
  }

  // ----------------------------------------------------------------- students
  function listStudents(filters) {
    const f = filters || {};
    const st = getState();
    const classes = classMap(st);
    return inWorkspace(st, 'students')
      .filter((s) => {
        if (f.classId && !s.classIds.includes(f.classId)) return false;
        if (f.status && s.status !== f.status) return false;
        if (f.search) {
          const hay = U.normalizeSearch([s.firstName, s.lastName, s.studentCode].join(' '));
          if (!hay.includes(U.normalizeSearch(f.search))) return false;
        }
        return true;
      })
      .map((s) => Object.assign({}, s, {
        classNames: s.classIds.map((id) => (classes.get(id) ? classes.get(id).name : '—'))
      }))
      .sort((a, b) => String(a.fullName).localeCompare(String(b.fullName), 'fa'));
  }

  function nextStudentCode(st) {
    let max = 0;
    inWorkspace(st, 'students').forEach((s) => {
      const m = /^S-(\d+)$/i.exec(s.studentCode || '');
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'S-' + String(max + 1).padStart(4, '0');
  }

  function createStudent(input) {
    CM.auth.requireTeacher();
    const draft = S.normalizeStudentDraft(input);
    const errors = S.validateStudentDraft(draft);
    if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
    return store().update((state) => {
      const classIds = new Set(inWorkspace(state, 'classes').map((c) => c.id));
      draft.classIds = draft.classIds.filter((id) => classIds.has(id));
      if (!draft.classIds.length) U.fail('VALIDATION', 'کلاس انتخاب‌شده معتبر نیست.');
      if (draft.studentCode) {
        const dup = inWorkspace(state, 'students').some(
          (s) => U.normalizeSearch(s.studentCode) === U.normalizeSearch(draft.studentCode)
        );
        if (dup) U.fail('DUPLICATE', 'این کد دانش‌آموزی قبلاً ثبت شده است.');
      }
      const student = U.mergeKeepUnknown(input, Object.assign({}, draft, {
        id: S.newId('student'),
        workspaceId: wsId(state),
        studentCode: draft.studentCode || nextStudentCode(state),
        pinHash: null,
        pinSalt: null,
        createdAt: U.nowIso(),
        updatedAt: U.nowIso()
      }));
      state.students.push(student);
      return student;
    });
  }

  function updateStudent(id, input) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const student = mustFind(state, 'students', id, 'دانش‌آموز');
      const draft = S.normalizeStudentDraft(Object.assign({}, student, input || {}));
      const errors = S.validateStudentDraft(draft);
      if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
      const classIds = new Set(inWorkspace(state, 'classes').map((c) => c.id));
      draft.classIds = draft.classIds.filter((cid) => classIds.has(cid));
      if (!draft.classIds.length) U.fail('VALIDATION', 'کلاس انتخاب‌شده معتبر نیست.');
      if (draft.studentCode) {
        const dup = inWorkspace(state, 'students').some(
          (s) => s.id !== id && U.normalizeSearch(s.studentCode) === U.normalizeSearch(draft.studentCode)
        );
        if (dup) U.fail('DUPLICATE', 'این کد دانش‌آموزی قبلاً ثبت شده است.');
      }
      Object.assign(student, draft, { updatedAt: U.nowIso() });
      return student;
    });
  }

  function deleteStudent(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const student = mustFind(state, 'students', id, 'دانش‌آموز');
      const hasHistory = inWorkspace(state, 'submissions').some((s) => s.studentId === id);
      if (hasHistory) {
        U.fail('IN_USE', 'این دانش‌آموز سابقه آزمون دارد؛ به‌جای حذف، وضعیت او را «غیرفعال» کنید تا تاریخچه حفظ شود.');
      }
      state.students = state.students.filter((s) => s.id !== student.id);
      state.attempts = state.attempts.filter((a) => a.studentId !== id);
      return true;
    });
  }

  /** Async because PIN hashing uses WebCrypto; returns the updated student. */
  async function applyStudentPin(id, pin) {
    CM.auth.requireTeacher();
    if (!pin) {
      store().update((state) => {
        const student = mustFind(state, 'students', id, 'دانش‌آموز');
        student.pinHash = null;
        student.pinSalt = null;
      });
      return true;
    }
    if (String(pin).length < 4) U.fail('VALIDATION', 'رمز دانش‌آموز باید حداقل ۴ رقم باشد.');
    if (!CM.auth.supportsPin()) U.fail('UNSUPPORTED', 'امن‌سازی رمز در این مرورگر پشتیبانی نمی‌شود؛ از ورود با کد دانش‌آموزی استفاده کنید.');
    const hashed = await CM.auth.hashPin(String(pin));
    if (!hashed) U.fail('UNSUPPORTED', 'امن‌سازی رمز ناموفق بود.');
    return store().update((state) => {
      const student = mustFind(state, 'students', id, 'دانش‌آموز');
      student.pinHash = hashed.hash;
      student.pinSalt = hashed.salt;
      delete student.pendingPin;
      student.updatedAt = U.nowIso();
      return true;
    });
  }

  function importStudents(rows, options) {
    CM.auth.requireTeacher();
    const opts = options || {};
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) U.fail('VALIDATION', 'فایل یا فهرست دانش‌آموزان خالی است.');
    return store().update((state) => {
      const classId = opts.classId || (inWorkspace(state, 'classes')[0] || {}).id;
      const klass = findIn(state, 'classes', classId);
      if (!klass) U.fail('VALIDATION', 'کلاس مقصد معتبر نیست.');
      const result = { added: 0, skipped: 0, errors: [] };
      const existingCodes = new Set(inWorkspace(state, 'students').map((s) => U.normalizeSearch(s.studentCode)).filter(Boolean));
      // Two students may share a name in different classes (common in schools);
      // only a same-name record in the target class is a real duplicate.
      const namesInClass = new Set(
        inWorkspace(state, 'students')
          .filter((s) => (s.classIds || []).includes(klass.id))
          .map((s) => U.normalizeSearch(s.fullName))
      );
      list.forEach((row, index) => {
        const first = U.safeText(row.firstName || row.first || '', S.LIMITS.maxName);
        const last = U.safeText(row.lastName || row.last || '', S.LIMITS.maxName);
        const code = U.safeText(row.studentCode || row.code || '', 40);
        // A file with one «نام و نام خانوادگی» column carries the whole name in
        // `fullName`; it is kept verbatim instead of being split on the first
        // space, which would move part of a multi-part given name to the family
        // name.
        const fullName = U.safeText(row.fullName || '', S.LIMITS.maxName) || (first + ' ' + last).trim();
        if (!fullName) {
          result.errors.push({ row: index + 1, message: 'نام دانش‌آموز خالی است.' });
          return;
        }
        // Only a real ten-digit code that passes the check digit is stored; a
        // masked value («***5679») never becomes the student's national code.
        const nationalCode = isValidNationalCode(row.nationalCode) ? normalizeNationalCode(row.nationalCode) : '';
        if ((code && existingCodes.has(U.normalizeSearch(code))) || namesInClass.has(U.normalizeSearch(fullName))) {
          result.skipped += 1;
          return;
        }
        const student = {
          id: S.newId('student'),
          workspaceId: wsId(state),
          firstName: first || fullName,
          lastName: last,
          fullName: fullName,
          nationalCode: nationalCode,
          studentCode: code || nextStudentCode(state),
          classIds: [klass.id],
          status: 'active',
          pinHash: null,
          pinSalt: null,
          createdAt: U.nowIso(),
          updatedAt: U.nowIso()
        };
        state.students.push(student);
        existingCodes.add(U.normalizeSearch(student.studentCode));
        namesInClass.add(U.normalizeSearch(fullName));
        result.added += 1;
      });
      return result;
    });
  }

  /**
   * The only national code a file may carry: the last four digits behind a
   * mask. The full code stays in the authorized student list and never reaches
   * an export, a log or a URL.
   */
  function maskNationalCode(value) {
    const code = normalizeNationalCode(value);
    return code.length >= 4 ? '***' + code.slice(-4) : '';
  }

  function studentsCsv(filters) {
    // Same columns as the server export, and the national code is masked there
    // too: the offline file must not leak more than the server file does.
    const rows = [['کد دانش‌آموزی', 'نام و نام خانوادگی', 'کد ملی', 'کلاس', 'وضعیت', 'آخرین ورود']];
    listStudents(filters).forEach((s) => {
      rows.push([
        s.studentCode,
        s.fullName,
        maskNationalCode(s.nationalCode),
        s.classNames.join('، '),
        S.STUDENT_STATUS[s.status] || s.status,
        s.lastLoginAt ? U.formatDateTime(s.lastLoginAt) : ''
      ]);
    });
    return U.toCsv(rows);
  }

  /**
   * The JSON twin of studentsCsv: the same field names the server export uses,
   * so the two workspaces produce interchangeable files. The offline store
   * keeps no credential in the student record, and the national code appears
   * only in its masked form — never the full code, a hash, a salt or a token.
   */
  function studentsJson(filters) {
    return listStudents(filters).map((s) => ({
      studentCode: s.studentCode,
      fullName: s.fullName,
      nationalCodeMasked: maskNationalCode(s.nationalCode),
      className: s.classNames.join('، '),
      status: S.STUDENT_STATUS[s.status] || s.status,
      lastLoginAt: s.lastLoginAt || null
    }));
  }

  /**
   * Iranian national code, shared by the online import screen and the CSV
   * parser: Persian/Arabic digits and separators are normalized first, then the
   * ten-digit check-digit rule decides.
   */
  function normalizeNationalCode(value) {
    return String(value == null ? '' : value)
      .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
      .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
      .replace(/[\s\u200c\u200e\u200f-]/g, '');
  }

  function isValidNationalCode(value) {
    const code = normalizeNationalCode(value);
    if (!/^\d{10}$/.test(code)) return false;
    if (/^(\d)\1{9}$/.test(code)) return false;
    let sum = 0;
    for (let i = 0; i < 9; i += 1) sum += Number(code[i]) * (10 - i);
    const remainder = sum % 11;
    return Number(code[9]) === (remainder < 2 ? remainder : 11 - remainder);
  }

  function parseStudentsCsv(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return [];
    function split(line) {
      const out = [];
      let cur = '';
      let quoted = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quoted) {
          if (ch === '"' && line[i + 1] === '"') {
            cur += '"';
            i += 1;
          } else if (ch === '"') quoted = false;
          else cur += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',') {
          out.push(cur);
          cur = '';
        } else cur += ch;
      }
      out.push(cur);
      return out.map((v) => v.trim());
    }
    const header = split(lines[0]).map((h) => U.normalizeSearch(h));
    const hasHeader = header.some((h) => h.indexOf('نام') >= 0 || h.indexOf('کد') >= 0);
    const indexOf = (predicate) => header.findIndex(predicate);
    // «کد ملی» also contains «کد»; it must never be read as the student code.
    const nationalIndex = indexOf((h) => h.indexOf('ملی') >= 0 || h.indexOf('national') >= 0);
    const codeIndex = indexOf((h) => h.indexOf('کد') >= 0 && h.indexOf('ملی') < 0);
    // The export writes one «نام و نام خانوادگی» column, like the server file;
    // an import may also arrive with the two names in separate columns.
    const combinedIndex = indexOf((h) => h.indexOf('نام و') >= 0 && h.indexOf('خانوادگی') >= 0);
    const lastIndex = combinedIndex >= 0 ? -1 : indexOf((h) => h.indexOf('خانوادگی') >= 0);
    // «نام کاربری» also contains «نام»; it must never be taken as the first name.
    const firstIndex = combinedIndex >= 0
      ? -1
      : indexOf((h) => h === 'نام' || (h.indexOf('نام') >= 0 && h.indexOf('خانوادگی') < 0 && h.indexOf('کاربری') < 0));
    // The offline CSV carries only code and name. The server import also needs
    // credentials, so those two optional columns are read when the file has
    // them; the offline importer simply ignores the extra fields.
    const usernameIndex = indexOf((h) => h.indexOf('کاربری') >= 0 || h.indexOf('username') >= 0);
    const passwordIndex = indexOf((h) => h.indexOf('رمز') >= 0 || h.indexOf('گذرواژه') >= 0 || h.indexOf('password') >= 0);
    const rows = [];
    lines.slice(hasHeader ? 1 : 0).forEach((line) => {
      const cells = split(line);
      if (!cells.some(Boolean)) return;
      if (hasHeader) {
        // The raw cell decides whether the file carries a code at all: a masked
        // value («***5679», or any cell containing «*») is what our own export
        // writes, so it is dropped before normalizing instead of being read as
        // the real national code. Only a value that normalizes to ten digits and
        // passes the check-digit rule is accepted.
        const rawNational = nationalIndex >= 0 ? String(cells[nationalIndex] || '').trim() : '';
        const nationalCode = rawNational && rawNational.indexOf('*') < 0 && isValidNationalCode(rawNational)
          ? normalizeNationalCode(rawNational)
          : '';
        const combined = combinedIndex >= 0 ? String(cells[combinedIndex] || '').replace(/\s+/g, ' ').trim() : '';
        const given = firstIndex >= 0 ? cells[firstIndex] || '' : '';
        const family = lastIndex >= 0 ? cells[lastIndex] || '' : '';
        // One «نام و نام خانوادگی» column gives no reliable boundary between the
        // two names: splitting on the first space would move part of a
        // multi-part given name («علی اکبر») into the family name. The whole
        // value is kept as the student's name, so no part is guessed or lost.
        const fullName = combined || [given, family].filter(Boolean).join(' ');
        rows.push({
          studentCode: codeIndex >= 0 ? cells[codeIndex] || '' : '',
          firstName: combined || given,
          lastName: combined ? '' : family,
          fullName: fullName,
          nationalCode: nationalCode,
          username: usernameIndex >= 0 ? cells[usernameIndex] || '' : '',
          password: passwordIndex >= 0 ? cells[passwordIndex] || '' : '',
          raw: cells
        });
      } else {
        rows.push({
          firstName: cells[0] || '',
          lastName: cells[1] || '',
          fullName: [cells[0] || '', cells[1] || ''].join(' ').trim(),
          studentCode: cells[2] || '',
          nationalCode: '',
          raw: cells
        });
      }
    });
    return rows;
  }

  // ---------------------------------------------------------------- questions
  function listQuestions(filters) {
    const f = filters || {};
    const st = getState();
    const key = (value) => U.normalizeSearch(value || '');
    const rows = inWorkspace(st, 'questions')
      .filter((q) => {
        // Classification filters compare normalized keys, so an old question
        // spelled "رياضي" still matches "ریاضی".
        if (f.subject && key(q.subject) !== key(f.subject)) return false;
        if (f.grade && key(q.grade) !== key(f.grade)) return false;
        if (f.branch && key(q.branch) !== key(f.branch)) return false;
        if (f.field && key(q.field) !== key(f.field)) return false;
        if (f.chapter && key(q.chapter) !== key(f.chapter)) return false;
        if (f.topic && key(q.topic) !== key(f.topic)) return false;
        if (f.type && q.type !== f.type) return false;
        if (f.difficulty && key(q.difficulty) !== key(f.difficulty)) return false;
        if (f.skill && key(q.skill) !== key(f.skill)) return false;
        if (f.tag && !(q.tags || []).some((tag) => key(tag).includes(key(f.tag)))) return false;
        if (f.search) {
          const hay = key([q.text, q.chapter, q.topic, q.skill, q.explanation, (q.tags || []).join(' ')].join(' '));
          if (!hay.includes(key(f.search))) return false;
        }
        return true;
      });
    const sort = f.sort || 'updated';
    if (sort === 'newest') rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    else if (sort === 'oldest') rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    else if (sort === 'text') rows.sort((a, b) => key(a.text).localeCompare(key(b.text)));
    else rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return rows;
  }

  /**
   * A grouped true/false question's statements are part of what it asks, so two
   * questions with the same prompt but different statements are different
   * questions. The signature keeps the statement texts, their answers and their
   * marks, so a warning is raised only for a real duplicate.
   */
  function statementSignature(question) {
    const rows = Array.isArray(question && question.statements) ? question.statements : [];
    if (!rows.length) return '';
    return rows
      .filter((row) => row && typeof row === 'object')
      .map((row) => [
        U.normalizeSearch(row.text != null ? row.text : row.statement),
        row.correct === true ? '1' : row.correct === false ? '0' : '?',
        Number(row.points) || 0
      ].join('|'))
      .join('~');
  }

  function findDuplicateQuestion(draft, excludeId) {
    const signature = statementSignature(draft);
    return inWorkspace(getState(), 'questions').find(
      (q) =>
        q.id !== excludeId &&
        U.normalizeSearch(q.subject) === U.normalizeSearch(draft.subject) &&
        U.normalizeSearch(q.text) === U.normalizeSearch(draft.text) &&
        statementSignature(q) === signature
    );
  }

  function saveQuestion(input, id) {
    CM.auth.requireTeacher();
    const draft = S.normalizeQuestionDraft(input);
    const errors = S.validateQuestionDraft(draft);
    if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
    // Canonicalize against the offline catalog (standard + workspace entries) so
    // a spelling variant reuses the existing category instead of creating one.
    const T = CM.taxonomy;
    const before = getState();
    const catalog = T.workspaceCatalog(activeWorkspace(before), inWorkspace(before, 'questions'));
    const grade = T.resolveName(T.gradeNames(catalog), draft.grade) || draft.grade;
    const subject = T.resolveName(T.subjectsForGrade(grade, catalog), draft.subject) || draft.subject;
    const chapter = T.resolveName(T.chaptersFor(subject, grade, catalog), draft.chapter) || draft.chapter;
    const topic = draft.topic ? T.resolveName(T.topicsFor(subject, catalog), draft.topic) || draft.topic : '';
    const classified = Object.assign({}, draft, { grade: grade, subject: subject, chapter: chapter, topic: topic }, T.classification({ grade: grade, subject: subject, chapter: chapter, topic: topic }));
    return store().update((state) => {
      const existing = id ? mustFind(state, 'questions', id, 'سؤال') : null;
      // A topic the teacher typed is remembered in the workspace, so it can be
      // reused after a reload without creating a duplicate.
      const wsRow = state.workspaces.find((w) => w.id === wsId(state));
      if (wsRow && topic) {
        wsRow.settings = wsRow.settings || {};
        const savedTopics = Array.isArray(wsRow.settings.topics) ? wsRow.settings.topics : [];
        const key = T.normalizeTopic(topic);
        if (!savedTopics.some((row) => row && T.normalizeTopic(row.name) === key && (row.subject || '') === subject)) {
          savedTopics.push({ subject: subject, name: topic });
        }
        wsRow.settings.topics = savedTopics;
      }
      const question = U.mergeKeepUnknown(existing || input, Object.assign({}, classified, {
        id: existing ? existing.id : S.newId('bankq'),
        workspaceId: wsId(state),
        version: existing ? (Number(existing.version) || 1) + 1 : 1,
        createdAt: existing ? existing.createdAt : U.nowIso(),
        updatedAt: U.nowIso()
      }));
      if (existing) {
        const index = state.questions.findIndex((q) => q.id === existing.id);
        state.questions[index] = question;
      } else {
        state.questions.push(question);
      }
      return question;
    });
  }

  function deleteQuestion(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const question = mustFind(state, 'questions', id, 'سؤال');
      state.questions = state.questions.filter((q) => q.id !== question.id);
      return true;
    });
  }

  /**
   * Remembers a topic in the workspace so it is reusable after a reload. An
   * equivalent topic (spacing/letter variants) is reused, never duplicated.
   */
  function saveTopic(subject, name) {
    CM.auth.requireTeacher();
    const T = CM.taxonomy;
    const value = String(name || '').trim();
    if (!value) U.fail('VALIDATION', 'نام مبحث را وارد کنید.');
    return store().update((state) => {
      const ws = activeWorkspace(state);
      ws.settings = ws.settings || {};
      const list = Array.isArray(ws.settings.topics) ? ws.settings.topics : [];
      const catalog = T.workspaceCatalog(ws, inWorkspace(state, 'questions'));
      const canonical = T.resolveName(T.topicsFor(subject, catalog), value) || value;
      const key = T.normalizeTopic(canonical);
      if (!list.some((row) => row && T.normalizeTopic(row.name) === key && (row.subject || '') === subject)) {
        list.push({ subject: subject, name: canonical });
      }
      ws.settings.topics = list;
      ws.updatedAt = U.nowIso();
      return canonical;
    });
  }

  // -------------------------------------------------------------------- exams
  function listExams(filters) {
    const f = filters || {};
    const st = getState();
    const assignments = inWorkspace(st, 'assignments').filter((a) => !a.deleted);
    return inWorkspace(st, 'exams')
      .filter((ex) => {
        if (f.status && ex.status !== f.status) return false;
        if (f.subject && ex.subject !== f.subject) return false;
        if (f.grade && ex.grade !== f.grade) return false;
        if (f.search) {
          const hay = U.normalizeSearch([ex.title, ex.subject, ex.chapter, ex.topic].join(' '));
          if (!hay.includes(U.normalizeSearch(f.search))) return false;
        }
        return true;
      })
      .map((ex) => Object.assign({}, ex, {
        assignmentCount: assignments.filter((a) => a.examId === ex.id).length
      }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  function getExam(id) {
    const exam = findIn(getState(), 'exams', id);
    return exam ? U.deepClone(exam) : null;
  }

  function saveExam(input, id) {
    CM.auth.requireTeacher();
    const draft = S.normalizeExamDraft(input);
    draft.questions = draft.questions.map((q, index) => Object.assign({}, q, { order: index }));
    draft.totalScore = U.roundTo(U.sum(draft.questions, (q) => q.points), 2);
    const errors = S.validateExamDraft(draft, { requireQuestions: draft.status === 'published' });
    if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
    return store().update((state) => {
      const existing = id ? mustFind(state, 'exams', id, 'آزمون') : null;
      const now = U.nowIso();
      const exam = U.mergeKeepUnknown(existing || input, Object.assign({}, draft, {
        id: existing ? existing.id : S.newId('exam'),
        workspaceId: wsId(state),
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now,
        publishedAt: draft.status === 'published' ? (existing && existing.publishedAt) || now : null,
        archivedAt: draft.status === 'archived' ? (existing && existing.archivedAt) || now : null
      }));
      if (existing) {
        const index = state.exams.findIndex((e) => e.id === existing.id);
        state.exams[index] = exam;
      } else {
        state.exams.push(exam);
      }
      return exam;
    });
  }

  function setExamStatus(id, status) {
    CM.auth.requireTeacher();
    if (!S.EXAM_STATUS[status]) U.fail('VALIDATION', 'وضعیت آزمون معتبر نیست.');
    return store().update((state) => {
      const exam = mustFind(state, 'exams', id, 'آزمون');
      if (status === 'published') {
        const draft = S.normalizeExamDraft(Object.assign({}, exam, { status: 'published' }));
        const errors = S.validateExamDraft(draft, { requireQuestions: true });
        if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
        exam.status = 'published';
        exam.publishedAt = exam.publishedAt || U.nowIso();
        exam.archivedAt = null;
      } else if (status === 'archived') {
        exam.status = 'archived';
        exam.archivedAt = U.nowIso();
        let deactivated = 0;
        state.assignments.forEach((a) => {
          if (a.examId === exam.id && !a.deleted && a.active) {
            a.active = false;
            a.updatedAt = U.nowIso();
            deactivated += 1;
          }
        });
        exam.updatedAt = U.nowIso();
        return { exam: U.deepClone(exam), deactivated: deactivated };
      } else {
        exam.status = 'draft';
        exam.publishedAt = null;
        exam.archivedAt = null;
      }
      exam.updatedAt = U.nowIso();
      return { exam: U.deepClone(exam), deactivated: 0 };
    });
  }

  function duplicateExam(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const source = mustFind(state, 'exams', id, 'آزمون');
      const now = U.nowIso();
      const copy = U.mergeKeepUnknown(source, Object.assign({}, U.deepClone(source), {
        id: S.newId('exam'),
        workspaceId: wsId(state),
        title: U.safeText(source.title + ' (کپی)', S.LIMITS.maxTitle),
        status: 'draft',
        questions: source.questions.map((q) => Object.assign({}, q, { id: S.newId('examq') })),
        publishedAt: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now
      }));
      state.exams.push(copy);
      return copy;
    });
  }

  function deleteExam(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const exam = mustFind(state, 'exams', id, 'آزمون');
      const assignments = inWorkspace(state, 'assignments').filter((a) => a.examId === id && !a.deleted);
      if (assignments.length) {
        U.fail('IN_USE', 'برای این آزمون تخصیص ثبت شده است؛ ابتدا تخصیص‌ها را حذف یا بایگانی کنید.');
      }
      const hasSubmissions = inWorkspace(state, 'submissions').some((s) => s.examId === id);
      if (hasSubmissions) {
        exam.status = 'archived';
        exam.archivedAt = U.nowIso();
        exam.updatedAt = U.nowIso();
        return { archived: true, exam: U.deepClone(exam) };
      }
      state.exams = state.exams.filter((e) => e.id !== id);
      state.attempts = state.attempts.filter((a) => a.examId !== id);
      return { archived: false };
    });
  }

  function reorderExamQuestions(id, orderedIds) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const exam = mustFind(state, 'exams', id, 'آزمون');
      const map = new Map(exam.questions.map((q) => [q.id, q]));
      const next = [];
      (orderedIds || []).forEach((qid) => {
        if (map.has(qid)) {
          next.push(map.get(qid));
          map.delete(qid);
        }
      });
      map.forEach((q) => next.push(q));
      exam.questions = next.map((q, index) => Object.assign({}, q, { order: index }));
      exam.updatedAt = U.nowIso();
      return exam;
    });
  }

  /** Appends bank questions to an existing exam as immutable snapshots. */
  function addQuestionsToExam(examId, bankQuestionIds) {
    CM.auth.requireTeacher();
    const ids = Array.isArray(bankQuestionIds) ? bankQuestionIds : [];
    if (!ids.length) U.fail('VALIDATION', 'هیچ سؤالی انتخاب نشده است.');
    return store().update((state) => {
      const exam = mustFind(state, 'exams', examId, 'آزمون');
      let added = 0;
      let skipped = 0;
      ids.forEach((id) => {
        const source = findIn(state, 'questions', id);
        if (!source) {
          skipped += 1;
          return;
        }
        if (exam.questions.some((q) => q.sourceQuestionId === source.id)) {
          skipped += 1;
          return;
        }
        exam.questions.push(S.snapshotFromBankQuestion(source, Number(source.points) || 1));
        added += 1;
      });
      if (added) {
        exam.questions = exam.questions.map((q, index) => Object.assign({}, q, { order: index }));
        exam.totalScore = U.roundTo(U.sum(exam.questions, (q) => q.points), 2);
        exam.updatedAt = U.nowIso();
      }
      return { added: added, skipped: skipped, exam: U.deepClone(exam) };
    });
  }

  function shuffleIds(ids) {
    const list = ids.slice();
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = list[i];
      list[i] = list[j];
      list[j] = tmp;
    }
    return list;
  }

  /**
   * A display order for the right column in which no item sits next to the left
   * row it answers.
   *
   * Pairs are stored in the order the teacher entered them, so showing the
   * right column in that order would hand the pairing to the student by
   * position alone — independent ids would not help. Every row must move, not
   * only the two ends, so a reversal is not enough: a shuffled question gets a
   * random order with no row in its own place, and a fixed one is shifted by
   * one, which stays stable across re-renders and still never lines up.
   */
  function rightColumnOrder(ids, shuffleIt) {
    if (ids.length < 2) return ids.slice();
    const movesEveryRow = (order) => order.every((id, index) => id !== ids[index]);
    if (shuffleIt) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const order = shuffleIds(ids);
        if (movesEveryRow(order)) return order;
      }
    }
    return ids.slice(1).concat(ids[0]);
  }

  /**
   * Right-column order for a matching question. An attempt snapshot stores its
   * own order so a resumed attempt shows exactly the same layout; a preview
   * derives one from the question configuration.
   */
  function matchingRightOrder(question) {
    const pairs = Array.isArray(question.pairs) ? question.pairs.filter((pair) => pair && pair.id) : [];
    const ids = pairs.map((pair) => pair.id);
    const stored = Array.isArray(question.rightOrder) ? question.rightOrder : null;
    if (stored && stored.length === ids.length && ids.every((id) => stored.indexOf(id) >= 0)) return stored.slice();
    return rightColumnOrder(ids, question.shuffleRight === true);
  }

  function studentQuestion(q, index) {
    // A grouped true/false question is delivered statement by statement, so the
    // student answers each statement on its own instead of one ✓/✗ pair.
    const statements = q.type === 'tf' && Array.isArray(q.statements)
      ? q.statements.filter((row) => row && row.id)
      : [];
    const out = {
      id: q.id,
      order: index,
      type: q.type,
      text: q.text,
      points: Number(q.points) || 0,
      options: q.type === 'mcq' || q.type === 'multi'
        ? (q.options || []).slice()
        : q.type === 'tf' && !statements.length ? ['درست', 'نادرست'] : []
    };
    // The statement ids, texts and marks are what the student answers, so they
    // travel; the correct answers never do.
    if (statements.length) {
      out.statements = statements.map((row, statementIndex) => ({
        id: row.id,
        order: statementIndex,
        text: row.text,
        points: Number(row.points) || 0
      }));
    }
    if (q.type === 'matching') {
      const pairs = Array.isArray(q.pairs) ? q.pairs.filter((pair) => pair && pair.id) : [];
      const byId = new Map(pairs.map((pair) => [pair.id, pair]));
      out.pairs = pairs.map((pair) => ({ id: pair.id, left: pair.left }));
      // The right column is identified by its own opaque id: the student never
      // receives anything that ties a right item to the pair it completes.
      out.rightOptions = matchingRightOrder(q)
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((pair) => ({ id: S.matchingRightId(pair), text: pair.right }));
      out.shuffleRight = q.shuffleRight === true;
    }
    // The server snapshot carries both image shapes to the student; the offline
    // projection keeps the same contract so the offline preview and runner show
    // the question image too.
    if (q.mediaUrl) out.mediaUrl = q.mediaUrl;
    if (Array.isArray(q.assets) && q.assets.length) out.assets = q.assets;
    // The student must read the same formulas the teacher published; the
    // sources are not an answer key, so they travel in the student projection.
    if (Array.isArray(q.formulas) && q.formulas.length) out.formulas = q.formulas.slice();
    return out;
  }

  /** Student-safe projection: no answer keys, no explanations. */
  function toStudentExam(exam) {
    return {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      grade: exam.grade,
      type: exam.type,
      instructions: exam.instructions || '',
      duration: Number(exam.duration) || 0,
      totalScore: Number(exam.totalScore) || 0,
      questions: (exam.questions || []).map(studentQuestion)
    };
  }

  /**
   * The stored attempt keeps the full question snapshot (needed for grading);
   * anything returned to the student surface is stripped of answer keys.
   */
  function safeAttempt(attempt) {
    const copy = U.deepClone(attempt);
    copy.examSnapshot = toStudentExam(attempt.examSnapshot || { questions: [] });
    return copy;
  }

  /**
   * A result becomes visible to the student only for practice work or work the
   * teacher has finalized. A submission with no assignment (legacy 0.7.0 data,
   * a deleted assignment, or a manually crafted record) is NOT practice: its
   * partial marks must stay hidden until an explicit grading pass marks it
   * `graded`.
   */
  function submissionReleased(st, submission) {
    if (!submission) return false;
    const assignment = submission.assignmentId
      ? inWorkspace(st, 'assignments').find((a) => a.id === submission.assignmentId)
      : null;
    if (assignment && assignment.type === 'practice') return true;
    return submission.status === 'graded';
  }

  /**
   * Student-facing projection of a submission. The stored record keeps the
   * full snapshot (needed for grading); the student only ever receives their
   * own answers, without answer keys, correctness or marks before release.
   */
  function toStudentSubmission(st, submission) {
    if (!submission) return null;
    const released = submissionReleased(st, submission);
    return {
      id: submission.id,
      examTitle: submission.examTitle,
      status: submission.status,
      submittedAt: submission.submittedAt,
      manualPending: !!submission.manualPending,
      released: released,
      earned: released ? submission.earned : null,
      total: released ? submission.total : null,
      feedback: released ? submission.feedback || '' : '',
      answers: (submission.answers || []).map((a) => ({
        questionId: a.questionId,
        questionText: a.questionText,
        type: a.type,
        answer: a.answer,
        points: a.points,
        isCorrect: released ? a.isCorrect : null,
        earned: released ? a.earned : null,
        feedback: released ? a.feedback || '' : ''
      }))
    };
  }

  function previewExam(id) {
    const exam = findIn(getState(), 'exams', id);
    if (!exam) U.fail('NOT_FOUND', 'آزمون پیدا نشد.');
    return toStudentExam(exam);
  }

  // -------------------------------------------------------------- assignments
  function listAssignments(filters) {
    const f = filters || {};
    const st = getState();
    const exams = examMap(st);
    const classes = classMap(st);
    return inWorkspace(st, 'assignments')
      .filter((a) => {
        if (a.deleted) return false;
        if (f.examId && a.examId !== f.examId) return false;
        if (f.classId && a.classId !== f.classId) return false;
        if (f.active === true && !a.active) return false;
        if (f.active === false && a.active) return false;
        return true;
      })
      .map((a) => Object.assign({}, a, {
        examTitle: exams.get(a.examId) ? exams.get(a.examId).title : 'آزمون حذف‌شده',
        examStatus: exams.get(a.examId) ? exams.get(a.examId).status : null,
        className: classes.get(a.classId) ? classes.get(a.classId).name : 'کلاس حذف‌شده',
        stats: assignmentStatsFrom(st, a)
      }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function assignmentStatsFrom(st, assignment) {
    const students = inWorkspace(st, 'students').filter(
      (s) => s.classIds.includes(assignment.classId) && s.status === 'active'
    );
    const attempts = inWorkspace(st, 'attempts').filter((a) => a.assignmentId === assignment.id);
    const submissions = inWorkspace(st, 'submissions').filter((s) => s.assignmentId === assignment.id);
    const submittedStudents = new Set(submissions.map((s) => s.studentId));
    const startedStudents = new Set(attempts.map((a) => a.studentId));
    const pending = submissions.filter((s) => s.manualPending).length;
    return {
      studentCount: students.length,
      started: startedStudents.size,
      submitted: submittedStudents.size,
      graded: submissions.length - pending,
      pending: pending,
      completion: students.length ? U.roundTo((submittedStudents.size / students.length) * 100, 1) : 0
    };
  }

  function assignmentStats(id) {
    const assignment = findIn(getState(), 'assignments', id);
    if (!assignment) U.fail('NOT_FOUND', 'تخصیص پیدا نشد.');
    return assignmentStatsFrom(getState(), assignment);
  }

  function createAssignment(input) {
    CM.auth.requireTeacher();
    const draft = S.normalizeAssignmentDraft(input);
    const st = getState();
    const exam = draft.examId ? findIn(st, 'exams', draft.examId) : null;
    const klass = draft.classId ? findIn(st, 'classes', draft.classId) : null;
    const errors = S.validateAssignmentDraft(draft, exam, klass);
    if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
    return store().update((state) => {
      const assignment = U.mergeKeepUnknown(input, Object.assign({}, draft, {
        id: S.newId('assignment'),
        workspaceId: wsId(state),
        deleted: false,
        createdAt: U.nowIso(),
        updatedAt: U.nowIso()
      }));
      state.assignments.push(assignment);
      return assignment;
    });
  }

  function updateAssignment(id, input) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const assignment = mustFind(state, 'assignments', id, 'تخصیص');
      const draft = S.normalizeAssignmentDraft(Object.assign({}, assignment, input || {}));
      const exam = draft.examId ? findIn(state, 'exams', draft.examId) : null;
      const klass = draft.classId ? findIn(state, 'classes', draft.classId) : null;
      const errors = S.validateAssignmentDraft(draft, exam, klass);
      if (errors.length) U.fail('VALIDATION', errors[0], { errors: errors });
      const hasAttempts = inWorkspace(state, 'attempts').some((a) => a.assignmentId === id);
      if (hasAttempts && (draft.examId !== assignment.examId || draft.classId !== assignment.classId)) {
        U.fail('IN_USE', 'این تخصیص پاسخ ثبت‌شده دارد؛ آزمون و کلاس آن قابل تغییر نیست.');
      }
      if (!assignment.active && draft.active && exam && exam.status !== 'published') {
        U.fail('VALIDATION', 'برای فعال‌سازی، آزمون باید منتشرشده باشد.');
      }
      Object.assign(assignment, draft, { updatedAt: U.nowIso() });
      return assignment;
    });
  }

  function setAssignmentActive(id, active) {
    return updateAssignment(id, { active: !!active });
  }

  function deleteAssignment(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const assignment = mustFind(state, 'assignments', id, 'تخصیص');
      assignment.deleted = true;
      assignment.active = false;
      assignment.deletedAt = U.nowIso();
      assignment.updatedAt = U.nowIso();
      return true;
    });
  }

  // ------------------------------------------------------------- student side
  function findStudentByCode(code) {
    const clean = U.normalizeSearch(code);
    if (!clean) return null;
    return inWorkspace(getState(), 'students').find(
      (s) => U.normalizeSearch(s.studentCode) === clean || U.normalizeSearch(s.fullName) === clean
    );
  }

  async function signInStudent(code, pin) {
    const student = findStudentByCode(code);
    if (!student) U.fail('INVALID_CREDENTIALS', 'دانش‌آموزی با این کد پیدا نشد.');
    if (student.status !== 'active') U.fail('INACTIVE', 'حساب این دانش‌آموز غیرفعال است.');
    if (student.pinHash) {
      if (!pin) U.fail('INVALID_CREDENTIALS', 'رمز دانش‌آموزی را وارد کنید.');
      const ok = await CM.auth.verifyPin(String(pin), student.pinHash, student.pinSalt);
      if (!ok) U.fail('INVALID_CREDENTIALS', 'رمز دانش‌آموزی درست نیست.');
    }
    CM.auth.setStudent(student.id);
    return U.deepClone(student);
  }

  function signOutStudent() {
    CM.auth.setStudent(null);
  }

  /**
   * Monotonic clock for an attempt. The device clock can be moved backwards to
   * gain time, so the effective time never falls before the last moment this
   * attempt was seen (or its start). A forward jump is honoured — it can only
   * shorten an attempt, never extend it.
   */
  function effectiveNow(attempt, now) {
    const last = attempt && (U.parseDate(attempt.lastSeenAt) || U.parseDate(attempt.startedAt));
    return last && last.getTime() > now.getTime() ? last : now;
  }

  function availabilityOf(assignment, exam, now) {
    if (!assignment || assignment.deleted || !assignment.active) return 'inactive';
    if (!exam || exam.status !== 'published' || !Array.isArray(exam.questions) || !exam.questions.length) {
      return 'unavailable';
    }
    const start = U.parseDate(assignment.startsAt);
    const due = U.parseDate(assignment.dueAt);
    if (start && now.getTime() < start.getTime()) return 'upcoming';
    if (due && now.getTime() > due.getTime()) return 'expired';
    return 'available';
  }

  function studentAssignments(studentId, nowValue) {
    CM.auth.requireStudent(studentId);
    const st = getState();
    const now = nowValue ? new Date(nowValue) : new Date();
    const student = findIn(st, 'students', studentId);
    if (!student) U.fail('NOT_FOUND', 'دانش‌آموز پیدا نشد.');
    const exams = examMap(st);
    return inWorkspace(st, 'assignments')
      .filter((a) => !a.deleted && a.active && student.classIds.includes(a.classId))
      .map((a) => {
        const exam = exams.get(a.examId);
        const availability = availabilityOf(a, exam, now);
        if (availability === 'unavailable' || availability === 'inactive') return null;
        const attempt = inWorkspace(st, 'attempts')
          .filter((x) => x.assignmentId === a.id && x.studentId === studentId && x.status === 'in_progress')
          .sort((x, y) => String(y.startedAt).localeCompare(String(x.startedAt)))[0] || null;
        const submissions = inWorkspace(st, 'submissions').filter(
          (s) => s.assignmentId === a.id && s.studentId === studentId
        );
        const latest = submissions.sort((x, y) => String(y.submittedAt).localeCompare(String(x.submittedAt)))[0] || null;
        const canStart =
          availability === 'available' &&
          (a.type === 'practice' || !latest) &&
          (!attempt || (attempt.expiresAt && new Date(attempt.expiresAt) > now));
        return {
          assignment: U.deepClone(a),
          exam: exam ? toStudentExam(exam) : null,
          availability: availability,
          attempt: attempt ? { id: attempt.id, expiresAt: attempt.expiresAt, lastSavedAt: attempt.lastSavedAt } : null,
          submission: latest ? {
            id: latest.id,
            status: latest.status,
            submittedAt: latest.submittedAt,
            released: submissionReleased(st, latest),
            earned: submissionReleased(st, latest) ? latest.earned : null,
            total: submissionReleased(st, latest) ? latest.total : null,
            manualPending: latest.manualPending
          } : null,
          canStart: canStart,
          attemptCount: submissions.length
        };
      })
      .filter(Boolean)
      .sort((a, b) => String(a.assignment.startsAt).localeCompare(String(b.assignment.startsAt)));
  }

  function sanitizeAnswerValue(question, value) {
    if (question.type === 'mcq') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n >= (question.options || []).length) return '';
      return n;
    }
    if (question.type === 'multi') {
      const count = (question.options || []).length;
      const list = Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]);
      const out = [];
      list.forEach((item) => {
        const n = Number(item);
        if (Number.isInteger(n) && n >= 0 && n < count && out.indexOf(n) < 0) out.push(n);
      });
      return out.sort((a, b) => a - b);
    }
    if (question.type === 'matching') {
      const pairs = Array.isArray(question.pairs) ? question.pairs : [];
      const leftIds = new Set(pairs.map((pair) => pair.id));
      // Only the right column's own ids are accepted: the pair ids are not
      // answers, so a payload that echoes one back is dropped here.
      const rightIds = new Set(pairs.map((pair) => S.matchingRightId(pair)));
      const out = {};
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        Object.keys(value).forEach((leftId) => {
          const rightId = value[leftId];
          if (leftIds.has(leftId) && rightIds.has(rightId)) out[leftId] = rightId;
        });
      }
      return out;
    }
    if (question.type === 'tf') {
      const statements = Array.isArray(question.statements)
        ? question.statements.filter((row) => row && row.id)
        : [];
      if (statements.length) {
        // A grouped question is answered statement by statement: the stored
        // value is a map keyed by statement id, and a statement the student
        // skipped is simply absent. Both the nested shape and the bare map are
        // accepted, and a value outside the known statement ids is dropped.
        const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        const map = source && source.statements && typeof source.statements === 'object' && !Array.isArray(source.statements)
          ? source.statements
          : source;
        const out = {};
        if (map) {
          statements.forEach((row) => {
            const given = map[row.id];
            if (given === true || given === 'true' || given === 'درست') out[row.id] = true;
            else if (given === false || given === 'false' || given === 'نادرست') out[row.id] = false;
          });
        }
        return out;
      }
      if (value === true || value === 'true') return true;
      if (value === false || value === 'false') return false;
      return '';
    }
    if (question.type === 'numeric') return U.safeText(value, 60);
    return U.safeText(value, S.LIMITS.maxAnswerText);
  }

  function finalizeAttempt(draft, attempt, assignment, options) {
    const opts = options || {};
    const now = opts.now || new Date();
    if (attempt.status === 'submitted' && attempt.submissionId) {
      const existing = draft.submissions.find((s) => s.id === attempt.submissionId);
      if (existing) return { submission: existing };
    }
    if (opts.auto && assignment && assignment.deadlinePolicy === 'block') {
      attempt.status = 'expired';
      attempt.expiredAt = now.toISOString();
      attempt.lastSavedAt = attempt.lastSavedAt || null;
      return { blocked: true, submission: null };
    }
    const snapshot = attempt.examSnapshot || { questions: [], totalScore: 0 };
    const answers = G.gradeAttemptQuestions(snapshot.questions, attempt.answers || {}, gradingSettings(draft));
    const summary = G.summarizeAnswers(answers);
    const student = draft.students.find((s) => s.id === attempt.studentId);
    const submission = {
      id: S.newId('submission'),
      workspaceId: attempt.workspaceId,
      assignmentId: attempt.assignmentId,
      attemptId: attempt.id,
      examId: attempt.examId,
      examTitle: U.safeText(snapshot.title || '', S.LIMITS.maxTitle),
      examSnapshot: U.deepClone(snapshot),
      studentId: attempt.studentId,
      studentName: student ? student.fullName : '',
      classId: attempt.classId,
      answers: answers,
      earned: summary.earned,
      total: summary.total,
      correctCount: summary.correctCount,
      incorrectCount: summary.incorrectCount,
      unansweredCount: summary.unansweredCount,
      autoCount: summary.autoCount,
      manualCount: summary.manualCount,
      manualPending: summary.manualPending,
      status: summary.status,
      feedback: '',
      startedAt: attempt.startedAt,
      submittedAt: now.toISOString(),
      gradedAt: null,
      autoSubmitted: !!opts.auto
    };
    draft.submissions.push(submission);
    attempt.status = 'submitted';
    attempt.submittedAt = submission.submittedAt;
    attempt.submissionId = submission.id;
    attempt.autoSubmitted = !!opts.auto;
    return { submission: submission };
  }

  function startAttempt(assignmentId, studentId, nowValue) {
    CM.auth.requireStudent(studentId);
    const now = nowValue ? new Date(nowValue) : new Date();
    return store().update((draft) => {
      const student = draft.students.find(
        (s) => s.id === studentId && s.workspaceId === wsId(draft) && s.status === 'active'
      );
      if (!student) U.fail('NOT_FOUND', 'دانش‌آموز فعال پیدا نشد.');
      const assignment = draft.assignments.find(
        (a) => a.id === assignmentId && a.workspaceId === wsId(draft) && !a.deleted
      );
      if (!assignment || !assignment.active) U.fail('UNAVAILABLE', 'این تخصیص در دسترس نیست.');
      if (!student.classIds.includes(assignment.classId)) {
        U.fail('FORBIDDEN', 'این آزمون برای کلاس شما تخصیص نیافته است.');
      }
      const exam = draft.exams.find((e) => e.id === assignment.examId && e.workspaceId === wsId(draft));
      const availability = availabilityOf(assignment, exam, now);
      if (availability === 'upcoming') U.fail('NOT_STARTED', 'زمان شروع این آزمون هنوز نرسیده است.');
      if (availability === 'expired') U.fail('EXPIRED', 'مهلت این آزمون به پایان رسیده است.');
      if (availability !== 'available') U.fail('UNAVAILABLE', 'این آزمون در حال حاضر در دسترس نیست.');

      const attempts = draft.attempts.filter(
        (a) => a.assignmentId === assignment.id && a.studentId === studentId
      );
      const inProgress = attempts.find((a) => a.status === 'in_progress');
      if (inProgress) {
        const inProgressNow = effectiveNow(inProgress, now);
        if (inProgress.expiresAt && new Date(inProgress.expiresAt) <= inProgressNow) {
          const closed = finalizeAttempt(draft, inProgress, assignment, { auto: true, now: inProgressNow });
          if (closed.submission) return { expired: true, submission: toStudentSubmission(draft, closed.submission) };
          if (assignment.type === 'graded') U.fail('EXPIRED', 'زمان این آزمون به پایان رسیده است.');
        } else {
          return { attempt: safeAttempt(inProgress), resumed: true };
        }
      }
      const previousSubmission = draft.submissions.find(
        (s) => s.assignmentId === assignment.id && s.studentId === studentId
      );
      if (assignment.type === 'graded' && previousSubmission) {
        U.fail('ALREADY_SUBMITTED', 'شما قبلاً در این آزمون شرکت کرده‌اید و امکان شرکت دوباره وجود ندارد.');
      }
      const duration = Number(exam.duration) || 0;
      // The assignment deadline controls admission only. Once a student is
      // admitted, the attempt keeps the full configured duration even when the
      // deadline passes mid-attempt; an exam without a duration is bounded by
      // the deadline itself.
      const due = U.parseDate(assignment.dueAt);
      const expiresAt = duration > 0 ? new Date(now.getTime() + duration * 60000) : due;
      if (expiresAt && expiresAt.getTime() <= now.getTime()) {
        U.fail('EXPIRED', 'زمان کافی برای شروع آزمون باقی نمانده است.');
      }
      const attempt = {
        id: S.newId('attempt'),
        workspaceId: wsId(draft),
        assignmentId: assignment.id,
        examId: exam.id,
        classId: assignment.classId,
        studentId: studentId,
        startedAt: now.toISOString(),
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        lastSeenAt: now.toISOString(),
        durationMinutes: duration,
        status: 'in_progress',
        answers: {},
        lastSavedAt: null,
        submittedAt: null,
        submissionId: null,
        autoSubmitted: false,
        examSnapshot: {
          id: exam.id,
          title: exam.title,
          subject: exam.subject,
          grade: exam.grade,
          type: exam.type,
          instructions: exam.instructions || '',
          duration: Number(exam.duration) || 0,
          totalScore: Number(exam.totalScore) || 0,
          questions: U.deepClone(exam.questions || []).map((question) => {
            if (question.type !== 'matching') return question;
            // A question written before the right column had its own id is
            // frozen with one here, so this attempt never exposes the pairing.
            const frozen = S.ensureMatchingRightIds(question);
            const pairs = Array.isArray(frozen.pairs) ? frozen.pairs.filter((pair) => pair && pair.id) : [];
            const order = pairs.map((pair) => pair.id);
            return Object.assign({}, frozen, {
              // Never the pair order: that order is the answer, so publishing
              // it would give the pairing away by position.
              rightOrder: rightColumnOrder(order, frozen.shuffleRight === true)
            });
          })
        }
      };
      draft.attempts.push(attempt);
      return { attempt: safeAttempt(attempt), resumed: false };
    }, { reason: 'attempt-started' });
  }

  function getAttempt(attemptId, studentId, nowValue) {
    CM.auth.requireStudent(studentId);
    const st = getState();
    const attempt = findIn(st, 'attempts', attemptId);
    if (!attempt) U.fail('NOT_FOUND', 'آزمون در حال اجرا پیدا نشد.');
    if (attempt.studentId !== studentId) U.fail('FORBIDDEN', 'این آزمون متعلق به دانش‌آموز دیگری است.');
    const now = effectiveNow(attempt, nowValue ? new Date(nowValue) : new Date());
    const remaining = attempt.expiresAt
      ? Math.max(0, Math.round((new Date(attempt.expiresAt).getTime() - now.getTime()) / 1000))
      : null;
    const submission = attempt.submissionId
      ? inWorkspace(st, 'submissions').find((s) => s.id === attempt.submissionId) || null
      : null;
    return {
      attempt: safeAttempt(attempt),
      remainingSeconds: remaining,
      submission: toStudentSubmission(st, submission)
    };
  }

  function saveAttemptAnswer(attemptId, questionId, value, studentId, nowValue) {
    CM.auth.requireStudent(studentId);
    return store().update((draft) => {
      const attempt = draft.attempts.find((a) => a.id === attemptId && a.workspaceId === wsId(draft));
      if (!attempt) U.fail('NOT_FOUND', 'آزمون در حال اجرا پیدا نشد.');
      if (attempt.studentId !== studentId) U.fail('FORBIDDEN', 'این آزمون متعلق به دانش‌آموز دیگری است.');
      const assignment = draft.assignments.find((a) => a.id === attempt.assignmentId);
      const now = effectiveNow(attempt, nowValue ? new Date(nowValue) : new Date());
      if (attempt.status !== 'in_progress') {
        U.fail('ATTEMPT_CLOSED', 'این آزمون قبلاً ارسال شده و قابل ویرایش نیست.');
      }
      if (attempt.expiresAt && new Date(attempt.expiresAt) <= now) {
        const closed = finalizeAttempt(draft, attempt, assignment, { auto: true, now: now });
        return {
          expired: true,
          submission: toStudentSubmission(draft, closed.submission),
          blocked: !!closed.blocked
        };
      }
      const question = (attempt.examSnapshot.questions || []).find((q) => q.id === questionId);
      if (!question) U.fail('NOT_FOUND', 'سؤال پیدا نشد.');
      attempt.answers = attempt.answers || {};
      attempt.answers[questionId] = sanitizeAnswerValue(question, value);
      attempt.lastSavedAt = now.toISOString();
      attempt.lastSeenAt = now.toISOString();
      return { savedAt: attempt.lastSavedAt, value: attempt.answers[questionId] };
    }, { reason: 'answer-saved' });
  }

  function submitAttempt(attemptId, options) {
    const opts = options || {};
    const studentId = opts.studentId;
    CM.auth.requireStudent(studentId);
    return store().update((draft) => {
      const attempt = draft.attempts.find((a) => a.id === attemptId && a.workspaceId === wsId(draft));
      if (!attempt) U.fail('NOT_FOUND', 'آزمون در حال اجرا پیدا نشد.');
      if (attempt.studentId !== studentId) U.fail('FORBIDDEN', 'این آزمون متعلق به دانش‌آموز دیگری است.');
      if (attempt.status === 'submitted') {
        const existing = draft.submissions.find((s) => s.id === attempt.submissionId);
        return { submission: toStudentSubmission(draft, existing || null), duplicate: true };
      }
      if (attempt.status === 'expired') U.fail('ATTEMPT_CLOSED', 'این آزمون بسته شده است.');
      const assignment = draft.assignments.find((a) => a.id === attempt.assignmentId);
      const now = effectiveNow(attempt, new Date());
      const auto = !!opts.auto || (attempt.expiresAt && new Date(attempt.expiresAt) <= now);
      const result = finalizeAttempt(draft, attempt, assignment, { auto: !!auto, now: now });
      if (result.blocked) return { blocked: true, submission: null };
      return { submission: toStudentSubmission(draft, result.submission), duplicate: false };
    }, { reason: 'attempt-submitted' });
  }

  function syncExpiredAttempts(studentId, nowValue) {
    CM.auth.requireStudent(studentId);
    const now = nowValue ? new Date(nowValue) : new Date();
    const st = getState();
    const expired = inWorkspace(st, 'attempts').filter(
      (a) => a.studentId === studentId && a.status === 'in_progress' && a.expiresAt &&
        new Date(a.expiresAt) <= effectiveNow(a, now)
    );
    if (!expired.length) return { closed: 0 };
    return store().update((draft) => {
      let closed = 0;
      draft.attempts
        .filter((a) => a.studentId === studentId && a.status === 'in_progress')
        .forEach((attempt) => {
          const attemptNow = effectiveNow(attempt, now);
          if (!attempt.expiresAt || new Date(attempt.expiresAt) > attemptNow) return;
          const assignment = draft.assignments.find((a) => a.id === attempt.assignmentId);
          finalizeAttempt(draft, attempt, assignment, { auto: true, now: attemptNow });
          closed += 1;
        });
      return { closed: closed };
    }, { reason: 'attempts-expired' });
  }

  function getStudentResults(studentId) {
    CM.auth.requireStudent(studentId);
    const st = getState();
    const assignments = new Map(inWorkspace(st, 'assignments').map((a) => [a.id, a]));
    return inWorkspace(st, 'submissions')
      .filter((s) => s.studentId === studentId)
      .map((s) => {
        const assignment = s.assignmentId ? assignments.get(s.assignmentId) : null;
        const released = submissionReleased(st, s);
        return {
          id: s.id,
          examTitle: s.examTitle,
          submittedAt: s.submittedAt,
          status: s.status,
          manualPending: s.manualPending,
          assignmentType: assignment ? assignment.type : 'legacy',
          released: released,
          earned: released ? s.earned : null,
          total: released ? s.total : null,
          percentage: released && s.total ? U.roundTo((s.earned / s.total) * 100, 1) : null,
          feedback: released ? s.feedback : ''
        };
      })
      .sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
  }

  function displayAnswerText(question, given) {
    if (!question) return given === '' || given == null ? '—' : String(given);
    if (question.type === 'mcq') {
      const index = Number(given);
      return Number.isInteger(index) && question.options ? question.options[index] || '—' : '—';
    }
    if (question.type === 'multi') {
      const list = Array.isArray(given) ? given : [];
      const texts = list.map((index) => (question.options || [])[Number(index)]).filter(Boolean);
      return texts.length ? texts.join('، ') : '—';
    }
    if (question.type === 'matching') {
      const pairs = Array.isArray(question.pairs) ? question.pairs : [];
      // The stored answer holds the right column's own id, never the pair id.
      const byRightId = new Map(pairs.map((pair) => [S.matchingRightId(pair), pair]));
      const map = given && typeof given === 'object' ? given : {};
      const lines = pairs
        .filter((pair) => map[pair.id])
        .map((pair) => pair.left + ' ← ' + ((byRightId.get(map[pair.id]) || {}).right || '—'));
      return lines.length ? lines.join('؛ ') : '—';
    }
    if (question.type === 'tf') {
      // A grouped question is read statement by statement, so the wording names
      // each statement and the answer the student gave for it.
      const statements = Array.isArray(question.statements) ? question.statements.filter((row) => row && row.id) : [];
      if (statements.length) {
        const map = given && typeof given === 'object' && !Array.isArray(given)
          ? (given.statements && typeof given.statements === 'object' && !Array.isArray(given.statements) ? given.statements : given)
          : {};
        return statements
          .map((row) => row.text + ' ← ' + (map[row.id] === true ? 'درست' : map[row.id] === false ? 'نادرست' : '—'))
          .join('؛ ');
      }
      return given === true ? 'درست' : given === false ? 'نادرست' : '—';
    }
    return given === '' || given == null ? '—' : String(given);
  }

  function displayCorrectAnswer(question) {
    if (!question) return '';
    if (question.type === 'mcq') return (question.options || [])[Number(question.correct)] || '—';
    if (question.type === 'multi') {
      return (question.correctIndexes || []).map((index) => (question.options || [])[index]).filter(Boolean).join(' / ') || '—';
    }
    if (question.type === 'matching') {
      return (question.pairs || []).map((pair) => pair.left + ' ← ' + pair.right).join('؛ ') || '—';
    }
    if (question.type === 'tf') return S.tfAnswerSummary(question) || '—';
    if (question.type === 'numeric') {
      const tolerance = Number(question.tolerance) || 0;
      return U.faNum(question.numericAnswer) + (tolerance > 0 ? ' (خطای مجاز: ' + U.faNum(tolerance) + ')' : '');
    }
    if (question.type === 'short' || question.type === 'fill') {
      return (question.acceptedAnswers || []).join(' / ') || question.accepted || '—';
    }
    return '';
  }

  function getStudentSubmissionDetail(submissionId, studentId) {
    CM.auth.requireStudent(studentId);
    const st = getState();
    const submission = inWorkspace(st, 'submissions').find((s) => s.id === submissionId);
    if (!submission) U.fail('NOT_FOUND', 'پاسخ‌برگ پیدا نشد.');
    if (submission.studentId !== studentId) U.fail('FORBIDDEN', 'این پاسخ‌برگ متعلق به دانش‌آموز دیگری است.');
    const released = submissionReleased(st, submission);
    if (!released) {
      return { locked: true, status: submission.status, examTitle: submission.examTitle };
    }
    const questions = (submission.examSnapshot && submission.examSnapshot.questions) || [];
    return {
      locked: false,
      id: submission.id,
      examTitle: submission.examTitle,
      earned: submission.earned,
      total: submission.total,
      status: submission.status,
      manualPending: submission.manualPending,
      feedback: submission.feedback,
      submittedAt: submission.submittedAt,
      answers: submission.answers.map((a) => {
        const q = questions.find((x) => x.id === a.questionId);
        // A grouped true/false question is marked statement by statement, so a
        // released result shows each statement's own answer, verdict and mark —
        // the same breakdown the server build shows — and the question's total
        // is readable from its parts.
        const statementText = new Map(
          (q && Array.isArray(q.statements) ? q.statements : [])
            .filter((row) => row && row.id)
            .map((row) => [row.id, row.text])
        );
        return {
          questionText: a.questionText,
          type: a.type,
          // The exam snapshot is frozen on the submission, so a released
          // result can typeset the same formulas the student saw.
          formulas: q && Array.isArray(q.formulas) ? q.formulas.slice() : [],
          answer: displayAnswerText(q, a.answer),
          points: a.points,
          earned: a.earned,
          isCorrect: a.isCorrect,
          statements: (Array.isArray(a.statements) ? a.statements : []).map((row) => ({
            id: row.id,
            text: statementText.get(row.id) || '',
            points: row.points,
            answer: row.answer === true || row.answer === false ? row.answer : null,
            isCorrect: row.isCorrect === true,
            earned: row.earned
          })),
          feedback: a.feedback,
          correctAnswer: displayCorrectAnswer(q),
          explanation: q ? q.explanation || '' : ''
        };
      })
    };
  }

  // ------------------------------------------------------------------ grading
  function getSubmission(submissionId) {
    CM.auth.requireTeacher();
    const submission = findIn(getState(), 'submissions', submissionId);
    if (!submission) U.fail('NOT_FOUND', 'پاسخ‌برگ پیدا نشد.');
    return U.deepClone(submission);
  }

  function gradeSubmission(submissionId, options) {
    CM.auth.requireTeacher();
    const opts = options || {};
    return store().update((draft) => {
      const submission = mustFind(draft, 'submissions', submissionId, 'پاسخ‌برگ');
      const finalizing = opts.finalize === true;
      const nextAnswers = G.applyManualScores(submission.answers, opts.scores || {}, opts.feedback);
      const summary = G.summarizeAnswers(nextAnswers);
      if (finalizing && summary.pendingManual) {
        U.fail('PENDING_MANUAL', 'تا زمانی که نمره همه سؤال‌های تشریحی ثبت نشود، پاسخ‌برگ نهایی نمی‌شود.');
      }
      const hasManual = nextAnswers.some((a) => a.requiresManual);
      submission.answers = nextAnswers;
      submission.earned = summary.earned;
      submission.total = summary.total;
      submission.correctCount = summary.correctCount;
      submission.unansweredCount = summary.unansweredCount;
      if (typeof opts.feedback === 'string') submission.feedback = U.safeText(opts.feedback, S.LIMITS.maxFeedback);
      if (finalizing) {
        // Only an explicit finalize publishes the result to the student.
        submission.status = 'graded';
        submission.manualPending = false;
        submission.gradedAt = U.nowIso();
      } else if (hasManual) {
        // Saving progress keeps the submission open, even when every score is
        // already filled in: the teacher still has to finalize it.
        submission.status = 'pending_manual';
        submission.manualPending = true;
        submission.gradedAt = null;
      } else {
        submission.status = summary.status;
        submission.manualPending = summary.manualPending;
        submission.gradedAt = summary.manualPending ? null : submission.gradedAt || null;
      }
      submission.updatedAt = U.nowIso();
      return U.deepClone(submission);
    }, { reason: 'graded' });
  }

  function reopenSubmission(submissionId) {
    CM.auth.requireTeacher();
    return store().update((draft) => {
      const submission = mustFind(draft, 'submissions', submissionId, 'پاسخ‌برگ');
      submission.status = 'pending_manual';
      submission.manualPending = true;
      submission.reopenedAt = U.nowIso();
      submission.gradedAt = null;
      return U.deepClone(submission);
    });
  }

  // ------------------------------------------------------------------ reports
  function submissionSubject(st, sub) {
    // Reports describe the exam as it was taken; editing the exam afterwards
    // must not rewrite historical subject labels.
    const snapshotSubject = (sub.examSnapshot && sub.examSnapshot.subject) || '';
    if (snapshotSubject) return snapshotSubject;
    const exam = sub.examId ? findIn(st, 'exams', sub.examId) : null;
    return (exam && exam.subject) || '';
  }

  function buildReport(filters) {
    const f = filters || {};
    const st = getState();
    const classes = classMap(st);
    const students = studentMap(st);
    let submissions = inWorkspace(st, 'submissions').filter((s) => {
      if (f.examId && s.examId !== f.examId) return false;
      if (f.classId && s.classId !== f.classId) return false;
      if (f.studentId && s.studentId !== f.studentId) return false;
      if (f.subject && submissionSubject(st, s) !== f.subject) return false;
      if (f.gradingStatus === 'pending' && !s.manualPending) return false;
      if (f.gradingStatus === 'graded' && s.manualPending) return false;
      // Date-only filters are calendar days: they are read as the local day,
      // never as a UTC instant, so a filter can't drop or add a day.
      if (f.from) {
        const from = U.parseDateOnly(f.from) || U.parseDate(f.from);
        if (from && new Date(s.submittedAt).getTime() < from.getTime()) return false;
      }
      if (f.to) {
        const to = U.endOfLocalDay(U.parseDateOnly(f.to) || U.parseDate(f.to));
        if (to && new Date(s.submittedAt).getTime() > to.getTime()) return false;
      }
      return true;
    });
    submissions = submissions.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));

    const graded = submissions.filter((s) => !s.manualPending);
    const pending = submissions.filter((s) => s.manualPending);
    const percentages = graded.filter((s) => Number(s.total) > 0).map((s) => (s.earned / s.total) * 100);

    let participation = null;
    if (f.examId) {
      // Participation is about the exam's active assignments, so it must not
      // depend on the report's date/student filters. Only active, non-deleted
      // assignments define the eligible classes; each active student counts once.
      const examAssignments = inWorkspace(st, 'assignments').filter(
        (a) => a.examId === f.examId && !a.deleted && (!f.classId || a.classId === f.classId)
      );
      const activeClassIds = new Set(examAssignments.filter((a) => a.active).map((a) => a.classId));
      const assignmentIds = new Set(examAssignments.map((a) => a.id));
      const eligible = U.uniqueBy(
        inWorkspace(st, 'students').filter(
          (s) => s.status === 'active' && s.classIds.some((id) => activeClassIds.has(id))
        ),
        (s) => s.id
      );
      const submitted = new Set(
        inWorkspace(st, 'submissions')
          .filter((s) => (s.assignmentId ? assignmentIds.has(s.assignmentId) : s.examId === f.examId))
          .map((s) => s.studentId)
      );
      const submittedCount = eligible.filter((s) => submitted.has(s.id)).length;
      participation = {
        eligible: eligible.length,
        submitted: submittedCount,
        percent: eligible.length ? U.roundTo((submittedCount / eligible.length) * 100, 1) : 0
      };
    }

    const rows = submissions.map((s) => {
      const student = students.get(s.studentId);
      return {
        id: s.id,
        studentId: s.studentId,
        studentName: s.studentName || (student ? student.fullName : '—'),
        studentCode: student ? student.studentCode : '',
        classId: s.classId,
        className: classes.get(s.classId) ? classes.get(s.classId).name : '—',
        examId: s.examId,
        examTitle: s.examTitle,
        subject: submissionSubject(st, s),
        assignmentId: s.assignmentId,
        earned: s.earned,
        total: s.total,
        percentage: Number(s.total) > 0 ? U.roundTo((s.earned / s.total) * 100, 1) : null,
        status: s.manualPending ? 'pending_manual' : 'graded',
        manualPending: s.manualPending,
        unanswered: s.unansweredCount || 0,
        submittedAt: s.submittedAt
      };
    });

    let questionStats = [];
    if (f.examId) {
      // Per-question statistics come from the snapshot each submission was
      // graded against, never from the exam's current (possibly edited) questions.
      const snapshotQuestions = new Map();
      submissions.forEach((s) => {
        const snapshot = s.examSnapshot && Array.isArray(s.examSnapshot.questions) ? s.examSnapshot.questions : [];
        snapshot.forEach((q, index) => {
          if (!q || !q.id || snapshotQuestions.has(q.id)) return;
          snapshotQuestions.set(q.id, { question: q, order: index });
        });
      });
      if (!snapshotQuestions.size) {
        const exam = findIn(st, 'exams', f.examId);
        (exam && Array.isArray(exam.questions) ? exam.questions : []).forEach((q, index) => {
          if (q && q.id) snapshotQuestions.set(q.id, { question: q, order: index });
        });
      }
      const questions = Array.from(snapshotQuestions.values())
        .sort((a, b) => a.order - b.order)
        .map((entry) => entry.question);
      questionStats = questions.map((q, index) => {
        const answers = [];
        submissions.forEach((s) => {
          const a = (s.answers || []).find((x) => x.questionId === q.id);
          if (a) answers.push(a);
        });
        const answered = answers.filter((a) => a.answer !== '' && a.answer != null);
        const correct = answers.filter((a) => a.isCorrect === true);
        const manual = answers.filter((a) => a.requiresManual || a.type === 'essay');
        const pending = manual.filter((a) => a.teacherScore == null);
        const earned = U.sum(answers, (a) => a.earned);
        // A grouped true/false question is marked statement by statement, so the
        // report carries one row per statement: how many students answered it,
        // how many got it right and the marks it earned, next to the question's
        // own aggregate.
        const statements = (Array.isArray(q.statements) ? q.statements : []).filter((row) => row && row.id);
        return {
          questionId: q.id,
          order: index,
          text: q.text,
          type: q.type,
          points: Number(q.points) || 0,
          answers: answers.length,
          answered: answered.length,
          correct: correct.length,
          correctRate: answered.length ? U.roundTo((correct.length / answered.length) * 100, 1) : null,
          averageEarned: answers.length ? U.roundTo(earned / answers.length, 2) : null,
          pendingManual: pending.length,
          statements: statements.map((statement) => {
            const rows = answers
              .map((a) => (Array.isArray(a.statements) ? a.statements : []).find((row) => row && row.id === statement.id))
              .filter(Boolean);
            const given = rows.filter((row) => row.answer === true || row.answer === false);
            const right = rows.filter((row) => row.isCorrect === true);
            return {
              id: statement.id,
              text: statement.text,
              points: Number(statement.points) || 0,
              answered: given.length,
              // Not `correct`: that name is the answer key everywhere else, and
              // a report row must never look like one.
              correctCount: right.length,
              correctRate: given.length ? U.roundTo((right.length / given.length) * 100, 1) : null,
              averageEarned: rows.length ? U.roundTo(U.sum(rows, (row) => row.earned) / rows.length, 2) : null
            };
          })
        };
      });
    }

    return {
      summary: {
        submissions: submissions.length,
        graded: graded.length,
        pending: pending.length,
        average: percentages.length ? U.roundTo(percentages.reduce((a, b) => a + b, 0) / percentages.length, 1) : null,
        highest: percentages.length ? U.roundTo(Math.max.apply(null, percentages), 1) : null,
        lowest: percentages.length ? U.roundTo(Math.min.apply(null, percentages), 1) : null
      },
      participation: participation,
      rows: rows,
      questionStats: questionStats
    };
  }

  function reportCsv(filters) {
    const report = buildReport(filters);
    const rows = [
      ['نام دانش‌آموز', 'کد دانش‌آموزی', 'کلاس', 'آزمون', 'درس', 'نمره', 'نمره کل', 'درصد', 'وضعیت', 'بدون پاسخ', 'تاریخ ارسال']
    ];
    report.rows.forEach((r) => {
      rows.push([
        r.studentName,
        r.studentCode,
        r.className,
        r.examTitle,
        r.subject,
        r.earned,
        r.total,
        r.percentage == null ? '' : r.percentage,
        r.manualPending ? 'در انتظار تصحیح' : 'تصحیح‌شده',
        r.unanswered,
        U.formatDateTime(r.submittedAt)
      ]);
    });
    return U.toCsv(rows);
  }

  function dashboardStats() {
    const st = getState();
    const now = new Date();
    const assignments = inWorkspace(st, 'assignments').filter((a) => !a.deleted);
    const exams = inWorkspace(st, 'exams');
    const submissions = inWorkspace(st, 'submissions');
    const students = inWorkspace(st, 'students');
    return {
      classes: inWorkspace(st, 'classes').length,
      students: students.filter((s) => s.status === 'active').length,
      exams: exams.filter((e) => e.status === 'published').length,
      drafts: exams.filter((e) => e.status === 'draft').length,
      questions: inWorkspace(st, 'questions').length,
      activeAssignments: assignments.filter((a) => a.active && availabilityOf(a, examMap(st).get(a.examId), now) === 'available').length,
      submissions: submissions.length,
      pendingGrading: submissions.filter((s) => s.manualPending).length,
      recentSubmissions: submissions
        .slice()
        .sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))
        .slice(0, 5)
        .map((s) => ({
          id: s.id,
          studentName: s.studentName,
          examTitle: s.examTitle,
          submittedAt: s.submittedAt,
          manualPending: s.manualPending,
          earned: s.earned,
          total: s.total
        }))
    };
  }

  // ------------------------------------------------------------------- games
  function listGames() {
    return inWorkspace(getState(), 'games').slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function saveGame(input) {
    CM.auth.requireTeacher();
    const data = input || {};
    const title = U.safeText(data.title, S.LIMITS.maxTitle);
    if (!title) U.fail('VALIDATION', 'نام بازی الزامی است.');
    return store().update((state) => {
      const game = {
        id: S.newId('game'),
        workspaceId: wsId(state),
        title: title,
        subject: U.safeText(data.subject, 60),
        grade: U.safeText(data.grade, 20),
        description: U.safeText(data.description, 1000),
        status: 'metadata_only',
        createdAt: U.nowIso()
      };
      state.games.push(game);
      return game;
    });
  }

  function deleteGame(id) {
    CM.auth.requireTeacher();
    return store().update((state) => {
      const game = mustFind(state, 'games', id, 'بازی');
      state.games = state.games.filter((g) => g.id !== game.id);
      return true;
    });
  }

  // ------------------------------------------------------------------ backup
  function exportBackup() {
    CM.auth.requireTeacher();
    const payload = B.createBackup(getState());
    payload.data.meta.lastBackupAt = payload.exportedAt;
    store().update((draft) => {
      draft.meta.lastBackupAt = payload.exportedAt;
      return true;
    });
    return payload;
  }

  function validateBackupPayload(payload) {
    return B.validatePayload(payload);
  }

  function importBackup(payload, options) {
    CM.auth.requireTeacher();
    const opts = options || {};
    const result = B.validatePayload(payload);
    if (!result.ok) {
      U.fail('INVALID_BACKUP', result.errors[0] || 'فایل پشتیبان معتبر نیست.', result);
    }
    const mode = opts.mode === 'replace' ? 'replace' : 'merge';
    if (mode === 'replace' && opts.confirmReplace !== true) {
      U.fail('CONFIRM_REQUIRED', 'برای جایگزینی کامل داده‌ها باید تأیید صریح بدهید.');
    }
    const current = getState();
    let nextState;
    let mergeInfo = null;
    if (mode === 'merge') {
      mergeInfo = B.mergeStates(current, result.state);
      nextState = mergeInfo.state;
    } else {
      nextState = U.deepClone(result.state);
      nextState.activeWorkspaceId = nextState.activeWorkspaceId || current.activeWorkspaceId;
    }
    // Exported files never carry PIN hashes; re-link the ones this device has
    // so restoring a backup does not silently drop PIN protection.
    const relinkedPins = B.relinkStudentPins(current, nextState);
    // Both modes write the same safety snapshot: a merge that turns out wrong
    // can be rolled back exactly like a replace, and a failed write leaves the
    // previous document (and its snapshot) untouched.
    try {
      store().adapter.write(S.PRE_RESTORE_KEY, JSON.stringify({
        createdAt: U.nowIso(),
        mode: mode,
        state: current
      }));
    } catch (err) {
      U.fail('STORAGE_QUOTA', 'ساخت نسخه امن قبل از بازیابی ممکن نشد؛ بازیابی انجام نشد.');
    }
    nextState.meta = U.mergeKeepUnknown(nextState.meta, {
      lastImportAt: U.nowIso(),
      lastImportMode: mode
    });
    // The merged document is validated as a whole before it replaces the live
    // one, and the swap only happens after a verified write.
    store().replace(nextState, {
      reason: 'backup-imported',
      validate: (draft) => B.validateState(draft)
    });
    return {
      mode: mode,
      added: mergeInfo ? mergeInfo.added : null,
      skipped: mergeInfo ? mergeInfo.skipped : null,
      relinkedPins: relinkedPins,
      warnings: result.warnings,
      legacy: result.legacy,
      summary: B.countState(getState())
    };
  }

  function getPreRestoreInfo() {
    const raw = store().adapter.read(S.PRE_RESTORE_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return {
        createdAt: parsed.createdAt || null,
        mode: parsed.mode || 'replace',
        counts: parsed.state ? B.countState(parsed.state) : null
      };
    } catch (err) {
      return null;
    }
  }

  function undoLastRestore() {
    CM.auth.requireTeacher();
    const raw = store().adapter.read(S.PRE_RESTORE_KEY);
    if (!raw) U.fail('NOT_FOUND', 'نسخه امنی برای بازگردانی پیدا نشد.');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      U.fail('INVALID_BACKUP', 'نسخه امن ذخیره‌شده خوانده نشد.');
    }
    if (!parsed || !parsed.state) U.fail('INVALID_BACKUP', 'نسخه امن ذخیره‌شده معتبر نیست.');
    store().replace(parsed.state, {
      reason: 'restore-undone',
      validate: (draft) => B.validateState(draft)
    });
    try {
      store().adapter.remove(S.PRE_RESTORE_KEY);
    } catch (err) {
      /* ignore */
    }
    return { counts: B.countState(getState()) };
  }

  CM.Service = {
    getWorkspace,
    updateWorkspace,
    saveGradingSettings,
    addSubject,
    removeSubject,
    listClasses,
    createClass,
    updateClass,
    deleteClass,
    listStudents,
    createStudent,
    updateStudent,
    deleteStudent,
    applyStudentPin,
    importStudents,
    studentsCsv,
    studentsJson,
    parseStudentsCsv,
    normalizeNationalCode,
    isValidNationalCode,
    listQuestions,
    findDuplicateQuestion,
    saveQuestion,
    deleteQuestion,
    saveTopic,
    listExams,
    getExam,
    saveExam,
    setExamStatus,
    duplicateExam,
    deleteExam,
    reorderExamQuestions,
    addQuestionsToExam,
    previewExam,
    toStudentExam,
    toStudentSubmission,
    displayAnswerText,
    displayCorrectAnswer,
    listAssignments,
    assignmentStats,
    createAssignment,
    updateAssignment,
    setAssignmentActive,
    deleteAssignment,
    signInStudent,
    signOutStudent,
    studentAssignments,
    startAttempt,
    getAttempt,
    saveAttemptAnswer,
    submitAttempt,
    syncExpiredAttempts,
    getStudentResults,
    getStudentSubmissionDetail,
    getSubmission,
    gradeSubmission,
    reopenSubmission,
    buildReport,
    reportCsv,
    dashboardStats,
    listGames,
    saveGame,
    deleteGame,
    exportBackup,
    validateBackupPayload,
    importBackup,
    getPreRestoreInfo,
    undoLastRestore
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.Service;
})(typeof window !== 'undefined' ? window : globalThis);
