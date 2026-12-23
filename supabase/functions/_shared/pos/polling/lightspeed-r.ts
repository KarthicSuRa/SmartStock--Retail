// Lightspeed Retail (R-Series): Sale API with OAuth refresh tokens.
// https://developers.lightspeedhq.com/retail/endpoints/Sale/
// A refresh token works once; the replacement must be stored immediately.

import { getJson, line, Poller, required, sale, setting } from './types.ts';

type Row = Record<string, any>;

// One record arrives as an object, several as an array.
const list = (value: unknown): Row[] => value == null ? [] : Array.isArray(value) ? value as Row[] : [value as Row];
const yes = (value: unknown) => value === true || value === 'true';

export const pollLightspeedR: Poller = async ({ config, since, limit, fetch, saveCredential }) => {
  const account = encodeURIComponent(required(setting(config, 'account_id'), 'Account ID'));
  // One account can have several shops; without this their sales would all land in one store.
  const shop = required(setting(config, 'shop_id'), 'Shop ID');

  const token = await getJson(fetch, 'https://cloud.lightspeedapp.com/auth/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: required(setting(config, 'client_id'), 'Client ID'),
      client_secret: config.api_secret ?? '',
      refresh_token: required(config.api_key, 'Refresh token'),
    }),
  }) as Row;
  if (token.refresh_token) await saveCredential(String(token.refresh_token));
  const headers = { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json' };

  const first = new URL(`https://api.lightspeedapp.com/API/V3/Account/${account}/Sale.json`);
  first.searchParams.set('timeStamp', `>,${since.toISOString().slice(0, 19)}-00:00`);
  first.searchParams.set('load_relations', JSON.stringify(['SaleLines', 'SaleLines.Item']));
  first.searchParams.set('sort', 'timeStamp');
  first.searchParams.set('limit', '100');

  const sales = [];
  let url: string | undefined = first.toString();
  while (url) {
    const page = await getJson(fetch, url, { headers }) as Row;
    for (const s of list(page.Sale)) {
      if (String(s.shopID) !== shop) continue;
      const soldAt = new Date(s.completeTime || s.createTime || s.timeStamp).toISOString();
      const changedAt = new Date(s.timeStamp).toISOString();
      const lines = list(s.SaleLines?.SaleLine)
        // Item 0 is a manual line with no product behind it.
        .filter((l) => l.itemID && String(l.itemID) !== '0')
        .map((l, i) => {
          const quantity = Number(l.unitQuantity);
          const item = (l.Item ?? {}) as Row;
          const custom = item.customSku || undefined;
          const barcode = !custom ? (item.ean || item.upc || undefined) : undefined;
          return line({
            id: String(l.saleLineID ?? i),
            code: String(custom ?? barcode ?? l.itemID),
            barcode,
            description: item.description,
            quantity,
            isReturn: quantity < 0,
            unitPrice: Number(l.unitPrice ?? 0),
          });
        });
      sales.push({
        canonical: sale(config, 'LIGHTSPEED_R', {
          id: String(s.saleID), soldAt, version: changedAt, lines,
          voided: yes(s.voided), open: !yes(s.completed) && !yes(s.voided), total: Number(s.total ?? 0),
        }),
        raw: s,
        soldAt,
        cursor: changedAt,
      });
      if (sales.length >= limit) return { sales, complete: false };
    }
    url = page['@attributes']?.next || undefined;
  }
  return { sales, complete: true };
};
