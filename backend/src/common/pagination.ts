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
