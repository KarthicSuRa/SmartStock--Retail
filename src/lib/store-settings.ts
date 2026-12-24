// Opening hours and warning-email recipients, as typed on the stores screen.

export type OpeningHours = Record<string, [string, string] | null>;

export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Null when nothing is filled in; a message when a day is half filled or ends before it starts. */
export function toOpeningHours(rows: { open: string; close: string }[]): { hours: OpeningHours | null } | { error: string } {
  if (rows.every((r) => !r.open && !r.close)) return { hours: null };
  const hours: OpeningHours = {};
  for (const [i, r] of rows.entries()) {
    if (!r.open && !r.close) { hours[String(i + 1)] = null; continue; }
    if (!r.open || !r.close) return { error: `${DAYS[i]}: fill in both times, or neither if closed.` };
    if (r.close <= r.open) return { error: `${DAYS[i]}: closing time must be after opening time.` };
    hours[String(i + 1)] = [r.open, r.close];
  }
  return { hours };
}

export function toRecipients(text: string): { recipients: string[] } | { error: string } {
  const recipients = [...new Set(text.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
  const bad = recipients.find((r) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r));
  return bad ? { error: `Not an email address: ${bad}` } : { recipients };
}
