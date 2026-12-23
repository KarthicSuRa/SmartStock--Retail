// PayPal Zettle: Purchase API, read with the merchant's own API key.
// https://github.com/iZettle/api-documentation (purchase.adoc, authorization.md)
// Amounts are in minor units. A refund is its own purchase with negative quantities.

import { getJson, line, Poller, required, sale, setting } from './types.ts';

type Row = Record<string, any>;

export const pollZettle: Poller = async ({ config, since, until, limit, fetch }) => {
  const token = await getJson(fetch, 'https://oauth.zettle.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      client_id: required(setting(config, 'client_id'), 'Client ID'),
      assertion: required(config.api_key, 'API key'),
    }),
  });
  const headers = { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json' };

  const sales = [];
  let after: string | undefined;
  for (;;) {
    const url = new URL('https://purchase.izettle.com/purchases/v2');
    url.searchParams.set('startDate', since.toISOString().slice(0, 19));
    url.searchParams.set('endDate', until.toISOString().slice(0, 19));
    url.searchParams.set('limit', String(Math.min(limit, 1000)));
    url.searchParams.set('descending', 'false');
    if (after) url.searchParams.set('lastPurchaseHash', after);
    const page = await getJson(fetch, url.toString(), { headers }) as Row;
    const purchases: Row[] = page.purchases ?? [];
    if (!purchases.length) return { sales, complete: true };

    for (const p of purchases) {
      const id = String(p.purchaseUUID1 ?? p.purchaseUUID);
      const soldAt = new Date(p.timestamp).toISOString();
      const lines = ((p.products ?? []) as Row[])
        // Custom amounts and gift cards are not stock.
        .filter((item) => !item.type || item.type === 'PRODUCT')
        .map((item, i) => {
          const sku = item.sku || undefined;
          const barcode = !sku && item.barcode ? String(item.barcode) : undefined;
          const quantity = Number(item.quantity);
          return line({
            id: String(item.id ?? i),
            code: String(sku ?? barcode ?? item.variantUuid ?? item.productUuid ?? 'UNKNOWN_SKU'),
            barcode,
            description: item.name,
            quantity,
            uom: String(item.unitName ?? '').toLowerCase() === 'kg' ? 'KG' : 'EA',
            isReturn: quantity < 0 || p.refund === true,
            unitPrice: Number(item.unitPrice ?? 0) / 100,
          });
        });
      sales.push({
        canonical: sale(config, 'ZETTLE', {
          id, soldAt, currency: p.currency, lines, isReturn: p.refund === true,
          version: id, total: Number(p.amount ?? 0) / 100,
        }),
        raw: p,
        soldAt,
        cursor: soldAt,
      });
      if (sales.length >= limit) return { sales, complete: false };
    }
    after = page.lastPurchaseHash;
    if (!after) return { sales, complete: true };
  }
};
