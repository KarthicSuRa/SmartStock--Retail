// SumUp: Sales API (no push messages), read with the merchant's API key.
// https://developer.sumup.com/developer-resources/sales-api-guide
// Amounts are in minor units. The API documents no refund as a sale of its own,
// so only lines with a negative amount are treated as returns.

import { getJson, line, Poller, required, sale, setting } from './types.ts';

type Row = Record<string, any>;

export const pollSumUp: Poller = async ({ config, since, until, limit, fetch }) => {
  const merchant = encodeURIComponent(required(setting(config, 'merchant_code'), 'Merchant code'));
  const base = `https://api.sumup.com/v1.0/merchants/${merchant}/sales`;
  const headers = {
    Authorization: `Bearer ${required(config.api_key, 'API key')}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'SmartStock', // SumUp refuses requests without one
  };

  const found: { id: string; at: string }[] = [];
  let token: string | undefined;
  do {
    const page = await getJson(fetch, `${base}/search`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        start_date: since.toISOString(), end_date: until.toISOString(),
        sale_statuses: ['CLOSED'], payment_statuses: ['PAID'],
        pagination_limit: 25, pagination_token: token,
      }),
    }) as Row;
    for (const item of page.items ?? []) {
      found.push({ id: String(item.id), at: new Date(item.closed_at ?? item.created_at).toISOString() });
    }
    token = page.pagination_token || undefined;
    if (found.length > 2000) throw new Error('Too many SumUp sales in one window');
  } while (token);

  found.sort((a, b) => a.at.localeCompare(b.at));
  const sales = [];
  for (const { id, at } of found.slice(0, limit)) {
    const detail = await getJson(fetch, `${base}/${encodeURIComponent(id)}`, { headers }) as Row;
    const scale = 10 ** Number(detail.currency?.scale ?? 2);
    const lines = ((detail.items ?? []) as Row[])
      .filter((item) => !item.type || item.type === 'CATALOG')
      .map((item, i) => {
        const unit = String(item.unit_of_measure?.unit_id ?? '').toUpperCase();
        return line({
          id: String(item.id ?? i),
          code: String(item.references?.sku || item.references?.catalog_reference || 'UNKNOWN_SKU'),
          description: item.name,
          quantity: Number(item.quantity ?? 1),
          uom: ['KG', 'G', 'L', 'ML'].includes(unit) ? unit : 'EA',
          isReturn: Number(item.price?.total_gross_amount ?? 0) < 0 || Number(item.quantity) < 0,
          unitPrice: Number(item.price?.unit_amount ?? 0) / scale,
        });
      });
    sales.push({
      canonical: sale(config, 'SUMUP', {
        id, soldAt: at, version: at, currency: detail.currency?.code, lines,
        total: Number(detail.price?.gross_amount ?? 0) / scale,
      }),
      raw: detail,
      soldAt: at,
      cursor: at,
    });
  }
  return { sales, complete: found.length <= limit };
};
