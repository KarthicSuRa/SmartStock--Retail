// Waste and empty shelves for the Insights page.

export interface WasteEvent { id: string; location_id: string; material_id: string; quantity_delta: number | null }

export interface WasteRow { units: number; value: number; unpriced: number }

/** Write-offs and expiries per store, without the ones that were undone. */
export function wasteByStore(events: WasteEvent[], undone: Set<string>, price: Map<string, number>): Map<string, WasteRow> {
  const out = new Map<string, WasteRow>();
  for (const e of events) {
    if (undone.has(e.id)) continue;
    const row = out.get(e.location_id) ?? { units: 0, value: 0, unpriced: 0 };
    const units = Math.abs(Number(e.quantity_delta ?? 0));
    const unit = price.get(e.material_id);
    row.units += units;
    if (unit == null) row.unpriced += units;
    else row.value += units * unit;
    out.set(e.location_id, row);
  }
  return out;
}
