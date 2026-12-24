// /supabase/functions/_shared/reorder-engine/procurement-generator.ts

import { PurchaseRequisition } from '../erp-adapter/types.ts';
import { packQuantity, wholeUnits } from './order-quantity.ts';

export interface ProcurementInput {
  tenantId: string;
  storeId: string;
  materialId: string;
  sku: string;
  currentStock: number;
  recommendedQty: number;
  uom: string;
  fulfillmentMethod: 'STO' | 'EXTERNAL_PR' | 'EMERGENCY_PO';
  sourceStoreId?: string;
  vendorId?: string;
  alertId?: string;
  executionMode: 'BATCH' | 'IMMEDIATE';
  urgencyReason: string;
}

export class ProcurementGenerator {
  constructor(private supabase: any) {}

  /**
   * The quantity to suggest for a need: the supplier's pack and minimum where
   * the purchasing record is known, otherwise whole units.
   */
  async orderableQty(tenantId: string, materialId: string, qty: number, uom: string, vendorId?: string): Promise<number> {
    if (!(qty > 0)) return 0;
    let query = this.supabase
      .from('material_vendor_link')
      .select('min_order_qty, rounding_value')
      .eq('tenant_id', tenantId)
      .eq('material_id', materialId)
      .eq('is_active', true);
    query = vendorId ? query.eq('vendor_id', vendorId) : query.eq('is_primary_vendor', true);
    const { data, error } = await query.maybeSingle();
    if (error || !data) return wholeUnits(qty, uom);
    const packed = packQuantity(qty, Number(data.rounding_value), Number(data.min_order_qty));
    return wholeUnits(packed, uom);
  }

  async generate(input: ProcurementInput): Promise<{ stagedPrId: string; pr: Partial<PurchaseRequisition> }> {
    const {
      tenantId, storeId, materialId, sku, recommendedQty, uom,
      fulfillmentMethod, sourceStoreId, vendorId, alertId, executionMode, urgencyReason
    } = input;

    const vendorInfo = await this.resolveVendor(tenantId, materialId, vendorId);
    const roundedQty = packQuantity(recommendedQty, vendorInfo.roundingValue, vendorInfo.minOrderQty);
    const unitPrice = vendorInfo.contractNetPrice;
    const totalPrice = roundedQty * unitPrice;

    const { data: stagedPr, error } = await this.supabase
      .from('staged_prs')
      .insert({
        tenant_id: tenantId,
        store_id: storeId,
        vendor_id: vendorInfo.vendorId,
        material_id: materialId,
        sku,
        description: vendorInfo.description,
        qty_requested: recommendedQty,
        qty_rounded: roundedQty,
        uom,
        estimated_unit_price: unitPrice,
        currency: vendorInfo.currency,
        fulfillment_method: fulfillmentMethod,
        source_store_id: sourceStoreId,
        status: executionMode === 'IMMEDIATE' ? 'approved' : 'staged',
        execution_mode: executionMode,
        urgency_reason: urgencyReason,
        alert_id: alertId,
        created_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error) throw error;

    const pr: Partial<PurchaseRequisition> = {
      pr_id: stagedPr.id,
      items: [{
        item_id: crypto.randomUUID(),
        sku,
        quantity_requested: roundedQty,
        quantity_approved: roundedQty,
        uom,
        vendor_code: vendorInfo.vendorCode,
        vendor_name: vendorInfo.vendorName,
        estimated_unit_price: unitPrice,
        estimated_total_price: totalPrice,
        delivery_date: this.calculateDeliveryDate(vendorInfo.leadTimeDays)
      }],
      requested_delivery_date: this.calculateDeliveryDate(vendorInfo.leadTimeDays),
      priority: executionMode === 'IMMEDIATE' ? 'URGENT' : 'NORMAL',
      execution_mode: executionMode,
      status: executionMode === 'IMMEDIATE' ? 'SUBMITTED' : 'STAGED',
      total_estimated_value: totalPrice,
      currency: vendorInfo.currency,
      created_by: 'SYSTEM',
      created_at: new Date().toISOString()
    };

    return { stagedPrId: stagedPr.id, pr };
  }

  private async resolveVendor(tenantId: string, materialId: string, preferredVendorId?: string) {
    let query = this.supabase
      .from('material_vendor_link')
      .select('vendor_id, min_order_qty, rounding_value, planned_delivery_days, contract_net_price, is_primary_vendor, vendor_master:vendor_id (vendor_code, vendor_name, currency), material_master:material_id (description)')
      .eq('tenant_id', tenantId)
      .eq('material_id', materialId)
      .eq('is_active', true);

    if (preferredVendorId) {
      query = query.eq('vendor_id', preferredVendorId);
    } else {
      query = query.eq('is_primary_vendor', true);
    }

    const { data, error } = await query.maybeSingle();

    // Never invent a vendor or a price. A missing/ambiguous vendor link is a
    // business data problem and must surface as a blocked recommendation.
    if (error || !data) {
      throw new Error(
        'No active primary purchasing-info record for this material. ' +
        'Configure material_vendor_link (vendor, MOQ, rounding, lead time, contract price) before auto-staging procurement.',
      );
    }

    const vendorCode = data.vendor_master?.vendor_code;
    const currency = data.vendor_master?.currency;
    const leadTimeDays = Number(data.planned_delivery_days);
    const contractNetPrice = Number(data.contract_net_price);

    if (!data.vendor_id || !vendorCode || !currency || !Number.isFinite(leadTimeDays) || leadTimeDays <= 0 ||
        !Number.isFinite(contractNetPrice) || contractNetPrice <= 0) {
      throw new Error(
        'Purchasing-info record is incomplete (vendor code, currency, lead time or contract price missing). ' +
        'Auto-staging requires verified commercial data; no defaults are applied.',
      );
    }

    return {
      vendorId: data.vendor_id,
      vendorCode,
      vendorName: data.vendor_master?.vendor_name ?? vendorCode,
      currency,
      minOrderQty: Number(data.min_order_qty ?? 1),
      roundingValue: Number(data.rounding_value ?? 1),
      leadTimeDays,
      contractNetPrice,
      description: data.material_master?.description ?? '',
    };
  }

  private calculateDeliveryDate(leadTimeDays: number): string {
    const date = new Date();
    date.setDate(date.getDate() + leadTimeDays);
    return date.toISOString().split('T')[0];
  }
}
