// Mplus KASSA completeSession / creditSession → canonical transaction.
// Fields: https://developers.mpluskassa.nl/webhooks/json-definitions/
// Amounts are in whole currency units; quantities may have decimals.

import { IPOSCanonicalMapper, POSMapperContext, RawPOSEnvelope } from '../../connector-interface.ts';
import { CanonicalPOSLine, CanonicalPOSTransaction } from '../../canonical-schema.ts';

export class MplusPOSMapper implements IPOSCanonicalMapper {
  async toCanonicalTransaction(raw: RawPOSEnvelope, context: POSMapperContext): Promise<CanonicalPOSTransaction> {
    const session = (raw.payload.session ?? {}) as Record<string, unknown>;
    const event = (raw.payload.event ?? {}) as Record<string, unknown>;
    const credit = raw.event_type === 'creditSession';

    const lines: CanonicalPOSLine[] = ((session.lines ?? []) as Array<Record<string, unknown>>)
      // A line without an article number or barcode is a text line.
      .filter((l) => l.articleNumber != null || l.barcode)
      .map((l, index) => {
        const signed = Number(l.quantity ?? 1);
        const quantity = Math.abs(signed);
        const barcode = l.barcode ? String(l.barcode) : undefined;
        const code = barcode ?? String(l.articleNumber);
        return {
          line_id: String(l.lineId ?? `line-${index}`),
          source_sku: code,
          barcode,
          description: l.text as string | undefined,
          quantity,
          source_quantity: quantity,
          source_uom: 'EA', // Mplus sends no unit
          base_quantity: quantity,
          base_uom: 'PC',
          uom_conversion_factor: 1,
          unit_price: Number(l.priceIncl ?? 0),
          gross_price: Number(l.totalInclAmount ?? 0),
          net_price: Number(l.totalInclAmount ?? 0),
          // The documentation does not say which sign a credit uses; a credit
          // always brings goods back, and a negative line is a return.
          line_type: credit || signed < 0 ? 'RETURN' : 'MERCHANDISE',
          inventory_disposition: 'SELLABLE',
        } as CanonicalPOSLine;
      });

    return {
      schema_version: '1.1',
      transaction_id: `TXN-${context.tenant_id}-MPLUS-${raw.source_event_id}`,
      source_transaction_id: raw.source_event_id,
      source_system: 'MPLUS',
      tenant_id: context.tenant_id,
      store_id: context.store_id,
      transaction_type: credit ? 'RETURN' : 'SALE',
      status: 'COMPLETED',
      business_timestamp: (event.eventTimestamp as string) || raw.received_at,
      received_timestamp: raw.received_at,
      currency: context.currency || 'EUR',
      lines,
      grand_total: Number(session.totalInclAmount ?? 0),
      metadata: {},
    };
  }
}
