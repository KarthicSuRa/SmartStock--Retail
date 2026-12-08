// /tests/pos/certification/shopify.cert.test.ts
// SmartStock LiveRetail V2 — Shopify POS Connector Certification Test Suite

import { ShopifyPOSConnector } from '../../../supabase/functions/_shared/pos/connectors/shopify/shopify-connector';
import { UniversalPOSCertificationHarness, SCENARIO_CATALOG } from './harness';
import { POSTransactionReducer } from '../../../supabase/functions/_shared/pos/transaction-reducer';

describe('Shopify POS Connector Certification (Level A Certified)', () => {
  const shopifyConnector = new ShopifyPOSConnector();

  const sampleSingleSale = {
    id: 1009982,
    created_at: '2026-08-22T10:00:00Z',
    processed_at: '2026-08-22T10:00:02Z',
    currency: 'EUR',
    total_price: '37.00',
    line_items: [
      {
        id: 991,
        variant_id: 48129,
        sku: 'MAT-33104',
        title: 'Lavazza Espresso 1kg',
        quantity: 2,
        price: '18.50',
      },
    ],
  };

  const sampleQuantityUpdate = {
    id: 1009982,
    updated_at: '2026-08-22T10:05:00Z',
    currency: 'EUR',
    total_price: '18.50',
    line_items: [
      {
        id: 991,
        variant_id: 48129,
        sku: 'MAT-33104',
        title: 'Lavazza Espresso 1kg',
        quantity: 1, // Decreased by 1
        price: '18.50',
      },
    ],
  };

  const sampleCancel = {
    id: 1009982,
    cancelled_at: '2026-08-22T10:10:00Z',
    line_items: sampleSingleSale.line_items,
  };

  const sampleReturn = {
    id: 1009983,
    created_at: '2026-08-22T11:00:00Z',
    currency: 'EUR',
    line_items: [
      {
        id: 992,
        variant_id: 48129,
        sku: 'MAT-33104',
        quantity: -1,
        price: '18.50',
      },
    ],
  };

  test('Shopify connector passes 100% of certification harness scenarios', async () => {
    const results = await UniversalPOSCertificationHarness.certify(shopifyConnector);
    expect(results.length).toBe(SCENARIO_CATALOG.length);
    for (const r of results) {
      expect(r.passed).toBe(true);
    }
  });

  test('Shopify order fixture maps to a canonical sale that decrements stock', async () => {
    const txn = await shopifyConnector.getMapper().toCanonicalTransaction(
      {
        source_system: 'shopify',
        source_event_id: String(sampleSingleSale.id),
        event_type: 'orders/create',
        payload: { ...sampleSingleSale, financial_status: 'paid' } as unknown as Record<string, unknown>,
        received_at: '2026-08-22T10:00:03Z',
      },
      { tenant_id: '11111111-1111-4111-8111-111111111111', store_id: '1001', pos_config_id: 'cfg-1' },
    );
    const res = POSTransactionReducer.reduce(null, txn);
    expect(res.newInventoryEffect['MAT-33104']).toBeLessThan(0);
  });
});
