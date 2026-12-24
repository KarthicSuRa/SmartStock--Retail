// When a write-off is unusual enough to ask "are you sure?". The reason never
// states the stock figure: floor counts are blind.

export function writeOffWarning(
  qty: number,
  onHand: number | null,
  unitPrice: number | null,
): string | null {
  if (!(qty > 0)) return null;
  if (onHand != null && qty > onHand) return 'This is more than SmartStock thinks is in the store.';
  if (qty >= 20) return 'This is a large quantity.';
  if (unitPrice != null && qty * unitPrice >= 100) return `This is worth about €${Math.round(qty * unitPrice)}.`;
  if (onHand != null && qty >= 5 && qty > onHand / 2) return 'This is more than half of the stock of this item.';
  return null;
}
