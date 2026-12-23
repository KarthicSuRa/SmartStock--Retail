// The gateway stores a badly timestamped event but keeps it away from stock.
// The till pipeline must then not record that effect as applied, or a later
// refund or void would "return" stock that was never removed.

/** True when the gateway held back any event of a POS batch. */
export function hasHeldEvents(gatewayBody: unknown): boolean {
  const body = gatewayBody as { results?: unknown[]; quarantined?: unknown } | null;
  if (!body) return false;
  const results = Array.isArray(body.results) ? body.results : [body];
  return results.some((r) => (r as { quarantined?: unknown } | null)?.quarantined === true);
}
