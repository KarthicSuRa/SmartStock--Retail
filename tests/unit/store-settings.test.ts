import { describe, expect, it } from 'vitest';
import { toOpeningHours, toRecipients } from '../../src/lib/store-settings';
import { wasteByStore } from '../../src/lib/waste';

const week = (day: { open: string; close: string }) => Array.from({ length: 7 }, () => ({ ...day }));

describe('store settings', () => {
  it('reads opening hours, with empty days as closed', () => {
    expect(toOpeningHours(week({ open: '', close: '' }))).toEqual({ hours: null });
    const rows = week({ open: '08:00', close: '22:00' });
    rows[6] = { open: '', close: '' };
    const got = toOpeningHours(rows);
    expect('hours' in got && got.hours?.['1']).toEqual(['08:00', '22:00']);
    expect('hours' in got && got.hours?.['7']).toBeNull();
  });
  it('refuses half-filled or reversed days', () => {
    expect(toOpeningHours(week({ open: '08:00', close: '' }))).toHaveProperty('error');
    expect(toOpeningHours(week({ open: '22:00', close: '08:00' }))).toHaveProperty('error');
  });
  it('splits and checks recipients', () => {
    expect(toRecipients('A@x.nl, b@x.nl\na@x.nl')).toEqual({ recipients: ['a@x.nl', 'b@x.nl'] });
    expect(toRecipients('nobody')).toHaveProperty('error');
  });
});

describe('wasteByStore', () => {
  it('leaves out undone write-offs and counts unpriced units', () => {
    const got = wasteByStore(
      [
        { id: '1', location_id: 's', material_id: 'a', quantity_delta: -3 },
        { id: '2', location_id: 's', material_id: 'a', quantity_delta: -50 },
        { id: '3', location_id: 's', material_id: 'b', quantity_delta: -2 },
      ],
      new Set(['2']),
      new Map([['a', 1.5]]),
    );
    expect(got.get('s')).toEqual({ units: 5, value: 4.5, unpriced: 2 });
  });
});
