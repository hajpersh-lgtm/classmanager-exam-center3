import { TeacherProfile } from '../../database/entities';
import { errors } from '../../common/errors';
import { decryptNationalCode, maskNationalCode, normalizeNationalCode } from './national-code';
import { shared } from '../../shared/engine';

/**
 * Teacher profile rules, shared by the API and the access gate.
 *
 * Completion is what opens the workspace: first name, last name, national code
 * and phone. Everything else — display name, username, province/city, school
 * details, taught grades and subjects, bio, specialties, support contact and the
 * public creator page — is optional professional information the teacher edits
 * from the settings screen.
 *
 * Two shapes leave this module:
 *  - `publicTeacherProfile` — the owner's own view (returned only on the
 *    signed-in teacher's own session).
 *  - `publicCreatorProfile` — the strictly curated shape of the anonymous
 *    public page. It never contains a real name, national code, private phone,
 *    private email, school, city or any workspace/student data.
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

/**
 * The support contact may be a mobile or a landline, so it is a looser rule
 * than the identity phone. Empty means "no public/support contact".
 */
export function assertSupportPhone(input: unknown): string {
  const phone = normalizePhone(input);
  if (!phone) return '';
  if (!/^\d{8,15}$/.test(phone)) throw errors.validation('شماره پشتیبانی معتبر نیست.');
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

/** The 31 provinces of Iran, as the UI's closed list. */
export const PROVINCES = [
  'آذربایجان شرقی',
  'آذربایجان غربی',
  'اردبیل',
  'اصفهان',
  'البرز',
  'ایلام',
  'بوشهر',
  'تهران',
  'چهارمحال و بختیاری',
  'خراسان جنوبی',
  'خراسان رضوی',
  'خراسان شمالی',
  'خوزستان',
  'زنجان',
  'سمنان',
  'سیستان و بلوچستان',
  'فارس',
  'قزوین',
  'قم',
  'کردستان',
  'کرمان',
  'کرمانشاه',
  'کهگیلویه و بویراحمد',
  'گلستان',
  'گیلان',
  'لرستان',
  'مازندران',
  'مرکزی',
  'هرمزگان',
  'همدان',
  'یزد'
];

export function assertProvince(input: unknown): string {
  const province = String(input == null ? '' : input).trim();
  if (!province) return '';
  if (PROVINCES.indexOf(province) < 0) throw errors.validation('استان انتخاب‌شده معتبر نیست.');
  return province;
}

function cleanText(input: unknown, label: string, max: number): string {
  const value = String(input == null ? '' : input).trim();
  if (value.length > max) throw errors.validation(label + ' بیش از حد طولانی است.');
  return value;
}

export function assertDisplayName(input: unknown): string {
  const value = cleanText(input, 'نام نمایشی', 120);
  if (value && value.length < 2) throw errors.validation('نام نمایشی باید حداقل ۲ نویسه باشد.');
  return value;
}

export function assertCity(input: unknown): string {
  return cleanText(input, 'شهر', 80);
}

export function assertSchoolName(input: unknown): string {
  return cleanText(input, 'نام مدرسه', 160);
}

export function assertJobTitle(input: unknown): string {
  return cleanText(input, 'عنوان شغلی', 120);
}

export function assertBio(input: unknown): string {
  return cleanText(input, 'معرفی کوتاه', 600);
}

export function assertPublicHeadline(input: unknown): string {
  return cleanText(input, 'تیتر معرفی', 160);
}

/**
 * A de-duplicated list of short labels (grades, subjects, specialties). Each
 * entry is trimmed, bounded and kept in the teacher's own order.
 */
export function cleanLabelList(input: unknown, label: string, maxItems: number, maxLength: number): string[] {
  if (input == null) return [];
  if (!Array.isArray(input)) throw errors.validation('فهرست ' + label + ' معتبر نیست.');
  const out: string[] = [];
  for (const item of input) {
    const value = String(item == null ? '' : item).trim();
    if (!value) continue;
    if (value.length > maxLength) throw errors.validation(label + ' بیش از حد طولانی است.');
    if (out.indexOf(value) < 0) out.push(value);
    if (out.length > maxItems) throw errors.validation('تعداد ' + label + ' بیش از حد مجاز است.');
  }
  return out;
}

export function assertTeachingGrades(input: unknown): string[] {
  const grades = cleanLabelList(input, 'پایه‌ها', 12, 40);
  const known = (shared.schema.GRADES || []) as string[];
  for (const grade of grades) {
    if (known.length && known.indexOf(grade) < 0) throw errors.validation('پایه «' + grade + '» معتبر نیست.');
  }
  return grades;
}

export function assertTeachingSubjects(input: unknown): string[] {
  return cleanLabelList(input, 'درس‌ها', 20, 60);
}

export function assertSpecialties(input: unknown): string[] {
  return cleanLabelList(input, 'تخصص‌ها', 10, 60);
}

/** A very small, deliberately conservative email shape; empty is allowed. */
export function assertSupportEmail(input: unknown): string {
  const value = cleanText(input, 'ایمیل پشتیبانی', 160);
  if (!value) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) throw errors.validation('ایمیل پشتیبانی معتبر نیست.');
  return value.toLowerCase();
}

export function assertContactVisibility(input: unknown): string {
  const value = String(input == null ? 'private' : input).trim();
  if (value !== 'private' && value !== 'public') throw errors.validation('وضعیت نمایش راه ارتباطی معتبر نیست.');
  return value;
}

