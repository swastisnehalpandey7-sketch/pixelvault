/**
 * Shared pagination helpers.
 *
 * Every list endpoint grows unbounded otherwise: the admin orders view once
 * loaded every order in the store into the browser, and the catalogue read the
 * whole games table on each request. These keep one consistent envelope so the
 * client can render "load more" without special-casing each route.
 */

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export interface PageRequest {
  /** 1-based. */
  page: number;
  limit: number;
  offset: number;
}

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

/** Clamps hostile or malformed query values into a safe range. */
export const parsePage = (
  query: Record<string, unknown>,
  opts: { defaultLimit?: number; maxLimit?: number } = {}
): PageRequest => {
  const defaultLimit = opts.defaultLimit ?? DEFAULT_PAGE_SIZE;
  const maxLimit = opts.maxLimit ?? MAX_PAGE_SIZE;

  const rawPage = Number(query.page);
  const rawLimit = Number(query.limit);

  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), maxLimit)
      : defaultLimit;

  return { page, limit, offset: (page - 1) * limit };
};

export const pageMeta = (req: PageRequest, total: number): PageMeta => ({
  page: req.page,
  limit: req.limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / req.limit)),
  hasMore: req.offset + req.limit < total
});
