import { errors } from '../../common/errors';

/**
 * The single contract for a student account, shared by account creation
 * (teacher side) and sign-in (student side). Both paths normalize and validate
 * a username with these helpers, so a credential that is accepted when it is
 * created is exactly the one that is accepted at login.
 */
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 40;
export const PASSWORD_MIN = 6;
export const PASSWORD_MAX = 72;

const USERNAME_PATTERN = /^[a-z0-9._-]+$/;

/** Usernames are case-insensitive and never keep surrounding whitespace. */
export function normalizeUsername(value: unknown): string {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase();
}

export function assertUsername(value: unknown): string {
  const username = normalizeUsername(value);
  if (!username) throw errors.validation('نام کاربری را وارد کنید.');
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) {
    throw errors.validation(`نام کاربری باید بین ${USERNAME_MIN} تا ${USERNAME_MAX} نویسه باشد.`);
  }
  if (!USERNAME_PATTERN.test(username)) {
    throw errors.validation('نام کاربری فقط می‌تواند شامل حروف انگلیسی، رقم، نقطه، خط تیره و زیرخط باشد.');
  }
  return username;
}

export function assertPassword(value: unknown): string {
  const password = String(value == null ? '' : value);
  if (!password) throw errors.validation('رمز عبور را وارد کنید.');
  if (password.length < PASSWORD_MIN) throw errors.validation(`رمز عبور باید حداقل ${PASSWORD_MIN} نویسه باشد.`);
  if (password.length > PASSWORD_MAX) throw errors.validation('رمز عبور بیش از حد طولانی است.');
  return password;
}
