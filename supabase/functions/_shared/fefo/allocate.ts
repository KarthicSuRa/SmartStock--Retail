// /supabase/functions/_shared/fefo/allocate.ts
// Turns fefo_transfer_recommendations rows (one per batch × target store) into
// one recommendation per batch. The view's suggested quantity is per target and
// ignores the other targets, so here the batch's excess is split greedily
// across targets by capacity and never exceeds the excess. value_at_risk is a
// per-batch figure and is counted once.

export interface FefoRow {
  batch_id: string;
  sku: string;
  description: string | null;
  batch_number: string;
  expiry_date: string;
  remaining_qty: number | string;
  days_until_expiry: number;
  excess_at_risk: number | string;
  target_store_id: string;
  target_store_name: string | null;
  target_absorption_capacity: number | string;
  priority: string;
  value_at_risk: number | string | null;
}

export interface FefoTarget {
  store_id: string;
  store_name: string | null;
  transfer_qty: number;
  absorption: number;
}

export interface FefoBatch {
  batch_id: string;
  sku: string;
  description: string | null;
  batch_number: string;
  expiry_date: string;
  remaining_qty: number;
  days_until_expiry: number;
  excess_at_risk: number;
  /** Units the targets can take; the rest needs markdown or donation. */
  transferable_qty: number;
  unplaced_qty: number;
  value_at_risk: number | null;
  priority: string;
  targets: FefoTarget[];
}

export function allocateFefo(rows: FefoRow[]): FefoBatch[] {
  const byBatch = new Map<string, FefoRow[]>();
  for (const r of rows) {
    if (!byBatch.has(r.batch_id)) byBatch.set(r.batch_id, []);
    byBatch.get(r.batch_id)!.push(r);
  }

  const out: FefoBatch[] = [];
  for (const [batchId, list] of byBatch) {
    const first = list[0];
    // Whole units only: a transfer of 2.7 units is not a pickable quantity.
    const excess = Math.floor(Number(first.excess_at_risk));
    let left = excess;
    const targets: FefoTarget[] = [];
    const ranked = [...list].sort((a, b) => Number(b.target_absorption_capacity) - Number(a.target_absorption_capacity));
    for (const t of ranked) {
      if (left <= 0) break;
      const capacity = Math.floor(Number(t.target_absorption_capacity));
      const qty = Math.min(left, capacity);
      if (qty <= 0) continue;
      targets.push({ store_id: t.target_store_id, store_name: t.target_store_name, transfer_qty: qty, absorption: capacity });
      left -= qty;
    }
    out.push({
      batch_id: batchId,
      sku: first.sku,
      description: first.description,
      batch_number: first.batch_number,
      expiry_date: first.expiry_date,
      remaining_qty: Number(first.remaining_qty),
      days_until_expiry: Number(first.days_until_expiry),
      excess_at_risk: Number(first.excess_at_risk),
      transferable_qty: excess - left,
      unplaced_qty: Number(first.excess_at_risk) - (excess - left),
      value_at_risk: first.value_at_risk != null ? Number(first.value_at_risk) : null,
      priority: first.priority,
      targets,
    });
  }

  return out.sort((a, b) =>
    a.days_until_expiry - b.days_until_expiry || (b.value_at_risk ?? 0) - (a.value_at_risk ?? 0)
  );
}
