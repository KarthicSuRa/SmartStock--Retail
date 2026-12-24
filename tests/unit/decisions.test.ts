import { describe, expect, it } from 'vitest';
import { countWarning, orderLine } from '../../src/lib/decisions';

describe('countWarning', () => {
  it('stays quiet for small differences', () => {
    expect(countWarning(0, 20, 2)).toBeNull();
    expect(countWarning(-3, 48, 6.49)).toBeNull();
    expect(countWarning(null, 10, 1)).toBeNull();
  });
  it('flags many units, high value, or a large share', () => {
    expect(countWarning(-21, 24, 3.49)).toContain('21 units (about €73)');
    expect(countWarning(8, 100, 12)).toContain('€96');
    expect(countWarning(-5, 8, null)).toContain('5 units');
  });
});

describe('orderLine', () => {
  it('says how much and how far along', () => {
    expect(orderLine({ qty_rounded: 72, qty_requested: 70, uom: 'EA', status: 'manager_review' })).toBe('72 EA waiting for approval');
  });
});
