// /supabase/functions/_shared/reconciliation/unposted.ts
// What SAP has not been told about yet (docs/DECISIONS.md, decision 3), shared by
// the reconciliation (explaining differences) and by posting-worker (adjusting a
// floor count to "what SAP will have seen" before it is posted).
//
//   getPosCutoff    when SAP last received POS sales at the plant
//   unpostedPosNet  POS sales minus returns SmartStock recorded after the cutoff
//   pendingScraps   scraps recorded but not yet posted to SAP
//
// The caller must already have verified that tenantId and storeId belong to the
// caller; these functions use the service-role client they are given.

import type { IERPAdapter } from "../erp-adapter/types.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

const CHUNK = 200;
const PAGE = 1000;

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** Reads every page of a query; PostgREST caps a single response. */
// deno-lint-ignore no-explicit-any
async function readAll(build: (from: number, to: number) => any, what: string): Promise<any[]> {
  const rows: unknown[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(`${what} read failed: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return rows;
  }
}

// ---------------------------------------------------------------------------
// 1. The cutoff
// ---------------------------------------------------------------------------

export type PosCutoffSource = "SAP" | "CHECKPOINT";

export interface PosCutoff {
  /**
   * SAP's last POS posting at the plant (ISO) when source is SAP. Null when
   * source is CHECKPOINT: the cutoff is then each position's own SAP checkpoint
   * (see checkpointWatermarks).
   */
  cutoff: string | null;
  source: PosCutoffSource;
  /**
   * True when SAP could not be read and the value is the one stored by an
   * earlier read. It is then older than SAP's real last posting, so sales SAP
   * has meanwhile received would still count as unposted.
   */
  stale: boolean;
  /** Plain-language account of where the cutoff came from, for the console and for audit. */
  note: string | null;
}

export interface PosCutoffOptions {
  /** Reuse the stored row when it was read from SAP less than this many ms ago. Default: always read SAP. */
  maxAgeMs?: number;
}

/**
 * The moment up to which SAP has been told about POS sales at this store's plant.
 *
 *  - Reads the latest 251/252 posting from SAP and stores it in
 *    sap_pos_posting_watermarks (source SAP).
 *  - When SAP has none (SAP is not fed by POS), stores source CHECKPOINT and
 *    returns it: the position's SAP checkpoint is the cutoff, and SAP receives
 *    no POS sales.
 *  - When the SAP read fails, uses the stored row when there is one (marked
 *    stale), otherwise the checkpoint, and says so in `note`.
 *
 * Without an adapter (or a plant) SAP is not read: the stored row is used as it
 * stands, marked stale, else the checkpoint. Call it once per reconciliation
 * run; it writes at most one row.
 */
export async function getPosCutoff(
  db: Db,
  adapter: Pick<IERPAdapter, "fetchLatestPosPosting"> | null,
  tenantId: string,
  storeId: string,
  plantCode: string | null,
  opts: PosCutoffOptions = {},
): Promise<PosCutoff> {
  const { data: stored, error: readErr } = await db
    .from("sap_pos_posting_watermarks")
    .select("last_pos_posting_at, source, checked_at")
    .eq("tenant_id", tenantId)
    .eq("store_id", storeId)
    .maybeSingle();
  if (readErr) throw new Error(`sap_pos_posting_watermarks read failed: ${readErr.message}`);

  if (
    opts.maxAgeMs != null && stored?.source === "SAP" && stored.last_pos_posting_at &&
    Date.now() - Date.parse(stored.checked_at) < opts.maxAgeMs
  ) {
    return { cutoff: String(stored.last_pos_posting_at), source: "SAP", stale: false, note: null };
  }

  const save = async (last: string | null, source: PosCutoffSource) => {
    const { error } = await db.from("sap_pos_posting_watermarks").upsert(
      { tenant_id: tenantId, store_id: storeId, last_pos_posting_at: last, source, checked_at: new Date().toISOString() },
      { onConflict: "tenant_id,store_id" },
    );
    if (error) console.error("[reconciliation] sap_pos_posting_watermarks write failed:", error.message);
  };

  if (!adapter || !plantCode) {
    const why = !plantCode ? "the store has no SAP plant" : "SAP was not read in this run";
    if (stored?.source === "SAP" && stored.last_pos_posting_at) {
      return {
        cutoff: String(stored.last_pos_posting_at),
        source: "SAP",
        stale: true,
        note: `${why}; using SAP's last POS posting as read at ${stored.checked_at}.`,
      };
    }
    return { cutoff: null, source: "CHECKPOINT", stale: false, note: `${why}; the SAP checkpoint of each item is the cutoff.` };
  }

  let latest: string | null;
  try {
    latest = await adapter.fetchLatestPosPosting(plantCode);
  } catch (err) {
    const reason = (err as Error).message;
    if (stored?.source === "SAP" && stored.last_pos_posting_at) {
      return {
        cutoff: String(stored.last_pos_posting_at),
        source: "SAP",
        stale: true,
        note: `SAP could not be read (${reason}); using SAP's last POS posting as read at ${stored.checked_at}.`,
      };
    }
    return {
      cutoff: null,
      source: "CHECKPOINT",
      stale: false,
      note: `SAP could not be read (${reason}) and no earlier reading exists; the SAP checkpoint of each item is the cutoff.`,
    };
  }

  if (latest) {
    await save(latest, "SAP");
    return { cutoff: latest, source: "SAP", stale: false, note: null };
  }
  await save(null, "CHECKPOINT");
  return {
    cutoff: null,
    source: "CHECKPOINT",
    stale: false,
    note: "SAP has no POS postings for this plant: SAP receives no POS sales here. The SAP checkpoint of each item is the cutoff.",
  };
}

