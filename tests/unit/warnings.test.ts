import { describe, expect, it } from 'vitest';
import { warningLines } from '../../src/lib/warnings';

const now = Date.parse('2026-12-24T12:00:00Z');
const old = '2026-12-24T11:00:00Z';

describe('warningLines', () => {
  it('lists the open warnings', () => {
    expect(warningLines([{ message: 'a' }], '2026-12-24T11:58:00Z', 'system_admin', now)).toEqual(['a']);
  });
  it('tells administrators when the checks have stopped', () => {
    expect(warningLines([], old, 'system_admin', now)[0]).toContain('have not run since');
  });
  it('does not show that to store staff, or before the first check', () => {
    expect(warningLines([], old, 'store_manager', now)).toEqual([]);
    expect(warningLines([], null, 'system_admin', now)).toEqual([]);
  });
});
