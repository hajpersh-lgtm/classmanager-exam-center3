/**
 * The central platform-settings catalog.
 *
 * Each setting is declared with its type, safe bounds and default, so the API
 * validates every write against one definition and the admin panel renders the
 * same contract. A missing database row means "use the default", never
 * "unknown", which keeps a fresh installation working without a seed.
 *
 * `sensitive` marks a change that requires a scoped re-authentication and a
 * written reason (see the platform settings controller).
 */
export type PlatformSettingType = 'boolean' | 'int' | 'enum';

export interface PlatformSettingDefinition {
  key: string;
  label: string;
  description: string;
  type: PlatformSettingType;
  defaultValue: boolean | number | string;
  /** Inclusive bounds for an `int` setting. */
  min?: number;
  max?: number;
  /** Allowed values for an `enum` setting. */
  values?: string[];
  unit?: string;
  sensitive: boolean;
}

const MEGABYTE = 1024 * 1024;

export const PLATFORM_SETTING_DEFINITIONS: Record<string, PlatformSettingDefinition> = {
  'registration.policy': {
    key: 'registration.policy',
    label: 'سیاست ثبت‌نام معلمان',
    description: 'approval: ثبت‌نام در انتظار تأیید مدیر می‌ماند؛ open: حساب بلافاصله فعال می‌شود؛ closed: ثبت‌نام جدید پذیرفته نمی‌شود.',
    type: 'enum',
    values: ['approval', 'open', 'closed'],
    defaultValue: 'approval',
    sensitive: true
  },
  'maintenance.enabled': {
    key: 'maintenance.enabled',
    label: 'حالت تعمیرات',
    description: 'همهٔ درخواست‌های نوشتاری کاربران (به‌جز مسیرهای مدیر و احراز هویت) با خطای ۵۰۳ رد می‌شوند. خواندن داده‌ها باز می‌ماند.',
    type: 'boolean',
    defaultValue: false,
    sensitive: true
  },
  'ai.enabled': {
    key: 'ai.enabled',
    label: 'دسترسی به هوش مصنوعی',
    description: 'کلید اصلی خاموش‌کردن هوش مصنوعی در سراسر سامانه. خاموش‌بودن آن هر درخواست تولید را در سرور رد می‌کند.',
    type: 'boolean',
    defaultValue: true,
    sensitive: true
  },
  'uploads.maxBytes': {
    key: 'uploads.maxBytes',
    label: 'سقف حجم بستهٔ بازی',
    description: 'بیشترین حجم مجاز یک بستهٔ بازی HTML5 (بایت).',
    type: 'int',
    defaultValue: 25 * MEGABYTE,
    min: 1 * MEGABYTE,
    // The shared package validator refuses anything larger, so the setting
    // cannot promise a limit the engine would not honour.
    max: 25 * MEGABYTE,
    unit: 'byte',
    sensitive: false
  },
  'uploads.photoMaxBytes': {
    key: 'uploads.photoMaxBytes',
    label: 'سقف حجم عکس دانش‌آموز',
    description: 'بیشترین حجم مجاز یک عکس دانش‌آموز پس از رمزگشایی base64 (بایت).',
    type: 'int',
    defaultValue: 5 * MEGABYTE,
    min: 256 * 1024,
    max: 10 * MEGABYTE,
    unit: 'byte',
    sensitive: false
  }
};

export const PLATFORM_SETTING_KEYS = Object.keys(PLATFORM_SETTING_DEFINITIONS);

export function platformSettingDefinition(key: string): PlatformSettingDefinition | null {
  return Object.prototype.hasOwnProperty.call(PLATFORM_SETTING_DEFINITIONS, key)
    ? PLATFORM_SETTING_DEFINITIONS[key]
    : null;
}
