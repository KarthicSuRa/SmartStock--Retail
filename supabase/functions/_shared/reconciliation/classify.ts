// /supabase/functions/_shared/reconciliation/classify.ts
// Pure variance classification shared by reconciliation-engine and
// erp-reconciliation. No I/O, so it is unit-tested directly.
//
// Sign convention: variance = SAP − SmartStock.
//
// A scrap or damage recorded in SmartStock lowers SmartStock's estimate
// at once, but SAP still holds the units until the scrap document is posted
// (buffered_scraps PENDING/PROCESSING). So a POSITIVE variance up to the
// pending scrap quantity is explained. Anything beyond that, and any negative
// variance, is unexplained.

export type ReconciliationStatus = "MATCHED" | "EXPLAINED_VARIANCE" | "UNEXPLAINED_VARIANCE";
export type VarianceSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export interface ReconciliationInput {
  /** SmartStock estimated on-hand. */
  expectedQty: number;
  /** SAP unrestricted-use stock. */
  sapQty: number;
  /** Units recorded as scrapped/damaged in SmartStock but not yet posted to SAP. */
  pendingUnpostedDecrease?: number;
  /** Unit value from material master; null when SAP supplied none. */
  unitPrice?: number | null;
}

export interface ReconciliationOutcome {
  totalVariance: number;
  explainedVariance: number;
  unexplainedVariance: number;
  status: ReconciliationStatus;
  /** |unexplained| × unit price, or null when no price is known (never invented). */
  financialExposure: number | null;
  severity: VarianceSeverity | null;
}

/** Quantities are NUMERIC(15,4); anything below this is rounding noise. */
export const QTY_TOLERANCE = 0.0005;

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export function severityFor(unexplainedUnits: number, exposure: number | null): VarianceSeverity {
  const units = Math.abs(unexplainedUnits);
  if (exposure != null && exposure >= 1000) return "CRITICAL";
  if (units > 5 || (exposure != null && exposure >= 250)) return "HIGH";
  if (units > 1 || (exposure != null && exposure >= 50)) return "MEDIUM";
  return "LOW";
}

export function classifyVariance(input: ReconciliationInput): ReconciliationOutcome {
  const expected = Number(input.expectedQty) || 0;
  const sap = Number(input.sapQty) || 0;
  const pending = Math.max(0, Number(input.pendingUnpostedDecrease) || 0);

  const total = round4(sap - expected);
  const explained = total > QTY_TOLERANCE ? round4(Math.min(total, pending)) : 0;
  const unexplained = round4(total - explained);

  let status: ReconciliationStatus;
  if (Math.abs(total) <= QTY_TOLERANCE) status = "MATCHED";
  else if (Math.abs(unexplained) <= QTY_TOLERANCE) status = "EXPLAINED_VARIANCE";
  else status = "UNEXPLAINED_VARIANCE";

  const price = input.unitPrice == null ? null : Number(input.unitPrice);
  const exposure =
    status === "UNEXPLAINED_VARIANCE" && price != null && Number.isFinite(price) && price > 0
      ? Math.round(Math.abs(unexplained) * price * 100) / 100
      : status === "UNEXPLAINED_VARIANCE" ? null : 0;

  return {
    totalVariance: total,
    explainedVariance: explained,
    unexplainedVariance: status === "MATCHED" ? 0 : unexplained,
    status,
    financialExposure: exposure,
    severity: status === "UNEXPLAINED_VARIANCE" ? severityFor(unexplained, exposure) : null,
  };
}

/** SAP MATNR is zero-padded to 18 (or 40) characters for numeric materials. */
export function normalizeMaterialNumber(matnr: string): string {
  const s = String(matnr ?? "").trim();
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, "") : s;
}
