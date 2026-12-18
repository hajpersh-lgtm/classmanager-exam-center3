/**
 * Deterministic Persian name ordering, independent of the cluster's locale.
 *
 * The roster used to be sorted in the browser with `localeCompare('fa')`. That
 * produced the natural Persian order, but an in-memory sort cannot be paged: a
 * page cut out of it can repeat or drop a row between two requests. Sorting in
 * SQL instead inherited the database collation, and every collation that is not
 * Persian sorts Persian by code point — پ چ ژ ک گ (U+067E..U+06AF) land *after*
 * ی instead of in their alphabetical places, and ک/ك, ی/ي, ه/ۀ are three
 * different letters.
 *
 * The expression below rebuilds the collation key inside PostgreSQL:
 *
 *   1. `lower` for Latin names (Persian has no case);
 *   2. strips the diacritics, tatweel and zero-width characters that must not
 *      affect the order — اعراب, نیم‌فاصله (U+200C), ZWSP (U+200B) and spaces;
 *   3. folds the Arabic/Persian spellings of one letter together
 *      (ي/ى/ئ→ی, ك→ک, ۀ/ة→ه, أ/إ/آ→ا);
 *   4. maps the 32 Persian letters to ASCII letters in Persian alphabetical
 *      order and compares the result under the `"C"` collation, which every
 *      PostgreSQL cluster has and which never depends on the server's locale.
 *
 * The result is the same order on PostgreSQL 16 and 18, on any host, and it is
 * a pure function of the name — so `ORDER BY <key>, id` is a total order and a
 * page boundary can never repeat or skip a student.
 */

/** Arabic diacritics and the tatweel: present in imported names, never ordered. */
const DIACRITICS = 'ًٌٍَُِّْـ';
/** Arabic spellings that must sort as their Persian letter. */
const FOLD_FROM = 'يىئكۀةأإآ';
const FOLD_TO = 'یییکههااا';
/** Persian alphabet, in its own order. */
const PERSIAN = 'ابپتثجچحخدذرزژسشصضطظعغفقکگلمنوهی';
/** One ASCII letter per Persian letter, in `C`-collation order (A..Z then a..f). */
const ASCII_ORDER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';

/**
 * SQL expression that yields the Persian sort key for `expression`.
 *
 * The caller supplies the (already trusted) column or subquery — this function
 * only wraps it, so it can never become an injection point.
 */
export function persianNameOrder(expression: string): string {
  const cleaned =
    `replace(replace(replace(translate(lower(${expression}), '${DIACRITICS}', ''), ' ', ''), ` +
    `chr(8204), ''), chr(8203), '')`;
  const folded = `translate(${cleaned}, '${FOLD_FROM}', '${FOLD_TO}')`;
  return `translate(${folded}, '${PERSIAN}', '${ASCII_ORDER}') COLLATE "C"`;
}
