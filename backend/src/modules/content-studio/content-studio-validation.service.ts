import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { shared } from '../../shared/engine';
import { COMPLIANCE_MODES, isOneOf } from './content-studio.constants';

const D = shared.dedup;

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  path?: string;
}

export interface StudioSourceContext {
  sourceId: string | null;
  sourceTitle: string;
  licenseStatus: string;
  pageFrom?: number | null;
  pageTo?: number | null;
  pages: Array<{ pageNumber: number; text: string; isScanned: boolean }>;
}

export interface StudioQuestionContext {
  requestId: string;
  sourceId: string | null;
  sourceTitle: string;
  licenseStatus: string;
  /** All sources attached to the request (multi-source provenance). */
  sources?: StudioSourceContext[];
  grade: string;
  subject: string;
  chapter: string;
  topic: string;
  subtopic: string;
  learningObjective: string;
  difficulty: string;
  requestedType: string;
  complianceMode: string;
  provider: string;
  model: string;
  pages: Array<{ pageNumber: number; text: string; isScanned: boolean }>;
  pageFrom?: number | null;
  pageTo?: number | null;
}

export interface ValidationResult {
  payload: Record<string, any>;
  issues: ValidationIssue[];
  blocking: boolean;
  sourceVerified: boolean;
  sourceVerificationNote: string;
  beyondTextbook: boolean;
  sourceId: string | null;
  sourcePage: number | null;
}

export interface DuplicateResult {
  duplicateFlag: boolean;
  score: number;
  duplicateOfQuestionId: string | null;
  matchType: 'exact' | 'similar' | null;
}

const CMQ_TO_APP: Record<string, string> = {
  single_choice: 'mcq',
  multiple_select: 'multi',
  true_false: 'tf',
  essay: 'essay',
  fill_blank: 'fill',
  matching: 'matching',
  numeric: 'numeric',
  short_answer: 'short'
};

/**
 * Stop words and generic exam phrasing that must never count as content
 * evidence when matching a question against a textbook page.
 */
const GENERIC_TOKENS = new Set(
  [
    'است', 'هست', 'نیست', 'بود', 'باشد', 'باشند', 'شود', 'شوند', 'شده', 'شد', 'کرد', 'کند', 'کنید', 'کنیم',
    'دهید', 'دهد', 'دارد', 'دارند', 'داشت', 'برای', 'درباره', 'دربارهٔ', 'از', 'به', 'در', 'با', 'را', 'که',
    'این', 'آن', 'یک', 'دو', 'سه', 'چهار', 'پنج', 'شش', 'هفت', 'هشت', 'نه', 'ده', 'کدام', 'کدامیک', 'کدام‌یک',
    'گزینه', 'گزینهٔ', 'درست', 'صحیح', 'نادرست', 'غلط', 'سؤال', 'سوال', 'پاسخ', 'توضیح', 'بیان', 'بنویسید',
    'انتخاب', 'می', 'می‌شود', 'می‌دهد', 'نیز', 'یا', 'و', 'اگر', 'تا', 'بر', 'هم', 'چه', 'چی', 'کسی', 'زیر',
    'بالا', 'متن', 'کتاب', 'صفحه', 'فصل', 'درس', 'آزمون', 'امتحان', 'شامل', 'مورد', 'طبق', 'براساس', 'براساس',
    'زیر', 'دیگر', 'همه', 'هر', 'خیلی', 'بسیار', 'پس', 'اما', 'ولی', 'چون', 'زیرا', 'بنابراین', 'مانند', 'مثل',
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'are', 'is', 'was', 'were', 'be',
    'been', 'being', 'have', 'has', 'had', 'which', 'what', 'who', 'whom', 'whose', 'when', 'where', 'why',
    'how', 'into', 'onto', 'over', 'under', 'about', 'above', 'below', 'between', 'through', 'during', 'before',
    'after', 'then', 'than', 'not', 'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must',
    'lesson', 'chapter', 'question', 'answer', 'correct', 'incorrect', 'option', 'options', 'choose', 'select',
    'true', 'false', 'following', 'statement', 'best', 'best', 'page', 'book', 'text', 'example', 'given'
  ].map((token) => D.normalize(token))
);

const MIN_SHARED_CONTENT_TOKENS = 2;
const MIN_QUESTION_COVERAGE = 0.25;

function parseExplicitPageNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function contentTokens(value: string): Set<string> {
  const tokens = new Set<string>();
  for (const token of D.tokens(value)) {
    if (token.length < 3) continue;
    if (/^[0-9]+$/.test(token)) continue;
    if (GENERIC_TOKENS.has(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

function faToEnDigits(value: string): string {
  const persian = '۰۱۲۳۴۵۶۷۸۹';
  const arabic = '٠١٢٣٤٥٦٧٨٩';
  return String(value || '').replace(/[۰-۹٠-٩]/g, (ch) => {
    const p = persian.indexOf(ch);
    if (p >= 0) return String(p);
    return String(arabic.indexOf(ch));
  });
}

function normalizeNumbers(value: string): string {
  return faToEnDigits(value).replace(/\d+(?:[.,]\d+)?/g, '#');
}

function contentIdentity(payload: Record<string, any>): Record<string, any> {
  return {
    type: payload.type || '',
    text: payload.text || '',
    options: payload.options || [],
    correct: payload.correct === undefined ? null : payload.correct,
    correctIndexes: payload.correctIndexes || [],
    pairs: payload.pairs || [],
    numericAnswer: payload.numericAnswer === undefined ? null : payload.numericAnswer,
    acceptedAnswers: payload.acceptedAnswers || []
  };
}

/**
 * Server-side quality gate for AI-generated questions.
 *
 * Every candidate is normalized and validated through the same shared schema
 * the teacher question bank uses, so a generated question is CMQ-compatible by
 * construction. On top of that this service checks duplicate options, a single
 * correct answer for multiple-choice questions, explanation/answer
 * contradictions, formula/number sanity, source-page support and near-duplicate
 * similarity (including questions that only changed numbers or names).
 */
@Injectable()
export class ContentStudioValidationService {
  constructor(private readonly dataSource: DataSource) {}

  contentHash(payload: Record<string, any>): string {
    return D.canonicalJson(contentIdentity(payload));
  }

  validate(raw: Record<string, any>, ctx: StudioQuestionContext): ValidationResult {
    const input = raw && typeof raw === 'object' ? raw : {};
    const issues: ValidationIssue[] = [];
    const requested = String(input.type || ctx.requestedType || 'mcq');
    const mappedType = CMQ_TO_APP[requested] || (requested === 'conceptual' || requested === 'combined' ? 'mcq' : requested);
    const difficulty = String(input.difficulty || ctx.difficulty || 'متوسط');

    const sources: StudioSourceContext[] =
      Array.isArray(ctx.sources) && ctx.sources.length
        ? ctx.sources
        : [
            {
              sourceId: ctx.sourceId ?? null,
              sourceTitle: ctx.sourceTitle || '',
              licenseStatus: ctx.licenseStatus || '',
              pageFrom: ctx.pageFrom ?? null,
              pageTo: ctx.pageTo ?? null,
              pages: ctx.pages || []
            }
          ];
    const rawCitedSourceId = input.sourceId ?? input.source_id;
    const citedSourceId = typeof rawCitedSourceId === 'string' ? rawCitedSourceId.trim() : '';
    let chosenSource: StudioSourceContext | null = null;
    let attributionIssue = '';
    if (!citedSourceId) {
      attributionIssue =
        sources.length > 1
          ? 'منبع سؤال مشخص نشده است؛ در درخواست چندمنبعی هر سؤال باید شناسهٔ منبع خود را ذکر کند.'
          : 'شناسهٔ منبع سؤال ذکر نشده است؛ استناد کتاب قابل تأیید نیست.';
    } else {
      chosenSource = sources.find((source) => source.sourceId && source.sourceId === citedSourceId) || null;
      if (!chosenSource) {
        attributionIssue =
          sources.length > 1
            ? 'منبع اعلام‌شده در فهرست منابع این درخواست وجود ندارد.'
            : 'شناسهٔ منبع اعلام‌شده با منبع این درخواست تطبیق ندارد.';
      }
    }
    // The model must cite an explicit positive integer page. Missing, null,
    // empty, zero, negative, fractional or non-numeric values are rejected
    // outright; there is no fallback to pageFrom or the first page.
    const sourcePage = chosenSource ? parseExplicitPageNumber(input.sourcePage) : null;
    const pageWithinRange =
      chosenSource != null &&
      sourcePage != null &&
      (chosenSource.pageFrom == null || sourcePage >= Number(chosenSource.pageFrom)) &&
      (chosenSource.pageTo == null || sourcePage <= Number(chosenSource.pageTo));
    const matchedPage =
      pageWithinRange && chosenSource != null
        ? chosenSource.pages.find((page) => Number(page.pageNumber) === sourcePage) || null
        : null;
    // Only a real, in-range, extracted page with usable text is stored as
    // provenance; scanned or empty pages and invented pages are never
    // persisted as a confirmed citation.
    const citationPage =
      matchedPage != null && matchedPage.isScanned !== true && String(matchedPage.text || '').trim()
        ? sourcePage
        : null;

    const candidate: Record<string, any> = {
      text: input.text || '',
      type: mappedType,
      subject: ctx.subject,
      grade: ctx.grade,
      chapter: ctx.chapter,
      topic: ctx.topic,
      skill: ctx.subtopic || '',
      difficulty,
      points: input.points != null ? input.points : 1,
      explanation: input.explanation || '',
      tags: Array.isArray(input.tags) ? input.tags : [],
      formulas: input.formulas || [],
      options: input.options || [],
      correct: input.correct,
      correctIndexes: input.correctIndexes,
      pairs: input.pairs || [],
      numericAnswer: input.numericAnswer,
      tolerance: input.tolerance,
      acceptedAnswers: input.acceptedAnswers || input.accepted || []
    };

    let draft: Record<string, any>;
    try {
      draft = shared.schema.normalizeQuestionDraft(candidate);
      const schemaProblems = shared.schema.validateQuestionDraft(draft);
      for (const message of schemaProblems) {
        issues.push({ code: 'SCHEMA_INVALID', severity: 'error', message });
      }
    } catch (error) {
      draft = candidate;
      issues.push({
        code: 'SCHEMA_INVALID',
        severity: 'error',
        message: 'ساختار سؤال با استاندارد CMQ سازگار نیست.'
      });
    }

    // --- multiple-choice structural checks --------------------------------
    if (draft.type === 'mcq') {
      const options = Array.isArray(draft.options) ? draft.options : [];
      const seen = new Set<string>();
      for (const option of options) {
        const key = D.normalize(option);
        if (!key) {
          issues.push({ code: 'OPTION_EMPTY', severity: 'error', message: 'گزینهٔ خالی یا بی‌معنی در سؤال وجود دارد.' });
        } else if (seen.has(key)) {
          issues.push({ code: 'OPTION_DUPLICATE', severity: 'error', message: 'گزینه‌های تکراری در سؤال وجود دارد.' });
        }
        seen.add(key);
      }
      if (Array.isArray(input.correctIndexes) && input.correctIndexes.length > 1) {
        issues.push({
          code: 'MULTIPLE_CORRECT',
          severity: 'error',
          message: 'سؤال تک‌گزینه‌ای بیش از یک پاسخ صحیح دارد.'
        });
      }
      const contradiction = this.explanationContradiction(String(draft.explanation || ''), Number(draft.correct));
      if (contradiction) {
        issues.push({
          code: 'EXPLANATION_CONTRADICTION',
          severity: 'error',
          message: contradiction
        });
      }
    }

    if (draft.type === 'multi') {
      const options = Array.isArray(draft.options) ? draft.options : [];
      const seen = new Set<string>();
      for (const option of options) {
        const key = D.normalize(option);
        if (!key) {
          issues.push({ code: 'OPTION_EMPTY', severity: 'error', message: 'گزینهٔ خالی یا بی‌معنی در سؤال وجود دارد.' });
        } else if (seen.has(key)) {
          issues.push({ code: 'OPTION_DUPLICATE', severity: 'error', message: 'گزینه‌های تکراری در سؤال وجود دارد.' });
        }
        seen.add(key);
      }
    }

    // --- math / formula checks -------------------------------------------
    const formulas = Array.isArray(draft.formulas) ? draft.formulas : [];
    formulas.forEach((formula: string, index: number) => {
      if (this.unbalancedBraces(formula)) {
        issues.push({
          code: 'FORMULA_INVALID',
          severity: 'error',
          message: `فرمول شمارهٔ ${index + 1} ساختار آکولاد متوازن ندارد.`,
          path: `formulas.${index}`
        });
      }
    });
    if (draft.type === 'numeric' && draft.numericAnswer != null && !Number.isFinite(Number(draft.numericAnswer))) {
      issues.push({ code: 'NUMERIC_INVALID', severity: 'error', message: 'پاسخ عددی معتبر نیست.' });
    }
    if (draft.type === 'numeric' && Number.isFinite(Number(draft.numericAnswer))) {
      const unitText = `${draft.text || ''} ${draft.explanation || ''}`;
      if (/[۰-۹0-9]\s*[a-zA-Z]/.test(unitText) && !/[a-zA-Z]{1,8}/.test(String(draft.explanation || ''))) {
        issues.push({
          code: 'UNIT_HINT_MISSING',
          severity: 'warning',
          message: 'واحد یا مراحل حل در پاسخ تشریحی مسئله ذکر نشده است.'
        });
      }
    }

    // --- explanation quality ---------------------------------------------
    const explanation = String(draft.explanation || '').trim();
    if (!explanation) {
      issues.push({
        code: 'EXPLANATION_MISSING',
        severity: 'warning',
        message: 'پاسخ تشریحی برای این سؤال ثبت نشده است.'
      });
    } else if (explanation.length < 10) {
      issues.push({
        code: 'EXPLANATION_SHORT',
        severity: 'warning',
        message: 'پاسخ تشریحی بسیار کوتاه است و برای سطح تحصیلی کافی به نظر نمی‌رسد.'
      });
    }

    // --- source verification ---------------------------------------------
    const verification = chosenSource
      ? this.verifySource(draft, sourcePage, chosenSource)
      : { verified: false, note: attributionIssue || 'منبع سؤال قابل تشخیص نیست؛ استناد کتاب قابل تأیید نیست.' };
    if (!verification.verified) {
      issues.push({
        code: 'SOURCE_UNVERIFIED',
        severity: 'warning',
        message: verification.note
      });
    }

    // --- compliance mode marker ------------------------------------------
    const complianceMode = isOneOf(COMPLIANCE_MODES, ctx.complianceMode) ? ctx.complianceMode : 'exact';
    const beyondTextbook = complianceMode === 'beyond';
    if (beyondTextbook) {
      issues.push({
        code: 'BEYOND_TEXTBOOK',
        severity: 'info',
        message: 'این سؤال در حالت «فراتر از کتاب» تولید شده است.'
      });
    }

    const payload: Record<string, any> = Object.assign({}, draft, {
      subtopic: ctx.subtopic || '',
      learningObjective: ctx.learningObjective || '',
      gradingGuide: String(input.gradingGuide || input.rubric || '').slice(0, 4000),
      sourceId: chosenSource?.sourceId ?? null,
      source: {
        sourceId: chosenSource?.sourceId ?? null,
        title: chosenSource?.sourceTitle || '',
        licenseStatus: chosenSource?.licenseStatus || '',
        page: citationPage,
        verified: verification.verified
      },
      sourcePage: citationPage,
      sourceVerified: verification.verified,
      complianceMode,
      beyondTextbook,
      origin: 'ai_content_studio',
      generationRequestId: ctx.requestId,
      provider: ctx.provider,
      model: ctx.model,
      humanReviewStatus: 'pending',
      cmq: {
        version: 1,
        provenance: 'inferred',
        sourceProvenance: 'unknown',
        page: citationPage,
        extraction: { provider: ctx.provider, model: ctx.model, promptVersion: 'content-studio-v1' }
      }
    });

    return {
      payload,
      issues,
      blocking: issues.some((issue) => issue.severity === 'error'),
      sourceVerified: verification.verified,
      sourceVerificationNote: verification.note,
      beyondTextbook,
      sourceId: chosenSource?.sourceId ?? null,
      sourcePage: citationPage
    };
  }

  /**
   * Finds a near/exact duplicate across both the studio staging area and the
   * central question bank. Comparison combines the exact canonical content
   * hash with token similarity, plus a digit/name-normalized comparison so a
   * question that only changed numbers is still caught.
   */
  async findDuplicate(payload: Record<string, any>, excludeId?: string): Promise<DuplicateResult> {
    const hash = this.contentHash(payload);
    const text = [payload.text || '', ...(Array.isArray(payload.options) ? payload.options : [])].join(' ');
    const normalizedText = normalizeNumbers(text);
    const grade = String(payload.grade || '');
    const subject = String(payload.subject || '');

    const studioRows: any[] = await this.dataSource.query(
      `SELECT id, payload FROM ai_content_questions
        WHERE status NOT IN ('rejected', 'archived') AND id <> COALESCE($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        ORDER BY created_at DESC LIMIT 500`,
      [excludeId || null]
    );
    const bankRows: any[] = await this.dataSource.query(
      `SELECT id, payload FROM questions
        WHERE status = 'active' AND ($1 = '' OR payload->>'grade' = $1) AND ($2 = '' OR payload->>'subject' = $2)
        ORDER BY updated_at DESC LIMIT 500`,
      [grade, subject]
    );

    let best: DuplicateResult = { duplicateFlag: false, score: 0, duplicateOfQuestionId: null, matchType: null };
    const inspect = (id: string, other: Record<string, any>) => {
      if (!other || typeof other !== 'object') return;
      const otherHash = this.contentHash(other);
      if (otherHash === hash) {
        best = { duplicateFlag: true, score: 1, duplicateOfQuestionId: id, matchType: 'exact' };
        return;
      }
      const otherText = [other.text || '', ...(Array.isArray(other.options) ? other.options : [])].join(' ');
      const rawScore = D.similarity(text, otherText);
      const numberScore = D.similarity(normalizedText, normalizeNumbers(otherText));
      const score = Math.max(rawScore, numberScore);
      if (score >= 0.75 && score > best.score) {
        best = { duplicateFlag: true, score: Number(score.toFixed(4)), duplicateOfQuestionId: id, matchType: 'similar' };
      }
    };

    for (const row of studioRows) inspect(String(row.id), row.payload);
    if (best.matchType !== 'exact') {
      for (const row of bankRows) inspect(String(row.id), row.payload);
    }
    return best;
  }

  private verifySource(
    draft: Record<string, any>,
    sourcePage: number | null,
    source: StudioSourceContext
  ): { verified: boolean; note: string } {
    const title = source.sourceTitle ? `منبع «${source.sourceTitle}»` : 'منبع';
    if (!source.pages.length) {
      return { verified: false, note: `متن استخراج‌شدهٔ ${title} در دسترس نیست؛ استناد کتاب قابل تأیید نیست.` };
    }
    if (sourcePage == null) {
      return {
        verified: false,
        note: `شمارهٔ صفحه به‌صورت صریح و عدد صحیح مثبت ذکر نشده است؛ استناد به ${title} قابل تأیید نیست.`
      };
    }
    if ((source.pageFrom != null && sourcePage < Number(source.pageFrom)) || (source.pageTo != null && sourcePage > Number(source.pageTo))) {
      return { verified: false, note: `صفحهٔ ${sourcePage} خارج از محدودهٔ صفحات انتخاب‌شدهٔ ${title} است.` };
    }
    const cited = source.pages.find((page) => Number(page.pageNumber) === sourcePage);
    if (!cited) {
      return { verified: false, note: `صفحهٔ ${sourcePage} در متن استخراج‌شدهٔ ${title} پیدا نشد.` };
    }
    if (cited.isScanned) {
      return { verified: false, note: `صفحهٔ ${sourcePage} در ${title} اسکن‌شده است و متن آن برای تطبیق در دسترس نیست.` };
    }
    const pageText = String(cited.text || '');
    if (!pageText.trim()) {
      return { verified: false, note: 'متن صفحهٔ منبع خالی است؛ استناد کتاب قابل تأیید نیست.' };
    }
    // Only this single cited page is compared — never the whole source.
    const pageTokens = contentTokens(pageText);
    const questionTokens = contentTokens(
      [draft.text || '', ...(Array.isArray(draft.options) ? draft.options : [])].join(' ')
    );
    if (questionTokens.size === 0 || pageTokens.size === 0) {
      return {
        verified: false,
        note: `شواهد محتوایی کافی برای تطبیق سؤال با صفحهٔ ${sourcePage} ${title} وجود ندارد؛ بررسی انسانی لازم است.`
      };
    }
    let shared = 0;
    questionTokens.forEach((token) => {
      if (pageTokens.has(token)) shared += 1;
    });
    const coverage = shared / questionTokens.size;
    if (shared < MIN_SHARED_CONTENT_TOKENS || coverage < MIN_QUESTION_COVERAGE) {
      return {
        verified: false,
        note: `تطبیق محتوایی کافی میان سؤال و متن صفحهٔ ${sourcePage} ${title} یافت نشد؛ استناد کتاب نیازمند بررسی انسانی است.`
      };
    }
    return {
      verified: true,
      note: `متن سؤال با محتوای صفحهٔ ${sourcePage} ${title} تطبیق داده شد.`
    };
  }

  private explanationContradiction(explanation: string, correctIndex: number): string | null {
    if (!explanation) return null;
    const normalized = faToEnDigits(explanation);
    const patterns = [
      /پاسخ\s+صحیح\s+گزینه\s*(?:ی|ٔ)?\s*([0-9]+)/g,
      /گزینه\s*(?:ی|ٔ)?\s*([0-9]+)\s+(?:صحیح|درست)\s+است/g
    ];
    for (const pattern of patterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(normalized)) !== null) {
        const stated = Number(match[1]);
        if (Number.isInteger(stated) && stated >= 1 && stated - 1 !== correctIndex) {
          return `پاسخ تشریحی گزینهٔ ${stated} را صحیح اعلام می‌کند، اما گزینهٔ صحیح ثبت‌شده ${correctIndex + 1} است.`;
        }
      }
    }
    return null;
  }

  private unbalancedBraces(value: string): boolean {
    const text = String(value || '');
    if (!text.trim()) return true;
    let depth = 0;
    for (const ch of text) {
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth < 0) return true;
      }
    }
    return depth !== 0;
  }
}
