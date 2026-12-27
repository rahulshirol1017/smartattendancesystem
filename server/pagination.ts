/**
 * Server-Side Pagination Helpers
 *
 * Enforces strict maximum page sizes so unlimited database dumps are never permitted.
 */

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

export interface PaginationParams {
  page: number;
  limit: number;
  skip: number;
}

export interface PaginatedResponse<T> {
  items: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
    maxPageSize: number;
  };
}

export function parsePaginationParams(
  query: Record<string, unknown>,
  defaultLimit = DEFAULT_PAGE_SIZE
): PaginationParams {
  const rawPage = Number(query.page);
  const rawLimit = Number(query.limit ?? query.pageSize);

  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const requestedLimit =
    Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : defaultLimit;
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, requestedLimit));
  const skip = (page - 1) * limit;

  return { page, limit, skip };
}

export function paginateArray<T>(
  items: T[],
  params: PaginationParams
): PaginatedResponse<T> {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / params.limit));
  const safePage = Math.min(params.page, totalPages);
  const start = (safePage - 1) * params.limit;
  const sliced = items.slice(start, start + params.limit);

  return {
    items: sliced,
    pagination: {
      page: safePage,
      limit: params.limit,
      total,
      totalPages,
      hasNext: safePage < totalPages,
      hasPrev: safePage > 1,
      maxPageSize: MAX_PAGE_SIZE,
    },
  };
}
