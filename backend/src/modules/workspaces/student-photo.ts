/**
 * Student photo rules.
 *
 * Two jobs: describe the standard transformation prompt the teacher copies into
 * an image tool, and validate the bytes of an uploaded photo. The photo is tied
 * to the global student identity (the national-code row) so a later teacher who
 * adds the same student can see it — and only while the student is in one of
 * their classes.
 *
 * Automatic AI processing is intentionally NOT part of this phase: the teacher
 * copies the prompt, standardizes the picture in the tool they already use and
 * uploads the result as the `standard` variant.
 */

import { MAX_IMAGE_BYTES, parseImagePayload } from '../../common/image';

export const STUDENT_PHOTO_VARIANTS = ['original', 'standard'] as const;
export type StudentPhotoVariant = (typeof STUDENT_PHOTO_VARIANTS)[number];

/** 2 MB is enough for a portrait and keeps one request small. */
export const MAX_STUDENT_PHOTO_BYTES = MAX_IMAGE_BYTES;

/**
 * The standard portrait prompt, ready to paste into an image tool. It protects
 * the child's real identity: the face, age and skin must not change.
 */
export const STUDENT_PHOTO_PROMPT = [
  'یک عکس پروفایل استاندارد برای دانش‌آموز بساز، با رعایت دقیق این قواعد:',
  '۱) چهره، هویت و ویژگی‌های واقعی همان دانش‌آموز کاملاً حفظ شود؛ هیچ تغییری در چهره، سن، رنگ پوست، فرم بینی، چشم‌ها و سایر ویژگی‌های هویتی ایجاد نشود.',
  '۲) نمای روبه‌رو، سر و شانه‌ها در کادر، نگاه مستقیم به دوربین و حالت چهره طبیعی و آرام باشد؛ مناسب عکس پروفایل.',
  '۳) پوشش مرتب و رسمی؛ پیراهن سفید ساده و تمیز.',
  '۴) پس‌زمینه ساده و یکدست، روشن و بدون شلوغی؛ نور یکنواخت و بدون سایه‌های تند.',
  '۵) موها مرتب و کنترل‌شده باشند و صورت کاملاً مشخص باشد.',
  '۶) برای دانش‌آموزان دختر، حجاب کامل و متناسب با ضوابط مدرسه‌های ایران (مقنعه یا روسری ساده و پوشش کامل) رعایت شود.',
  '۷) هیچ آرایش غیرطبیعی، تغییر چهره، فیلتر زیبایی، روتوش هویتی یا تغییر رنگ پوست اعمال نشود.',
  '۸) ظاهر غیرواقعی، بزرگسالانه یا استودیوییِ اغراق‌شده ایجاد نشود؛ تصویر باید واقعی و قابل تشخیص بماند.',
  '۹) خروجی با کیفیت مناسب و نسبت تصویر مربعی یا پرتره عمودی باشد.'
].join('\n');

/** Reads the uploaded picture from a JSON body (`dataUrl` or base64 `data`). */
export function parseStudentPhoto(input: any): { contentType: string; buffer: Buffer } {
  return parseImagePayload(input, MAX_STUDENT_PHOTO_BYTES);
}

/** A variant name from the request, defaulting to the original picture. */
export function parseVariant(input: unknown): StudentPhotoVariant {
  const value = String(input == null ? '' : input).trim();
  return (STUDENT_PHOTO_VARIANTS as readonly string[]).includes(value) ? (value as StudentPhotoVariant) : 'original';
}
