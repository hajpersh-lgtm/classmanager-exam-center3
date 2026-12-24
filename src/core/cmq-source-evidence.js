/*
 * CMQ source evidence — the part of content validation that needs the document
 * itself, not the extractor's opinion about it.
 *
 * The text it works on is the one the app extracted from the document the
 * teacher uploaded — never text a CMQ package carries about itself. A package
 * and its questions travel in the same ZIP, so a fabricated question can bring
 * a fabricated «source» along; that is why `normalizeSource()` accepts only an
 * extraction bound to the uploaded file's SHA-256, and why a package's
 * `manifest.source.pages` is ignored as evidence.
 *
 * This module turns that text into a searchable index and answers one question
 * for every field of a draft:
 *
 *   «آیا این متن واقعاً در همان صفحه‌ای که سؤال ادعا می‌کند آمده است؟»
 *
 * The answer is evidence, not a score: the matched page and the excerpt of the
 * document that supported the match. Nothing here reads `provenance`, `confidence` or the
 * model's own claims — a question is only grounded when its own words are found
 * in the source text.
 *
 * Matching is deliberately conservative. Persian/Arabic letters are unified,
 * diacritics and zero-width marks are dropped, Persian and Arabic-Indic digits
 * become ASCII, and generic exam phrasing («کدام گزینه درست است») is ignored, so
 * a shared «کدام» can never pass for content. A field whose content words are
 * not in the text is reported as `missing`; a partial match is `partial`; only
 * a field found with enough of its own content words is `matched`.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const LIMITS = {
    maxPages: 2000,
    maxPageText: 20000,
    maxTotalChars: 4000000,
    maxExcerpt: 280
  };

  // What the extraction of the uploaded document itself reported. Only
  // `complete` can ever ground a question: a partial extraction means some page
  // of the file had no readable text, and an empty page can not prove anything.
  const EXTRACTION_STATUS = ['complete', 'partial', 'none', 'unsupported'];

  // A field needs at least this share of its content words inside the text.
  const MIN_COVERAGE = 0.6;
  // Short fields (an option such as «۴») must match completely; longer ones
  // need at least two shared content words.
  const SHORT_FIELD_TOKENS = 2;

  /**
   * Words that carry no content: Persian function words, exam phrasing and the
   * English equivalents. A match on these proves nothing about the document.
   */
  const STOPWORDS = new Set([
    'است', 'هست', 'نیست', 'بود', 'باشد', 'باشند', 'شود', 'شوند', 'شده', 'شد', 'کرد', 'کند', 'کنید', 'کنیم',
    'دهید', 'دهد', 'دارد', 'دارند', 'داشت', 'برای', 'درباره', 'از', 'به', 'در', 'با', 'را', 'که', 'این', 'آن',
    'یک', 'دو', 'سه', 'چهار', 'پنج', 'شش', 'هفت', 'هشت', 'نه', 'ده', 'کدام', 'کدامیک', 'گزینه', 'درست', 'صحیح',
    'نادرست', 'غلط', 'سوال', 'پاسخ', 'توضیح', 'بیان', 'بنویسید', 'انتخاب', 'می', 'نیز', 'یا', 'و', 'اگر', 'تا',
    'بر', 'هم', 'چه', 'چی', 'کسی', 'زیر', 'بالا', 'متن', 'کتاب', 'صفحه', 'فصل', 'درس', 'آزمون', 'امتحان',
    'شامل', 'مورد', 'طبق', 'براساس', 'دیگر', 'همه', 'هر', 'خیلی', 'بسیار', 'پس', 'اما', 'ولی', 'چون', 'زیرا',
    'بنابراین', 'مانند', 'مثل', 'کدام‌یک', 'چند', 'کدام‌یک‌از',
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'are', 'is', 'was', 'were', 'be',
    'been', 'being', 'have', 'has', 'had', 'which', 'what', 'who', 'whom', 'whose', 'when', 'where', 'why',
    'how', 'into', 'onto', 'over', 'under', 'about', 'above', 'below', 'between', 'through', 'during', 'before',
    'after', 'then', 'than', 'not', 'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must',
    'lesson', 'chapter', 'question', 'answer', 'correct', 'incorrect', 'option', 'options', 'choose', 'select',
    'true', 'false', 'following', 'statement', 'best', 'page', 'book', 'text', 'example', 'given'
  ]);

  const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
  const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

  function toPageNumber(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
    const text = String(value == null ? '' : value).trim();
    if (!/^[0-9]+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  /** Letter/digit normalization shared by the text and every field matched against it. */
  function canonical(value) {
    return String(value == null ? '' : value)
      .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, ' ')
      .replace(/[\u064b-\u0652\u0670\u0640]/g, '')
      // Arabic/Persian punctuation lives inside the same code block as the
      // letters, so it is removed explicitly instead of splitting a word in two.
      .replace(/[\u060c\u061b\u061f\u066a-\u066d\u06d4]/g, ' ')
      .replace(/[يى]/g, 'ی')
      .replace(/ك/g, 'ک')
      .replace(/[۰-۹]/g, (digit) => String(PERSIAN_DIGITS.indexOf(digit)))
      .replace(/[٠-٩]/g, (digit) => String(ARABIC_DIGITS.indexOf(digit)))
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** The content words of a value, in canonical form, with nothing generic left. */
  function tokens(value) {
    const out = new Set();
    const parts = canonical(value).toLowerCase().split(/[^0-9a-z\u0600-\u06ff]+/);
    parts.forEach((part) => {
      if (!part) return;
      if (STOPWORDS.has(part)) return;
      // A number is content on its own («۴», «۱۲»): it is what an option or a
      // numeric answer is made of, so it is kept at any length.
      if (/^[0-9]+$/.test(part)) {
        out.add(part);
        return;
      }
      if (part.length < 2) return;
      out.add(part);
    });
    return out;
  }

  /**
   * Reads the source pages a package carries, bounded and de-duplicated. A page
   * with no text is kept out of the index: an empty page can not support
   * anything, and pretending it does is exactly the failure this guards against.
   */
  function normalizePages(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const pages = [];
    const seen = new Set();
    let total = 0;
    list.forEach((row) => {
      if (!row || typeof row !== 'object') return;
      if (pages.length >= LIMITS.maxPages) return;
      const page = toPageNumber(row.page != null ? row.page : row.pageNumber);
      if (page == null || seen.has(page)) return;
      // The page text is kept as written (only whitespace collapsed) so the
      // excerpt shown to the teacher is the document's own wording, digits and
      // all; matching canonicalizes a copy of it.
      const text = String(row.text == null ? '' : row.text).replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxPageText);
      if (!text) return;
      if (total + text.length > LIMITS.maxTotalChars) return;
      total += text.length;
      seen.add(page);
      pages.push({ page: page, text: text });
    });
    pages.sort((a, b) => a.page - b.page);
    return pages;
  }

  /**
   * The one descriptor a question may be grounded against: the text the *app
   * itself* extracted from the document the teacher uploaded, bound to that
   * file's SHA-256.
   *
   * Nothing a package carries can produce this object. `manifest.source.pages`
   * lives inside the same ZIP as the questions, so a package can invent both a
   * question and the «source» that supposedly contains it; matching one against
   * the other proves only that the package is self-consistent. Only the server,
   * reading the uploaded bytes, can say what the document actually contains.
   *
   * Returns `null` when there is no usable extraction, so a caller can never
   * mistake «no document» for «document matched».
   */
  function normalizeSource(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const pages = normalizePages(raw.pages);
    const declared = String(raw.extractionStatus == null ? '' : raw.extractionStatus);
    const pageCount = toPageNumber(raw.pageCount);
    const hash = String(raw.fileHash == null ? '' : raw.fileHash).trim().toLowerCase();
    if (!pages.length && pageCount == null && EXTRACTION_STATUS.indexOf(declared) < 0) return null;
    const emptyPages = [];
    (Array.isArray(raw.emptyPages) ? raw.emptyPages : []).forEach((value) => {
      const page = toPageNumber(value);
      if (page != null && emptyPages.length < LIMITS.maxPages) emptyPages.push(page);
    });
    return {
      documentId: String(raw.documentId == null ? '' : raw.documentId).slice(0, 64) || null,
      fileHash: /^[a-f0-9]{64}$/.test(hash) ? hash : null,
      fileName: String(raw.fileName == null ? '' : raw.fileName).slice(0, 200),
      extractionStatus: EXTRACTION_STATUS.indexOf(declared) >= 0 ? declared : (pages.length ? 'partial' : 'none'),
      pageCount: pageCount,
      pages: pages,
      emptyPages: emptyPages
    };
  }

  // The index of one package's pages is built once and shared: the pages array
  // is the same object for every question of a batch.
  const cache = new WeakMap();

  const EMPTY = { entries: [], byPage: new Map(), pages: 0, chars: 0 };

  function index(pages) {
    if (!Array.isArray(pages) || !pages.length) return EMPTY;
    const cached = cache.get(pages);
    if (cached) return cached;
    const entries = [];
    let chars = 0;
    pages.forEach((row) => {
      if (!row || typeof row !== 'object') return;
      const page = toPageNumber(row.page);
      const text = String(row.text == null ? '' : row.text).replace(/\s+/g, ' ').trim();
      const search = canonical(text);
      if (page == null || !search) return;
      chars += search.length;
      entries.push({ page: page, text: text, search: search, tokens: tokens(search) });
    });
    const byPage = new Map();
    entries.forEach((entry) => byPage.set(entry.page, entry));
    const built = { entries: entries, byPage: byPage, pages: entries.length, chars: chars };
    cache.set(pages, built);
    return built;
  }

  /** The sentence of a page that shares the most content words with a field. */
  function excerptFor(entry, wanted) {
    const sentences = String(entry.text || '').split(/[.؟!?؛\n]+/).map((row) => row.trim()).filter(Boolean);
    let best = '';
    let bestScore = -1;
    sentences.forEach((sentence) => {
      const inside = tokens(sentence);
      let score = 0;
      wanted.forEach((token) => {
        if (inside.has(token)) score += 1;
      });
      if (score > bestScore) {
        bestScore = score;
        best = sentence;
      }
    });
    const excerpt = (best || entry.text || '').slice(0, LIMITS.maxExcerpt).trim();
    return excerpt;
  }

  function sufficient(size, matched, coverage) {
    if (size <= SHORT_FIELD_TOKENS) return matched === size;
    return matched >= 2 && coverage >= MIN_COVERAGE;
  }

  /**
   * Locates one field of a question in the source.
   *
   * The page the question cites is tried first; when the words are only found
   * elsewhere, that other page is reported (a question may continue on the next
   * page) so the evidence keeps a real page number either way.
   *
   * Returns `{ state, tokens, matched, coverage, page, excerpt }` where state is
   * `matched`, `partial` (some content words found) or `missing` (none), and
   * `none` when the field carries no content word to match at all.
   */
  function locate(source, value, citedPage) {
    const wanted = tokens(value);
    const base = { state: 'none', tokens: wanted.size, matched: 0, coverage: 0, page: null, excerpt: '' };
    if (!source || !source.entries.length || !wanted.size) return base;

    const cited = citedPage == null ? null : source.byPage.get(citedPage);
    const order = cited ? [cited] : [];
    source.entries.forEach((entry) => {
      if (!cited || entry.page !== cited.page) order.push(entry);
    });

    let best = null;
    for (let i = 0; i < order.length; i += 1) {
      const entry = order[i];
      let matched = 0;
      wanted.forEach((token) => {
        if (entry.tokens.has(token)) matched += 1;
      });
      const coverage = matched / wanted.size;
      if (!best || matched > best.matched) best = { entry: entry, matched: matched, coverage: coverage };
      if (sufficient(wanted.size, matched, coverage)) {
        return {
          state: 'matched',
          tokens: wanted.size,
          matched: matched,
          coverage: coverage,
          page: entry.page,
          excerpt: excerptFor(entry, wanted)
        };
      }
    }
    if (!best || !best.matched) return Object.assign({}, base, { state: 'missing' });
    return {
      state: 'partial',
      tokens: wanted.size,
      matched: best.matched,
      coverage: best.coverage,
      page: best.entry.page,
      excerpt: excerptFor(best.entry, wanted)
    };
  }

  /**
   * Whether a value appears in the source as that phrase — its words together,
   * in order, not scattered over the page.
   *
   * `locate` answers «are this field's words in the document?» with a coverage
   * rule, because an option or a statement may be phrased in its own words. A
   * fill key is different: it is the removed phrase itself, so a key that only
   * shares most of its words was extended with its neighbours or with an
   * explanation, and has to be looked at by the teacher.
   */
  function containsPhrase(source, value) {
    const phrase = canonical(value);
    if (!source || !source.entries.length || !phrase) return false;
    return source.entries.some((entry) => entry.search.indexOf(phrase) >= 0);
  }

  CM.cmqSource = {
    LIMITS,
    MIN_COVERAGE,
    EXTRACTION_STATUS,
    canonical,
    tokens,
    normalizePages,
    normalizeSource,
    index,
    locate,
    containsPhrase,
    excerptFor
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.cmqSource;
})(typeof window !== 'undefined' ? window : globalThis);