/** Each position's SAP checkpoint time: the cutoff when SAP has no POS postings. Items without a checkpoint are absent. */
export async function checkpointWatermarks(
  db: Db,
  tenantId: string,
  storeId: string,
  materialIds: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const ids of chunks(materialIds)) {
    const { data, error } = await db
      .from("inventory_position")
      .select("material_id, checkpoint_watermark")
      .eq("tenant_id", tenantId)
      .eq("location_id", storeId)
      .in("material_id", ids);
    if (error) throw new Error(`inventory_position read failed: ${error.message}`);
    for (const p of data ?? []) {
      if (p.checkpoint_watermark) out.set(p.material_id, String(p.checkpoint_watermark));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. POS sales and returns SAP has not been told about
// ---------------------------------------------------------------------------

export interface PosNet {
  /** Units sold in the window. */
  sales: number;
  /** Units returned (customer returns and sale reversals) in the window. */
  returns: number;
  /** sales − returns: positive when SmartStock is lower than SAP because of POS timing. */
  net: number;
}

/**
 * For each material, the POS units SmartStock has applied between the cutoff
 * (exclusive) and `to` (inclusive, optional) that SAP has not been told about.
 *
 * SALE is a sale; RETURN and SALE_REVERSAL are returns (a reversal puts the
 * units back exactly as a return does, and SAP receives it as a 252). Quantities
 * are taken as absolute values: the event type, not the sign of quantity_delta,
 * says which way stock moved. Quarantined events and INVALID or DUPLICATE
 * sequence statuses are skipped.
 *
 * `from` is either one timestamp for every material (SAP's last POS posting) or
 * a per-material map (the SAP checkpoints). A material with no cutoff has
 * nothing to compare with and gets zeros.
 */
export async function unpostedPosNet(
  db: Db,
  tenantId: string,
  storeId: string,
  materialIds: string[],
  from: string | Map<string, string> | null,
  to?: string,
): Promise<Map<string, PosNet>> {
  const result = new Map<string, PosNet>();
  const markOf = (materialId: string): string | undefined =>
    from == null ? undefined : typeof from === "string" ? from : from.get(materialId);

  const covered = materialIds.filter((id) => markOf(id) != null);
  if (covered.length === 0) return result;
  const earliest = covered
    .map((id) => markOf(id)!)
    .reduce((m, w) => (Date.parse(w) < Date.parse(m) ? w : m));
  const until = to != null ? Date.parse(to) : null;

  for (const ids of chunks(covered)) {
    const events = await readAll((lo, hi) => {
      let q = db
        .from("inventory_events")
        .select("id, material_id, event_type, quantity_delta, business_timestamp, sequence_status, quarantined")
        .eq("tenant_id", tenantId)
        .eq("location_id", storeId)
        .in("event_type", ["SALE", "SALE_REVERSAL", "RETURN"])
        .in("material_id", ids)
        .gt("business_timestamp", earliest);
      if (to != null) q = q.lte("business_timestamp", to);
      return q.order("id", { ascending: true }).range(lo, hi);
    }, "inventory_events");

    for (const e of events) {
      if (e.quarantined || e.sequence_status === "INVALID" || e.sequence_status === "DUPLICATE") continue;
      const mark = markOf(e.material_id);
      const at = Date.parse(e.business_timestamp);
      if (!mark || at <= Date.parse(mark)) continue;
      if (until != null && at > until) continue;
      const units = Math.abs(Number(e.quantity_delta ?? 0));
      const acc = result.get(e.material_id) ?? { sales: 0, returns: 0, net: 0 };
      if (e.event_type === "SALE") acc.sales = round4(acc.sales + units);
      else acc.returns = round4(acc.returns + units);
      acc.net = round4(acc.sales - acc.returns);
      result.set(e.material_id, acc);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 3. Scraps waiting to be posted
// ---------------------------------------------------------------------------

/**
 * Scrap units recorded for the plant and still waiting to be posted to SAP
 * (buffered_scraps PENDING or PROCESSING), by SKU. `before` limits this to
 * scraps recorded before that moment (a count's time). buffered_scraps has no
 * tenant column; sap_plant_code is globally unique (stores.sap_plant_code).
 */
export async function pendingScraps(
  db: Db,
  plantCode: string,
  skus?: string[],
  before?: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!plantCode) return out;
  const groups = skus ? chunks(skus) : [undefined];
  for (const group of groups) {
    const rows = await readAll((lo, hi) => {
      let q = db
        .from("buffered_scraps")
        .select("id, sku, quantity")
        .eq("sap_plant_code", plantCode)
        .in("sync_status", ["PENDING", "PROCESSING"]);
      if (group) q = q.in("sku", group);
      if (before != null) q = q.lt("created_at", before);
      return q.order("id", { ascending: true }).range(lo, hi);
    }, "buffered_scraps");
    for (const s of rows) out.set(s.sku, (out.get(s.sku) ?? 0) + Number(s.quantity ?? 0));
  }
  return out;
}
