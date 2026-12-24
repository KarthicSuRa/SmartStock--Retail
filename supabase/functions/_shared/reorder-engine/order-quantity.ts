// What can actually be ordered. A forecast gives numbers like 3.26 cartons;
// a suggestion shown to a person has to be one they can order.

/** Units sold by measure; everything else is counted in whole pieces. */
const MEASURED_UNITS = new Set(['KG', 'G', 'L', 'LTR', 'ML', 'M', 'LB']);

export function isCountedUnit(uom: string | null | undefined): boolean {
  return !MEASURED_UNITS.has(String(uom ?? 'EA').trim().toUpperCase());
}

const up = (qty: number, step: number) => Math.round(Math.ceil(qty / step - 1e-9) * step * 1000) / 1000;

/** Rounded up to whole pieces, or to 3 decimals for measured units. */
export function wholeUnits(qty: number, uom: string | null | undefined): number {
  return qty > 0 ? up(qty, isCountedUnit(uom) ? 1 : 0.001) : 0;
}

/** Rounded up to the supplier's pack and minimum order. Nothing needed stays 0. */
export function packQuantity(qty: number, roundingValue: number, minOrderQty: number): number {
  if (!(qty > 0)) return 0;
  // Rounding values below 1 are valid for weight/volume units (e.g. 0.5 KG);
  // only a missing or non-positive value falls back to whole units.
  const step = Number.isFinite(roundingValue) && roundingValue > 0 ? roundingValue : 1;
  // A minimum that is not a multiple of the pack is rounded up to one.
  const minimum = Number.isFinite(minOrderQty) && minOrderQty > 0 ? up(minOrderQty, step) : 0;
  return Math.max(up(qty, step), minimum);
}

/** Why a quantity typed by a person cannot be ordered, or null. */
export function quantityProblem(qty: number, uom: string | null | undefined, roundingValue: number, minOrderQty: number): string | null {
  if (!Number.isFinite(qty) || qty <= 0) return 'the quantity must be greater than zero';
  if (wholeUnits(qty, uom) !== qty) return 'enter a whole number of pieces';
  const allowed = roundingValue > 0 || minOrderQty > 0 ? packQuantity(qty, roundingValue, minOrderQty) : qty;
  if (allowed === qty) return null;
  return `order in packs of ${roundingValue > 0 ? roundingValue : 1}${minOrderQty > 0 ? `, at least ${minOrderQty}` : ''} (next possible: ${allowed})`;
}
