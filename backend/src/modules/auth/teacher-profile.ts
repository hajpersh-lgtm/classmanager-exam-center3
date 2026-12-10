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
      defaultClassId: null,
      completed: false,
      complete: false,
      completedAt: null
    };
  }
  return {
    firstName: profile.firstName || '',
    lastName: profile.lastName || '',
    fullName: [profile.firstName, profile.lastName].filter(Boolean).join(' '),
    nationalCode: decryptNationalCode(profile.nationalCodeEnc),
    nationalCodeMasked: maskNationalCode(profile.nationalCodeLast4),
    hasNationalCode: !!profile.nationalCodeHmac,
    phone: profile.phone || '',
    grade: profile.grade || '',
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
