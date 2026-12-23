/**
 * The exam settings that decide how one attempt actually runs.
 *
 * They live in `exams.settings` (a jsonb column), are frozen into the published
 * snapshot at publication and are copied once more into the attempt when it
 * starts. Three places read them, and they must agree:
 *
 *  - the teacher's exam form writes them through `cleanSettings`,
 *  - the student's attempt payload carries the effective values, so the browser
 *    only draws what the server will enforce,
 *  - the API enforces them on every write (navigation, answer feedback,
 *    proctoring) and never trusts the browser.
 *
 * Every default is the behaviour the system had before the settings existed, so
 * an old exam — and an old attempt snapshot that never stored them — keeps
 * running exactly as it did:
 *
 *  - `shuffleQuestions` off: the questions keep the teacher's own order,
 *  - `allowPreviousQuestion` on: the student may move back and forth,
 *  - `proctoringEnabled` off: no new monitoring event is stored,
 *  - `releaseAnswers`/`releaseExplanation` on, `showScoreBeforeRelease` off:
 *    the release policy the release route already applied.
 */

export type ExamType = 'practice' | 'graded';

export interface ExamSettingsInput {
  releaseAnswers?: unknown;
  releaseExplanation?: unknown;
  showScoreBeforeRelease?: unknown;
  shuffleQuestions?: unknown;
  allowPreviousQuestion?: unknown;
  proctoringEnabled?: unknown;
  grading?: unknown;
}

/** The effective settings of one exam or one attempt. */
export interface EffectiveExamSettings {
  examType: ExamType;
  shuffleQuestions: boolean;
  allowPreviousQuestion: boolean;
  proctoringEnabled: boolean;
  releaseAnswers: boolean;
  releaseExplanation: boolean;
  showScoreBeforeRelease: boolean;
}

/** The exam's type, normalised: anything but `practice` is a graded exam. */
export function examTypeOf(type: unknown): ExamType {
  return type === 'practice' ? 'practice' : 'graded';
}

/**
 * The settings as the server will apply them.
 *
 * `type` is the exam's own column (`exams.type`), kept separate from the jsonb
 * settings so a legacy row without any settings still answers correctly.
 */
export function resolveExamSettings(settings: ExamSettingsInput | null | undefined, type: unknown): EffectiveExamSettings {
  const raw = settings && typeof settings === 'object' ? settings : {};
  return {
    examType: examTypeOf(type),
    // A boolean is the only thing that turns a switch on: a string `'false'`
    // sent by a hand-written request is not a decision to shuffle.
    shuffleQuestions: raw.shuffleQuestions === true,
    allowPreviousQuestion: raw.allowPreviousQuestion !== false,
    proctoringEnabled: raw.proctoringEnabled === true,
    releaseAnswers: raw.releaseAnswers !== false,
    releaseExplanation: raw.releaseExplanation !== false,
    showScoreBeforeRelease: raw.showScoreBeforeRelease === true
  };
}

/** The teacher-facing write of the settings: only these keys are stored. */
export function cleanExamSettings(input: unknown): Record<string, unknown> {
  const settings = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const effective = resolveExamSettings(settings, settings.examType);
  return {
    releaseAnswers: effective.releaseAnswers,
    releaseExplanation: effective.releaseExplanation,
    showScoreBeforeRelease: effective.showScoreBeforeRelease,
    shuffleQuestions: effective.shuffleQuestions,
    allowPreviousQuestion: effective.allowPreviousQuestion,
    proctoringEnabled: effective.proctoringEnabled,
    // null means «use the workspace auto-grading rules» at publish time.
    grading: settings.grading && typeof settings.grading === 'object' ? settings.grading : null
  };
}

/** The subset a student's browser is allowed to know. */
export function studentSettingsOf(settings: ExamSettingsInput | null | undefined, type: unknown) {
  return studentSettingsFrom(resolveExamSettings(settings, type));
}

/** The same subset, from settings already resolved for one attempt. */
export function studentSettingsFrom(effective: EffectiveExamSettings) {
  return {
    examType: effective.examType,
    shuffleQuestions: effective.shuffleQuestions,
    allowPreviousQuestion: effective.allowPreviousQuestion,
    proctoringEnabled: effective.proctoringEnabled,
    releaseAnswers: effective.releaseAnswers,
    releaseExplanation: effective.releaseExplanation,
    showScoreBeforeRelease: effective.showScoreBeforeRelease
  };
}
