import { TeacherProfile } from '../../database/entities';
import { errors } from '../../common/errors';
import { decryptNationalCode, maskNationalCode, normalizeNationalCode } from './national-code';
import { shared } from '../../shared/engine';

/**
 * Teacher profile rules, shared by the API and the access gate.
 *
 * Completion is what opens the workspace: first name, last name, national code
 * and phone. The grade and the last used class are optional and only drive the
 * automatic grade/class preselection.
 */

export const TEACHER_REQUIRED_FIELDS = ['firstName', 'lastName', 'nationalCodeHmac', 'phone'] as const;

const PERSIAN_DIGITS = /[\u06F0-\u06F9]/g;
const ARABIC_DIGITS = /[\u0660-\u0669]/g;

/** Persian/Arabic digits become ASCII; spaces, dashes and a +98 prefix are removed. */
export function normalizePhone(input: unknown): string {
  const digits = String(input == null ? '' : input)
    .replace(PERSIAN_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(ARABIC_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\s\u200c\u200f\u200e()-]/g, '')
    .replace(/^\+98/, '0')
    .replace(/^0098/, '0');
  return digits;
}

/** An Iranian mobile number: 11 digits starting with 09. */
export function isValidPhone(input: unknown): boolean {
  return /^09\d{9}$/.test(normalizePhone(input));
}

export function assertPhone(input: unknown): string {
  const phone = normalizePhone(input);
  if (!phone) throw errors.validation('شماره تماس را وارد کنید.');
  if (!isValidPhone(phone)) throw errors.validation('شماره تماس معتبر نیست؛ مانند ۰۹۱۲۳۴۵۶۷۸۹.');
  return phone;
}

/** The profile grade must be one the platform knows, or empty. */
export function assertTeacherGrade(input: unknown): string {
  const grade = String(input == null ? '' : input).trim();
  if (!grade) return '';
  if (grade.length > 40) throw errors.validation('پایه تحصیلی معتبر نیست.');
  const known = (shared.schema.GRADES || []) as string[];
  if (known.length && known.indexOf(grade) < 0) throw errors.validation('پایه تحصیلی معتبر نیست.');
  return grade;
}

/** The teaching-activity kinds a profile may declare. */
export const TEACHER_ACTIVITY_TYPES = ['elementary', 'middle', 'high', 'multi'] as const;

/** Which grade levels each activity kind covers. */
const ACTIVITY_LEVELS: Record<string, string[]> = {
  elementary: ['ابتدایی'],
  middle: ['متوسطه اول'],
  high: ['متوسطه دوم'],
  multi: ['ابتدایی', 'متوسطه اول', 'متوسطه دوم']
};

export const ACTIVITY_LABELS: Record<string, string> = {
  elementary: 'آموزگار ابتدایی',
  middle: 'دبیر متوسطه اول',
  high: 'دبیر متوسطه دوم',
  multi: 'چند مقطع'
};

