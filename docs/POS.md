# Till connections

Set them up under **Admin → POS connections**. A new connection starts in **shadow** mode: sales are read
and matched, stock is not changed. Check the results, then switch it to live.

**None of these has been tested against a real vendor account.** They follow the vendors' documentation
(read 23 December 2026) and are tested with sample data only.

| Till | How sales arrive | Limits to know |
|---|---|---|
| Lightspeed Retail R-Series | Fetched | One Shop ID per connection. The refresh token is replaced on every run. |
| Lightspeed Retail X-Series | Webhook `sale.update` | Sale lines carry Lightspeed's product id; map products first. |
| Shopify POS | Webhooks | Shopify allows 5 seconds per message; the app processes before it replies. |
| SumUp | Fetched | No refunds as separate sales are documented. Count returned goods. |
| PayPal Zettle | Fetched | Zettle's public API notes are marked deprecated; verify with a real account. |
| Mplus KASSA | Webhooks `completeSession`, `creditSession` | No unit is sent. The docs do not say how a credit is signed; it is booked as a return. |
| Square | Webhooks | Does not appear to serve Dutch businesses. Lines carry Square's catalog id; map products first. |
| Clover | Not supported | |
| Other | Signed webhook | |

Sales made before a connection was added are never fetched.

**Fetched tills** need `pos-poll` to run on a schedule. It is part of `smartstock_enable_schedules()`, which is
off until called. Until then use **Fetch sales now**.

A product is matched by the till's SKU or barcode. Anything unmatched is held under **Quarantine**.
