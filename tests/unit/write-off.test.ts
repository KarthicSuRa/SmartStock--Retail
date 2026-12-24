import { describe, expect, it } from 'vitest';
import { writeOffWarning } from '../../src/lib/write-off';

describe('writeOffWarning', () => {
  it('lets an everyday write-off through', () => {
    expect(writeOffWarning(1, 40, 2)).toBeNull();
    expect(writeOffWarning(4, 6, 2)).toBeNull();
    expect(writeOffWarning(3, null, null)).toBeNull();
  });
  it('asks about more than the stock, without naming the figure', () => {
    const text = writeOffWarning(500, 5, 2);
    expect(text).toContain('more than SmartStock thinks');
    expect(text).not.toContain('5');
  });
  it('asks about large, costly or most-of-the-stock quantities', () => {
    expect(writeOffWarning(20, 200, 1)).toContain('large');
    expect(writeOffWarning(10, 200, 12)).toContain('€120');
    expect(writeOffWarning(6, 10, 1)).toContain('half');
    expect(writeOffWarning(25, null, null)).toContain('large');
  });
});
