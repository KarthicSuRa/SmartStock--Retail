// Till systems without push messages: the app fetches their sales.

import { CanonicalPOSLine, CanonicalPOSTransaction } from '../canonical-schema.ts';
import { POSConfigRow } from '../provider-webhooks.ts';

export interface PolledSale {
  canonical: CanonicalPOSTransaction;
  raw: Record<string, unknown>;
  /** When the sale happened. Sales from before the connection are not booked. */
  soldAt: string;
  /** Position in the vendor's ordering; the next run continues from here. */
  cursor: string;
}

export interface PollContext {
  config: POSConfigRow;
  since: Date;
  until: Date;
  /** Most sales one run takes. */
  limit: number;
  fetch: typeof fetch;
  /** Stores a rotated credential before anything else can fail. */
  saveCredential: (apiKey: string) => Promise<void>;
}

/** Returns sales oldest first, at most `limit`; `complete` is false if more remain. */
export type Poller = (ctx: PollContext) => Promise<{ sales: PolledSale[]; complete: boolean }>;

export function setting(config: POSConfigRow, key: string): string | undefined {
  const value = config.config?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function required(value: string | null | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not set on this till connection`);
  return value;
}

export async function getJson(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetcher(url, { ...init, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${new URL(url).host} returned HTTP ${res.status}`);
  return await res.json();
}

export function line(input: {
  id: string; code: string; barcode?: string; description?: string; quantity: number; uom?: string; isReturn: boolean; unitPrice?: number;
}): CanonicalPOSLine {
  const quantity = Math.abs(input.quantity);
  return {
    line_id: input.id,
    source_sku: input.code,
    barcode: input.barcode,
    description: input.description,
    quantity,
    source_quantity: quantity,
    source_uom: input.uom ?? 'EA',
    base_quantity: quantity,
    base_uom: 'PC',
    uom_conversion_factor: 1,
    unit_price: input.unitPrice,
    line_type: input.isReturn ? 'RETURN' : 'MERCHANDISE',
    inventory_disposition: 'SELLABLE',
  };
}

export function sale(
  config: POSConfigRow,
  source: string,
  input: { id: string; soldAt: string; version?: string; currency?: string; lines: CanonicalPOSLine[]; isReturn?: boolean; voided?: boolean; open?: boolean; total?: number },
): CanonicalPOSTransaction {
  return {
    schema_version: '1.1',
    transaction_id: `TXN-${config.tenant_id}-${source}-${input.id}`,
    source_transaction_id: input.id,
    source_system: source,
    source_version: input.version,
    tenant_id: config.tenant_id,
    store_id: config.store_id,
    transaction_type: input.voided ? 'VOID' : input.isReturn ? 'RETURN' : 'SALE',
    status: input.voided ? 'VOIDED' : input.open ? 'OPEN' : 'COMPLETED',
    business_timestamp: input.soldAt,
    received_timestamp: new Date().toISOString(),
    currency: input.currency || 'EUR',
    lines: input.lines,
    grand_total: input.total ?? 0,
    metadata: {},
  };
}
