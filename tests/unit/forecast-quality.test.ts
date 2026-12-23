import { describe, expect, test, vi } from 'vitest';

let hasColumn = true;

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: () => {
      let columns = '';
      const query: any = {
        select: (c: string) => { columns = c; return query; },
        gte: () => query,
        in: () => query,
        range: () => Promise.resolve(!hasColumn && columns.includes('live_status')
          ? { data: null, error: { message: 'column forecast_accuracy.live_status does not exist' } }
          : { data: [{ wape: 0.2, bias: 0.1, [columns.split(', ')[2]]: 'DRIFT' }], error: null }),
      };
      return query;
    },
  },
}));

const { fetchForecastQuality } = await import('../../src/lib/analytics');

describe('forecast quality report', () => {
  test.each([true, false])('works whether or not the database has live_status (%s)', async (present) => {
    hasColumn = present;
    expect(await fetchForecastQuality()).toMatchObject({ measured: 1, drifted: 1 });
  });
});
