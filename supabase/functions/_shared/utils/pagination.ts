// /supabase/functions/_shared/utils/pagination.ts
//
// Supabase/PostgREST caps a single response (~1000 rows by default). Any query
// that can exceed that MUST page, otherwise a model silently trains or is
// evaluated on a truncated slice. This helper makes truncation explicit.

export interface PagedResult<T> {
  rows: T[];
  /** True when maxPages was reached while the last page was still full. */
  truncated: boolean;
  pages: number;
}

export async function fetchPagedRows<T = any>(
  queryFactory: (from: number, to: number) => any,
  pageSize = 1000,
  maxPages = 100,
): Promise<PagedResult<T>> {
  if (pageSize <= 0) throw new Error('pageSize must be positive');
  if (maxPages <= 0) throw new Error('maxPages must be positive');

  const rows: T[] = [];
  let pages = 0;

  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const { data, error } = await queryFactory(from, from + pageSize - 1);
    if (error) throw error;

    const batch = (data ?? []) as T[];
    rows.push(...batch);
    pages++;

    if (batch.length < pageSize) {
      return { rows, truncated: false, pages };
    }
  }

  return { rows, truncated: true, pages };
}
