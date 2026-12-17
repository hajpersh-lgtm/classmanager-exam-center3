/**
 * Shared pagination / sorting contract for the platform admin panel.
 *
 * Every admin list endpoint answers with the same envelope so the UI can draw
 * one pager everywhere:
 *
 *   { items, total, page, pageSize, totalPages }
 *
 * Sorting is only ever applied through an explicit allowlist: the caller picks
 * a logical key (`createdAt`), the server maps it to a trusted column
 * expression (`u.created_at`). A value that is not in the allowlist is ignored
 * instead of being concatenated into SQL, so `sort=` can never become an
 * injection point. The row cap is enforced here too, so no request can ask for
 * the whole table.
 */
export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
/** Upper bound used by CSV export, which legitimately needs more rows. */
export const EXPORT_MAX_ROWS = 5000;

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface PageResult<T> extends PageMeta {
  items: T[];
}

export interface PaginationOptions {
  /** Logical sort key → trusted column expression. */
  sortable: Record<string, string>;
  defaultSort: string;
  defaultOrder?: 'ASC' | 'DESC';
  defaultPageSize?: number;
  maxPageSize?: number;
}

export interface ParsedPage {
  page: number;
  pageSize: number;
  skip: number;
  take: number;
  sortKey: string;
  column: string;
  order: 'ASC' | 'DESC';
}

function positiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

export function parsePagination(
  query: { page?: unknown; pageSize?: unknown; sort?: unknown; order?: unknown } | null | undefined,
  options: PaginationOptions
): ParsedPage {
  const maxPageSize = Math.max(1, Math.min(options.maxPageSize || MAX_PAGE_SIZE, EXPORT_MAX_ROWS));
  const defaultPageSize = Math.max(1, Math.min(options.defaultPageSize || DEFAULT_PAGE_SIZE, maxPageSize));
  const page = positiveInt(query?.page, 1);
  const pageSize = Math.min(positiveInt(query?.pageSize, defaultPageSize), maxPageSize);

  const requestedSort = String(query?.sort || '');
  const sortKey = Object.prototype.hasOwnProperty.call(options.sortable, requestedSort)
    ? requestedSort
    : options.defaultSort;
  const column = options.sortable[sortKey] || options.sortable[options.defaultSort];

  const requestedOrder = String(query?.order || '').toLowerCase();
  const fallbackOrder = options.defaultOrder || 'DESC';
  const order: 'ASC' | 'DESC' = requestedOrder === 'asc' ? 'ASC' : requestedOrder === 'desc' ? 'DESC' : fallbackOrder;

  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize, sortKey, column, order };
}

export function pageResult<T>(items: T[], total: number, parsed: Pick<ParsedPage, 'page' | 'pageSize'>): PageResult<T> {
  const safeTotal = Math.max(0, Number(total) || 0);
  return {
    items,
    total: safeTotal,
    page: parsed.page,
    pageSize: parsed.pageSize,
    totalPages: Math.max(1, Math.ceil(safeTotal / parsed.pageSize))
  };
}

/**
 * Safety ceiling for the legacy (unpaginated) list shape.
 *
 * The teacher list endpoints answered with a bare array before pagination was
 * offered, and the workspace UI still reads that array and filters it in the
 * browser. Dropping the array shape would break those clients, so a request
 * without `page`/`pageSize` keeps the array — but it is bounded here, so no
 * request can make the server materialise an entire table into memory. A
 * caller that needs the rows beyond the ceiling asks for the paginated shape.
 */
export const LEGACY_LIST_MAX_ROWS = 1000;

export interface ListWindow {
  /** True only when the caller explicitly asked for the paginated envelope. */
  paginated: boolean;
  page: number;
  pageSize: number;
  skip: number;
  take: number;
}

export interface ListWindowOptions {
  defaultPageSize?: number;
  maxPageSize?: number;
  /** Row ceiling applied to the legacy array shape (default 1000). */
  legacyMaxRows?: number;
}

function present(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some((entry) => present(entry));
  return String(value).trim() !== '';
}

/**
 * Pagination for a list endpoint that must stay backward compatible.
 *
 * - `?page=`/`?pageSize=` present → the shared `{ items, total, page, pageSize,
 *   totalPages }` envelope, `pageSize` clamped to `maxPageSize` (100 by
 *   default), so a client can never ask for the whole table.
 * - neither present → the endpoint answers exactly as it did before (a bare
 *   array), limited to `LEGACY_LIST_MAX_ROWS` rows.
 *
 * Junk values never throw: a bad `page` falls back to 1 and a bad `pageSize`
 * to the default, because a paging parameter must not turn a list into a 400.
 */
export function parseListWindow(
  query: { page?: unknown; pageSize?: unknown } | null | undefined,
  options: ListWindowOptions = {}
): ListWindow {
  const maxPageSize = Math.max(1, Math.min(options.maxPageSize || MAX_PAGE_SIZE, EXPORT_MAX_ROWS));
  const defaultPageSize = Math.max(1, Math.min(options.defaultPageSize || DEFAULT_PAGE_SIZE, maxPageSize));
  const legacyMaxRows = Math.max(1, Math.min(options.legacyMaxRows || LEGACY_LIST_MAX_ROWS, EXPORT_MAX_ROWS));

  if (!present(query?.page) && !present(query?.pageSize)) {
    return { paginated: false, page: 1, pageSize: legacyMaxRows, skip: 0, take: legacyMaxRows };
  }

  const page = positiveInt(query?.page, 1);
  const pageSize = Math.min(positiveInt(query?.pageSize, defaultPageSize), maxPageSize);
  return { paginated: true, page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

/**
 * Runs a query builder under a list window and reports the rows plus the total
 * the envelope needs. The `COUNT(*)` is only issued for a paginated request:
 * the legacy array shape never reads it, so it costs exactly one query fewer.
 */
export async function runListWindow<Row>(
  qb: {
    take(count: number): any;
    skip(offset: number): any;
    getMany(): Promise<Row[]>;
    getManyAndCount(): Promise<[Row[], number]>;
  },
  window: ListWindow
): Promise<{ rows: Row[]; total: number }> {
  qb.take(window.take);
  if (!window.paginated) return { rows: await qb.getMany(), total: 0 };
  qb.skip(window.skip);
  const [rows, total] = await qb.getManyAndCount();
  return { rows, total };
}

/** The response body for a list window: array when legacy, envelope when paged. */
export function listResponse<T>(items: T[], total: number, window: ListWindow): T[] | PageResult<T> {
  return window.paginated ? pageResult(items, total, window) : items;
}
