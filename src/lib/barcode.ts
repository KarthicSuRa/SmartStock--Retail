// /src/lib/barcode.ts
// Barcode parsing and lookup for the floor scanner.
//   * GS1-128 / GS1 DataMatrix: GTIN (01), batch (10), expiry (17), net weight
//     in kg (3100-3105), count (30/37). Accepts "(01)…(10)…" and the raw form
//     with FNC1 / group separators.
//   * Variable-measure EAN-13 (prefix 2): the item code and the embedded
//     weight are read with the alias's own positions (barcode_aliases).
//   * Otherwise the code is looked up as an alias, an EAN/GTIN, then a SKU.
// Unknown codes are recorded in unknown_barcodes for the back office.

import { supabase } from '@/lib/supabase';

export interface Gs1 { gtin?: string; lot?: string; expiry?: string; weightKg?: number; count?: number }

const GS = '\u001d';
// Fixed-length application identifiers (data length after the AI).
const FIXED: Record<string, number> = { '00': 18, '01': 14, '02': 14, '11': 6, '13': 6, '15': 6, '17': 6 };

function yymmdd(v: string): string | undefined {
  if (!/^\d{6}$/.test(v)) return undefined;
  const yy = Number(v.slice(0, 2));
  const year = yy >= 51 ? 1900 + yy : 2000 + yy;
  let day = v.slice(4, 6);
  const month = v.slice(2, 4);
  if (day === '00') day = String(new Date(Date.UTC(year, Number(month), 0)).getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Parses a GS1 element string; null when it is not one. */
export function parseGs1(raw: string): Gs1 | null {
  let s = raw.trim().replace(/^\]C1|^\]d2|^\]Q3/, '');
  const fields: [string, string][] = [];
  if (s.startsWith('(')) {
    const re = /\((\d{2,4})\)([^(]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) fields.push([m[1], m[2]]);
  } else if (s.includes(GS) || /^(01|02)\d{14}/.test(s)) {
    while (s.length) {
      const ai2 = s.slice(0, 2);
      let ai = ai2;
      if (/^31\d|^32\d|^33\d|^34\d|^35\d|^36\d/.test(s.slice(0, 3))) ai = s.slice(0, 4);
      else if (['10', '21', '30', '37'].includes(ai2)) ai = ai2;
      else if (!(ai2 in FIXED)) break;
      const fixed = ai.length === 4 ? 6 : FIXED[ai];
      s = s.slice(ai.length);
      let value: string;
      if (fixed) { value = s.slice(0, fixed); s = s.slice(fixed); }
      else { const end = s.indexOf(GS); value = end < 0 ? s : s.slice(0, end); s = end < 0 ? '' : s.slice(end); }
      fields.push([ai, value]);
      if (s.startsWith(GS)) s = s.slice(1);
    }
  } else {
    return null;
  }
  if (fields.length === 0) return null;
  const out: Gs1 = {};
  for (const [ai, v] of fields) {
    if (ai === '01' || ai === '02') out.gtin = v;
    else if (ai === '10') out.lot = v;
    else if (ai === '17' || ai === '15') out.expiry = out.expiry ?? yymmdd(v);
    else if (/^310\d$/.test(ai)) out.weightKg = Number(v) / 10 ** Number(ai[3]);
    else if (ai === '30' || ai === '37') out.count = Number(v);
  }
  return out.gtin || out.lot || out.expiry ? out : null;
}

