// /supabase/functions/_shared/batches/sap-date.ts
// Date parsing for SAP goods-receipt batch fields.

/**
 * SAP date -> 'YYYY-MM-DD'. OData v2 sends `/Date(ms)/` (UTC midnight for date
 * fields, optionally with an offset suffix); OData v4 and the mock send ISO.
 * SAP uses 0000-00-00 / 9999-12-31 style values for "no date".
 */
export function parseSapDate(value: unknown): string | null {
  if (value == null || value === '') return null
  const text = String(value).trim()
  const m = /^\/Date\((-?\d+)(?:[+-]\d+)?\)\/$/.exec(text)
  const d = m ? new Date(Number(m[1])) : /^\d{4}-\d{2}-\d{2}/.test(text) ? new Date(text.slice(0, 10) + 'T00:00:00Z') : /^\d{8}$/.test(text) ? new Date(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T00:00:00Z`) : null
  if (!d || Number.isNaN(d.getTime())) return null
  const year = d.getUTCFullYear()
  if (year < 1990 || year >= 9999) return null
  return d.toISOString().slice(0, 10)
}
