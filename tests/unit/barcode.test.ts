import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ supabase: {} }));
import { embeddedWeight, gtinVariants, parseGs1, validGtin } from '../../src/lib/barcode';

describe('parseGs1', () => {
  it('reads the bracketed form', () => {
    expect(parseGs1('(01)08710400000129(10)LOT-9921(17)261231')).toEqual({ gtin: '08710400000129', lot: 'LOT-9921', expiry: '2026-12-31' });
  });
  it('reads the raw form with a group separator and a weight', () => {
    expect(parseGs1('0108710400000129' + '3103001420' + '10AB12\u001d17270115')).toEqual({ gtin: '08710400000129', weightKg: 1.42, lot: 'AB12', expiry: '2027-01-15' });
  });
  it('turns day 00 into the last day of the month', () => {
    expect(parseGs1('(01)08710400000129(17)260200')?.expiry).toBe('2026-02-28');
  });
  it('ignores plain EANs', () => {
    expect(parseGs1('8710400000012')).toBeNull();
  });
});

describe('GTIN helpers', () => {
  it('validates check digits', () => {
    expect(validGtin('4006381333931')).toBe(true);
    expect(validGtin('4006381333932')).toBe(false);
  });
  it('matches GTIN-14 to EAN-13', () => {
    expect(gtinVariants('08710400000129')).toContain('8710400000129');
    expect(gtinVariants('8710400000129')).toContain('08710400000129');
  });
});

describe('embeddedWeight', () => {
  it('reads the weight with the alias positions', () => {
    expect(embeddedWeight('2801450014201', { barcode: '2801450000000', weight_embedded_start: 7, weight_embedded_length: 5, weight_embedded_divisor: 1000 })).toBe(1.42);
  });
});
