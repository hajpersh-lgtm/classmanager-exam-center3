/**
 * Server-owned AI task catalog.
 *
 * Feature modules opt into the shared router by supplying one of these stable
 * task keys. Request bodies cannot register tasks, choose providers or bypass
 * the policy attached to a task.
 */
export type AiTaskSensitivity = 'low' | 'medium' | 'high' | 'critical';

export interface AiTaskDefinition {
  key: string;
  label: string;
  description: string;
  sensitivity: AiTaskSensitivity;
  requiresJson: boolean;
  defaultTimeoutMs: number;
  defaultMaxOutputTokens: number;
  allowFallback: boolean;
  /** External providers receive no direct identifiers for these task classes. */
  requiresDataMinimization: boolean;
  /** Results from these tasks must remain a draft until a human confirms them. */
  requiresHumanApproval: boolean;
}

const DEFINITIONS: AiTaskDefinition[] = [
  {
    key: 'exam.grading',
    label: 'تصحیح امتحان',
    description: 'پیشنهاد نمره و بازخورد بر اساس پاسخ‌نامه و بارم‌بندی؛ تأیید نهایی با معلم است.',
    sensitivity: 'critical',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 3000,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'learning.analysis',
    label: 'تحلیل یادگیری',
    description: 'تحلیل الگوهای یادگیری و شناسایی نقاط ضعف با اتکا به داده‌های آزمون.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 3000,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'teaching.recommendation',
    label: 'پیشنهاد مبحث تدریس',
    description: 'پیشنهاد اولویت تدریس، مرور و تمرین بر اساس تحلیل عملکرد کلاس.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 2500,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'learning.analysis.extract',
    label: 'استخراج شواهد یادگیری',
    description: 'استخراج ساختاریافته الگوهای یادگیری از شواهد تجمیعی کلاس؛ مرحله اول گردش‌کار.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 2200,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'learning.analysis.review',
    label: 'بازبینی تحلیل یادگیری',
    description: 'بازبینی مستقل شواهد و تحلیل مرحله قبل؛ مرحله کنترل کیفیت گردش‌کار.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 1800,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'teaching.next_lesson.suggestion',
    label: 'پیشنهاد موضوع جلسه بعد',
    description: 'انتخاب موضوع و هدف جلسه بعد فقط بر پایه ادعاهای یادگیری تأییدشده.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 900,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'teaching.prerequisite.analysis',
    label: 'تعیین پیش‌نیازهای آموزشی',
    description: 'استخراج پیش‌نیازهای موضوع جلسه با قرارداد و مسیریابی مستقل.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 900,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'teaching.practice.recommendation',
    label: 'پیشنهاد تمرین مناسب',
    description: 'پیشنهاد تمرین کلاسی متناسب با موضوع و شکاف یادگیری تأییدشده.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 1400,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'teaching.remedial_path.recommendation',
    label: 'پیشنهاد مسیر جبرانی',
    description: 'طراحی گام‌های جبرانی کلاسی بر اساس شکاف‌های یادگیری تأییدشده.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 1400,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'teacher.assistant',
    label: 'دستیار معلم',
    description: 'پاسخ‌گویی و کمک عمومی به معلم در چارچوب امکانات Xdars.',
    sensitivity: 'medium',
    requiresJson: false,
    defaultTimeoutMs: 30000,
    defaultMaxOutputTokens: 2000,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: false
  },
  {
    key: 'report.summarization',
    label: 'خلاصه‌سازی گزارش',
    description: 'خلاصه‌سازی گزارش‌های آموزشی بدون تغییر در داده‌های اصلی.',
    sensitivity: 'medium',
    requiresJson: false,
    defaultTimeoutMs: 30000,
    defaultMaxOutputTokens: 1800,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: false
  },
  {
    key: 'cmq.question_generation',
    label: 'تولید سؤال',
    description: 'تولید پیش‌نویس سؤال؛ قواعد CMQ و تأیید انسانی همچنان الزامی است.',
    sensitivity: 'medium',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 3000,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  },
  {
    key: 'cmq.question_review',
    label: 'بازبینی سؤال',
    description: 'بررسی علمی، آموزشی و ساختاری پیش‌نویس سؤال.',
    sensitivity: 'high',
    requiresJson: true,
    defaultTimeoutMs: 45000,
    defaultMaxOutputTokens: 2500,
    allowFallback: true,
    requiresDataMinimization: true,
    requiresHumanApproval: true
  }
];

const BY_KEY = new Map(DEFINITIONS.map((item) => [item.key, Object.freeze(item)]));

export function listAiTaskDefinitions(): AiTaskDefinition[] {
  return DEFINITIONS.map((item) => ({ ...item }));
}

export function getAiTaskDefinition(taskKey: unknown): AiTaskDefinition | null {
  const key = String(taskKey || '').trim().toLowerCase();
  const definition = BY_KEY.get(key);
  return definition ? { ...definition } : null;
}

export function isAiTaskKey(taskKey: unknown): boolean {
  return getAiTaskDefinition(taskKey) !== null;
}