/** EAN-13 / GTIN check digit (mod 10). */
export function validGtin(code: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const digits = code.split('').map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** The forms a GTIN may be stored in (GTIN-14 with a leading 0 ⇔ EAN-13, etc.). */
export function gtinVariants(code: string): string[] {
  const c = code.replace(/^0+/, '');
  return Array.from(new Set([code, c, c.padStart(13, '0'), c.padStart(14, '0')])).filter(Boolean);
}

export interface VariableAlias { barcode: string; weight_embedded_start: number | null; weight_embedded_length: number | null; weight_embedded_divisor: number | null }

/** Weight in an in-store EAN-13 using the alias's positions (start is 0-based). */
export function embeddedWeight(code: string, alias: VariableAlias): number | null {
  const start = alias.weight_embedded_start ?? 7;
  const len = alias.weight_embedded_length ?? 5;
  const div = Number(alias.weight_embedded_divisor ?? 1000);
  const part = code.slice(start, start + len);
  if (!/^\d+$/.test(part) || !div) return null;
  return Number(part) / div;
}

export interface Resolved {
  rawBarcode: string;
  format: string;
  materialId?: string;
  sku?: string;
  description?: string;
  uom?: string;
  aliasType?: string;
  quantityMultiplier: number;
  isVariableWeight: boolean;
  extractedWeight?: number;
  isUnknown: boolean;
  systemStock?: number | null;
  lot?: string;
  expiry?: string;
}

interface Material { id: string; sku: string; description: string | null; base_uom: string | null }

async function stockAt(storeId: string | null, materialId: string): Promise<number | null> {
  if (!storeId) return null;
  const { data } = await supabase.from('v_inventory_planning').select('available_qty').eq('store_id', storeId).eq('material_id', materialId).maybeSingle();
  return data?.available_qty != null ? Number(data.available_qty) : null;
}

/** Resolves a scanned code against the tenant's catalogue (RLS-scoped). */
export async function resolveBarcode(raw: string, format: string | undefined, storeId: string | null): Promise<Resolved> {
  const code = raw.trim();
  const gs1 = parseGs1(code);
  const base: Resolved = { rawBarcode: code, format: format ?? (gs1 ? 'GS1' : 'UNKNOWN'), quantityMultiplier: gs1?.count ?? 1, isVariableWeight: false, isUnknown: false, lot: gs1?.lot, expiry: gs1?.expiry };
  const lookup = gs1?.gtin ?? code;
  const found = (m: Material, extra: Partial<Resolved>): Promise<Resolved> =>
    stockAt(storeId, m.id).then((systemStock) => ({ ...base, materialId: m.id, sku: m.sku, description: m.description ?? m.sku, uom: m.base_uom ?? undefined, systemStock, ...extra }));

  // 1. Exact alias (case packs, secondary EANs, PLUs).
  const { data: alias, error: aliasErr } = await supabase.from('barcode_aliases')
    .select('alias_type, quantity_multiplier, is_variable_weight, material_master:material_id (id, sku, description, base_uom)')
    .in('barcode', gtinVariants(lookup)).eq('is_active', true).limit(1).maybeSingle();
  if (aliasErr) throw new Error(aliasErr.message);
  const am = (alias as any)?.material_master as Material | undefined;
  if (alias && am) {
    return found(am, { aliasType: (alias as any).alias_type, quantityMultiplier: ((alias as any).quantity_multiplier || 1) * (gs1?.count ?? 1), isVariableWeight: Boolean((alias as any).is_variable_weight), extractedWeight: gs1?.weightKg });
  }

  // 2. In-store variable-measure EAN-13 (prefix 2): match on the item part.
  if (/^2\d{12}$/.test(code)) {
    const { data: vw, error: vwErr } = await supabase.from('barcode_aliases')
      .select('barcode, weight_embedded_start, weight_embedded_length, weight_embedded_divisor, alias_type, material_master:material_id (id, sku, description, base_uom)')
      .eq('is_variable_weight', true).eq('is_active', true).like('barcode', `${code.slice(0, 2)}%`).limit(200);
    if (vwErr) throw new Error(vwErr.message);
    const hit = (vw ?? []).find((a: any) => {
      const start = a.weight_embedded_start ?? 7;
      return a.barcode.slice(0, start) === code.slice(0, start);
    }) as any;
    if (hit?.material_master) {
      return found(hit.material_master, { aliasType: hit.alias_type ?? 'VARIABLE_WEIGHT', isVariableWeight: true, extractedWeight: embeddedWeight(code, hit) ?? undefined, format: 'EAN13_VARIABLE' });
    }
  }

  // 3. Primary EAN/GTIN on the material, then the SKU itself.
  const { data: byEan, error: eanErr } = await supabase.from('material_master').select('id, sku, description, base_uom').in('ean_gtin', gtinVariants(lookup)).limit(1).maybeSingle();
  if (eanErr) throw new Error(eanErr.message);
  if (byEan) return found(byEan as Material, { aliasType: 'PRIMARY_EAN', extractedWeight: gs1?.weightKg });
  const { data: bySku, error: skuErr } = await supabase.from('material_master').select('id, sku, description, base_uom').eq('sku', code).limit(1).maybeSingle();
  if (skuErr) throw new Error(skuErr.message);
  if (bySku) return found(bySku as Material, { aliasType: 'SKU' });

  return { ...base, isUnknown: true, description: 'Not in the product catalogue' };
}

/** Records an unknown code for the back office to identify. */
export async function reportUnknownBarcode(tenantId: string, storeId: string | null, userId: string | null, r: Resolved, context: string): Promise<string | null> {
  const { error } = await supabase.from('unknown_barcodes').insert({
    tenant_id: tenantId, store_id: storeId, scanned_barcode: r.rawBarcode.slice(0, 50), scanned_barcode_type: r.format.slice(0, 20),
    scanned_by: userId, context: context.slice(0, 30), status: 'open',
  });
  return error ? error.message : null;
}