function cleanList(input: unknown, max: number, maxLength: number): string[] {
  const list = Array.isArray(input) ? input : input == null || input === '' ? [] : [input];
  const out: string[] = [];
  for (const item of list) {
    const value = String(item == null ? '' : item)
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, maxLength);
    if (!value) continue;
    if (out.some((row) => row === value)) continue;
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

/** The study activity kind, or '' when the teacher has not chosen one. */
export function assertActivityType(input: unknown): string {
  const value = String(input == null ? '' : input).trim();
  if (!value) return '';
  if (!(TEACHER_ACTIVITY_TYPES as readonly string[]).includes(value)) {
    throw errors.validation('نوع فعالیت آموزشی معتبر نیست.');
  }
  return value;
}

/** The grades a teacher teaches; each must be a grade the platform knows. */
export function assertTeacherGrades(input: unknown): string[] {
  const known = ((shared.schema.GRADES || []) as string[]) || [];
  const grades = cleanList(input, 12, 40);
  for (const grade of grades) {
    if (known.length && known.indexOf(grade) < 0) throw errors.validation('پایه تحصیلی «' + grade + '» معتبر نیست.');
  }
  return grades;
}

/** The subjects the teacher teaches; free text so a custom subject is allowed. */
export function assertTeacherSubjects(input: unknown): string[] {
  return cleanList(input, 20, 120);
}

/** Schools the teacher works at; the last entry is the «last school». */
export function assertTeacherSchools(input: unknown): string[] {
  return cleanList(input, 10, 160);
}

/**
 * Validates the activity kind against the chosen grades and subjects: an
 * elementary teacher picks an elementary grade and needs no subject, while a
 * secondary teacher must name at least one subject they teach.
 */
export function assertProfileCombination(activityType: string, grades: string[], subjects: string[]) {
  if (!activityType) return;
  const levels = ACTIVITY_LEVELS[activityType] || [];
  const known = (shared.schema.GRADES || []) as string[];
  const gradeLevels = (shared.taxonomy.GRADES || []) as Array<{ name: string; level: string }>;
  for (const grade of grades) {
    const row = gradeLevels.find((item) => item.name === grade);
    if (!row) continue;
    if (levels.length && levels.indexOf(row.level) < 0) {
      throw errors.validation('پایه «' + grade + '» با نوع فعالیت انتخاب‌شده هم‌خوان نیست.');
    }
  }
  if (activityType !== 'elementary' && !subjects.length) {
    throw errors.validation('برای دبیر متوسطه، دست‌کم یک درس تدریس را انتخاب کنید.');
  }
  if (activityType === 'elementary' && !grades.length) {
    throw errors.validation('برای آموزگار ابتدایی، دست‌کم یک پایه را انتخاب کنید.');
  }
  void known;
}

export function teacherProfileComplete(profile: TeacherProfile | null | undefined): boolean {
  if (!profile) return false;
  return (
    !!String(profile.firstName || '').trim() &&
    !!String(profile.lastName || '').trim() &&
    !!profile.nationalCodeHmac &&
    isValidPhone(profile.phone)
  );
}

/** The only teacher-profile shape the API returns. */
export function publicTeacherProfile(profile: TeacherProfile | null | undefined) {
  if (!profile) {
    return {
      firstName: '',
      lastName: '',
      fullName: '',
      nationalCode: '',
      nationalCodeMasked: '',
      hasNationalCode: false,
      phone: '',
      grade: '',
      grades: [],
      subjects: [],
      schools: [],
      activityType: '',
      activityLabel: '',
      lastSubject: '',
      title: '',
      accentColor: '',
      badges: [],
      avatarUrl: '',
      defaultClassId: null,
      completed: false,
      complete: false,
      completedAt: null
    };
  }
  const grades = Array.isArray(profile.grades) ? profile.grades : [];
  const activityType = profile.activityType || '';
  return {
    firstName: profile.firstName || '',
    lastName: profile.lastName || '',
    fullName: [profile.firstName, profile.lastName].filter(Boolean).join(' '),
    nationalCode: decryptNationalCode(profile.nationalCodeEnc),
    nationalCodeMasked: maskNationalCode(profile.nationalCodeLast4),
    hasNationalCode: !!profile.nationalCodeHmac,
    phone: profile.phone || '',
    // The single grade stays the preselection default: the first chosen grade
    // when the list has one, otherwise whatever was stored before.
    grade: profile.grade || grades[0] || '',
    grades: grades.slice(),
    subjects: Array.isArray(profile.subjects) ? profile.subjects.slice() : [],
    schools: Array.isArray(profile.schools) ? profile.schools.slice() : [],
    activityType,
    activityLabel: ACTIVITY_LABELS[activityType] || '',
    lastSubject: profile.lastSubject || '',
    title: profile.title || '',
    accentColor: profile.accentColor || '',
    // Reserved for the future badges/achievements system; empty for now.
    badges: Array.isArray(profile.badges) ? profile.badges : [],
    // A stable, authorized path — the endpoint itself checks the session.
    avatarUrl: '/api/v1/colleagues/' + profile.userId + '/avatar',
    defaultClassId: profile.defaultClassId || null,
    completed: teacherProfileComplete(profile),
    complete: teacherProfileComplete(profile),
    completedAt: profile.completedAt || null
  };
}

/** A masked value for an audit record — never the raw code. */
export function maskedNationalCode(input: unknown): string {
  const digits = normalizeNationalCode(input);
  return digits ? maskNationalCode(digits.slice(-4)) : '';
}