/** One contract for the teacher username, case-insensitive and ASCII. */
const TEACHER_USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,39}$/;
export const RESERVED_USERNAMES = ['admin', 'administrator', 'root', 'support', 'xdars', 'teacher', 'system', 'api'];

export function normalizeTeacherUsername(input: unknown): string {
  return String(input == null ? '' : input).trim().toLowerCase();
}

export function assertTeacherUsername(input: unknown): string {
  const username = normalizeTeacherUsername(input);
  if (!username) return '';
  if (!TEACHER_USERNAME_PATTERN.test(username)) {
    throw errors.validation('نام کاربری باید ۳ تا ۴۰ نویسه و شامل حروف انگلیسی کوچک، رقم، نقطه، خط تیره یا زیرخط باشد.');
  }
  if (RESERVED_USERNAMES.indexOf(username) >= 0) throw errors.validation('این نام کاربری رزرو شده است.');
  return username;
}

/** The shareable public identifier: lower-case ASCII words joined by dashes. */
const PUBLIC_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,39}$/;
export const RESERVED_SLUGS = [
  'admin',
  'api',
  'auth',
  'c',
  'creator',
  'creators',
  'dashboard',
  'login',
  'public',
  'settings',
  'support',
  'teacher',
  'www',
  'xdars'
];

export function normalizePublicSlug(input: unknown): string {
  return String(input == null ? '' : input)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function assertPublicSlug(input: unknown): string {
  const slug = String(input == null ? '' : input).trim().toLowerCase();
  if (!slug) throw errors.validation('شناسه عمومی را وارد کنید.');
  if (!PUBLIC_SLUG_PATTERN.test(slug)) {
    throw errors.validation('شناسه عمومی باید ۳ تا ۴۰ نویسه و شامل حروف انگلیسی کوچک، رقم یا خط تیره باشد.');
  }
  if (RESERVED_SLUGS.indexOf(slug) >= 0) throw errors.validation('این شناسه عمومی رزرو شده است.');
  return slug;
}

/** A readable starting point when the teacher enables the page without a slug. */
export function suggestPublicSlug(profile: TeacherProfile | null | undefined, seed: string): string {
  const base = normalizePublicSlug(
    (profile && profile.username) || (profile && profile.displayName) || seed || 'teacher'
  ).slice(0, 32);
  return base.length >= 3 ? base : 'teacher';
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

/** The only teacher-profile shape the API returns to the owner. */
export function publicTeacherProfile(profile: TeacherProfile | null | undefined, hasAvatar = false) {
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
      completedAt: null,
      displayName: '',
      username: '',
      province: '',
      city: '',
      schoolName: '',
      jobTitle: '',
      teachingGrades: [],
      teachingSubjects: [],
      bio: '',
      specialties: [],
      supportEmail: '',
      supportPhone: '',
      contactVisibility: 'private',
      publicEnabled: false,
      publicSlug: '',
      publicHeadline: '',
      hasAvatar: hasAvatar === true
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
    completedAt: profile.completedAt || null,
    displayName: profile.displayName || '',
    username: profile.username || '',
    province: profile.province || '',
    city: profile.city || '',
    schoolName: profile.schoolName || '',
    jobTitle: profile.jobTitle || '',
    teachingGrades: Array.isArray(profile.teachingGrades) ? profile.teachingGrades.slice() : [],
    teachingSubjects: Array.isArray(profile.teachingSubjects) ? profile.teachingSubjects.slice() : [],
    bio: profile.bio || '',
    specialties: Array.isArray(profile.specialties) ? profile.specialties.slice() : [],
    supportEmail: profile.supportEmail || '',
    supportPhone: profile.supportPhone || '',
    contactVisibility: profile.contactVisibility === 'public' ? 'public' : 'private',
    publicEnabled: profile.publicEnabled === true,
    publicSlug: profile.publicSlug || '',
    publicHeadline: profile.publicHeadline || '',
    hasAvatar: hasAvatar === true
  };
}

/**
 * The anonymous public page. Every field here is one the teacher explicitly
 * published by enabling the page; contact details appear only when the teacher
 * switched `contactVisibility` to `public`.
 */
export function publicCreatorProfile(profile: TeacherProfile, hasAvatar: boolean) {
  const displayName = String(profile.displayName || '').trim();
  return {
    slug: profile.publicSlug || '',
    displayName,
    headline: profile.publicHeadline || '',
    bio: profile.bio || '',
    specialties: Array.isArray(profile.specialties) ? profile.specialties.slice() : [],
    grades: Array.isArray(profile.teachingGrades) ? profile.teachingGrades.slice() : [],
    subjects: Array.isArray(profile.teachingSubjects) ? profile.teachingSubjects.slice() : [],
    hasAvatar: hasAvatar === true,
    // Omitted entirely unless the teacher switched the contact to public, so a
    // private phone/email is not even present in the payload.
    contact:
      profile.contactVisibility === 'public'
        ? { email: profile.supportEmail || '', phone: profile.supportPhone || '' }
        : null
  };
}

/** A masked value for an audit record — never the raw code. */
export function maskedNationalCode(input: unknown): string {
  const digits = normalizeNationalCode(input);
  return digits ? maskNationalCode(digits.slice(-4)) : '';
}
