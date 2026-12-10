// /supabase/functions/_shared/reorder-engine/sto-optimizer.ts

export interface STOCheckInput {
  tenantId: string;
  requestingStoreId: string;
  materialId: string;
  neededQty: number;
  uom: string;
}

export interface STOCheckResult {
  canFulfillViaSTO: boolean;
  sourceStoreId?: string;
  sourceStoreName?: string;
  availableQty?: number;
  transferCost?: number;
  externalPRNeeded: boolean;
  externalPRQty?: number;
  reasoning: string;
}

export interface STOCandidate {
  store_id: string;
  store_name: string | null;
  available_qty: number | string | null;
  reorder_point: number | string | null;
  safety_stock: number | string | null;
  forecast_velocity_daily: number | string | null;
  lead_time_days: number | string | null;
  confidence_score: number | string | null;
  stock_status: string | null;
}

/** Below this confidence a store's figure is not trusted enough to ship from. */
export const MIN_SOURCE_CONFIDENCE = 70;

/**
 * Stock a sister store can give away without creating its own replenishment
 * need: available minus the level that would trigger its reorder. That level is
 * the larger of its reorder point and safety stock (the reorder point already
 * contains safety stock, so they are not added). With neither configured, its
 * own lead-time demand is kept. With no thresholds and no velocity the excess
 * is unknown and the store is not used.
 */
export function transferableExcess(c: STOCandidate): number | null {
  const available = Number(c.available_qty ?? 0);
  const rop = c.reorder_point != null ? Number(c.reorder_point) : null;
  const ss = c.safety_stock != null ? Number(c.safety_stock) : null;
  const velocity = c.forecast_velocity_daily != null ? Number(c.forecast_velocity_daily) : null;
  let keep: number | null = null;
  if (rop != null || ss != null) keep = Math.max(rop ?? 0, ss ?? 0);
  else if (velocity != null && velocity > 0) keep = velocity * Number(c.lead_time_days ?? 7);
  if (keep == null) return null;
  return Math.max(0, Math.floor(available - keep));
}

export class STOOptimizer {
  constructor(private supabase: any) {}

  async check(input: STOCheckInput): Promise<STOCheckResult> {
    const { tenantId, requestingStoreId, materialId, neededQty } = input;
    if (!(neededQty > 0)) {
      return { canFulfillViaSTO: false, externalPRNeeded: false, externalPRQty: 0, reasoning: 'No quantity needed' };
    }

    const { data: candidates, error } = await this.supabase
      .from('v_inventory_planning')
      .select('store_id, store_name, available_qty, reorder_point, safety_stock, forecast_velocity_daily, lead_time_days, confidence_score, stock_status')
      .eq('tenant_id', tenantId)
      .eq('material_id', materialId)
      .neq('store_id', requestingStoreId)
      .gt('available_qty', 0);
    if (error) throw error;

    if (!candidates || candidates.length === 0) {
      return {
        canFulfillViaSTO: false,
        externalPRNeeded: true,
        externalPRQty: neededQty,
        reasoning: 'No sister store has this SKU in stock'
      };
    }

    let bestSource: (STOCandidate & { excess: number }) | null = null;
    for (const store of candidates as STOCandidate[]) {
      if (store.stock_status && store.stock_status !== 'HEALTHY') continue;
      if (store.confidence_score == null || Number(store.confidence_score) < MIN_SOURCE_CONFIDENCE) continue;
      const excess = transferableExcess(store);
      if (excess == null || excess <= 0) continue;
      if (!bestSource || excess > bestSource.excess) bestSource = { ...store, excess };
    }

    if (!bestSource) {
      return {
        canFulfillViaSTO: false,
        externalPRNeeded: true,
        externalPRQty: neededQty,
        reasoning: 'No sister store has trusted stock above its own reorder level'
      };
    }

    const fulfillQty = Math.min(neededQty, bestSource.excess);
    const name = bestSource.store_name ?? bestSource.store_id;
    if (fulfillQty >= neededQty) {
      return {
        canFulfillViaSTO: true,
        sourceStoreId: bestSource.store_id,
        sourceStoreName: name,
        availableQty: fulfillQty,
        // Transfer cost is not modelled; left undefined rather than shown as free.
        externalPRNeeded: false,
        reasoning: `${name} can spare ${bestSource.excess} above its reorder level; transfer ${neededQty}`
      };
    }
    return {
      canFulfillViaSTO: true,
      sourceStoreId: bestSource.store_id,
      sourceStoreName: name,
      availableQty: fulfillQty,
      externalPRNeeded: true,
      externalPRQty: neededQty - fulfillQty,
      reasoning: `Partial STO: ${fulfillQty} from ${name}, remaining ${neededQty - fulfillQty} via external PR`
    };
  }
}
