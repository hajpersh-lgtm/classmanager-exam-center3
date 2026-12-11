/**
 * The central feature-flag catalog.
 *
 * Flags are declared here, in code, so a fresh installation has safe defaults
 * without a seed row and a typo in the admin panel cannot create an undefined
 * flag. The database only stores explicit overrides.
 *
 * `defaultEnabled` is the behaviour when no override exists. A flag protecting
 * a new capability defaults to `false` until an operator turns it on; the flags
 * below protect capabilities that already shipped, so they default to `true`
 * and can be switched off as an emergency rollback.
 */
export interface FeatureFlagDefinition {
  key: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export const FEATURE_FLAG_DEFINITIONS: Record<string, FeatureFlagDefinition> = {
  'ai.generate': {
    key: 'ai.generate',
    label: 'تولید با هوش مصنوعی',
    description: 'درخواست‌های تولید متن/ساختار با هوش مصنوعی را می‌پذیرد. خاموش‌کردن آن همهٔ درخواست‌ها را در سرور رد می‌کند.',
    defaultEnabled: true
  },
  'registration.teacher': {
    key: 'registration.teacher',
    label: 'ثبت‌نام معلمان',
    description: 'امکان ساخت حساب معلم از فرم عمومی. خاموش‌کردن آن ثبت‌نام جدید را در سرور مسدود می‌کند.',
    defaultEnabled: true
  },
  'games.html5_upload': {
    key: 'games.html5_upload',
    label: 'بارگذاری بستهٔ بازی HTML5',
    description: 'بارگذاری بستهٔ ZIP/HTML بازی. خاموش‌کردن آن مسیر بارگذاری را در سرور مسدود می‌کند.',
    defaultEnabled: true
  }
};

export const FEATURE_FLAG_KEYS = Object.keys(FEATURE_FLAG_DEFINITIONS);

export function featureFlagDefinition(key: string): FeatureFlagDefinition | null {
  return Object.prototype.hasOwnProperty.call(FEATURE_FLAG_DEFINITIONS, key)
    ? FEATURE_FLAG_DEFINITIONS[key]
    : null;
}
