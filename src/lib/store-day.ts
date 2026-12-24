// Price reductions for stock that will not sell in time, and what empty shelves
// cost. Both are rules of thumb, shown as suggestions; nothing changes a price.

export interface Reduction { action: 'remove' | 'reduce'; percent: number | null; excess: number }

/** Null when the stock is expected to sell before its date. */
export function suggestReduction(remaining: number, daysLeft: number, perDay: number): Reduction | null {
  if (!(remaining > 0)) return null;
  if (daysLeft < 0) return { action: 'remove', percent: null, excess: remaining };
  // Today counts as a selling day.
  const excess = Math.floor(remaining - Math.max(0, perDay) * (daysLeft + 1));
  if (excess <= 0 || daysLeft > 6) return null;
  const percent = daysLeft === 0 ? 50 : daysLeft === 1 ? 35 : daysLeft <= 3 ? 25 : 15;
  return { action: 'reduce', percent, excess };
}

/** Units probably not sold while a shelf stood empty: the daily rate, for at most two days. */
export function missedUnits(reportedAt: string, filledAt: string | null, perDay: number, now = Date.now()): number {
  const hours = Math.max(0, ((filledAt ? Date.parse(filledAt) : now) - Date.parse(reportedAt)) / 3_600_000);
  return Math.max(0, perDay) * Math.min(hours, 48) / 24;
}
