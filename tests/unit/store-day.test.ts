import { describe, expect, it } from 'vitest';
import { missedUnits, suggestReduction } from '../../src/lib/store-day';

describe('suggestReduction', () => {
  it('leaves stock that will sell alone', () => {
    expect(suggestReduction(10, 1, 6)).toBeNull();
    expect(suggestReduction(0, 0, 1)).toBeNull();
    expect(suggestReduction(100, 10, 1)).toBeNull();
  });
  it('reduces more the closer the date', () => {
    expect(suggestReduction(40, 0, 6)).toEqual({ action: 'reduce', percent: 50, excess: 34 });
    expect(suggestReduction(40, 1, 6)?.percent).toBe(35);
    expect(suggestReduction(40, 3, 6)?.percent).toBe(25);
    expect(suggestReduction(40, 5, 3)?.percent).toBe(15);
  });
  it('says to remove what has expired', () => {
    expect(suggestReduction(5, -1, 100)).toEqual({ action: 'remove', percent: null, excess: 5 });
  });
});

describe('missedUnits', () => {
  it('follows how long the shelf was empty, up to two days', () => {
    expect(missedUnits('2026-01-01T08:00:00Z', '2026-01-01T14:00:00Z', 24)).toBe(6);
    expect(missedUnits('2026-01-01T08:00:00Z', '2026-01-09T08:00:00Z', 10)).toBe(20);
  });
});
