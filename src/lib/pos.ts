// Till systems SmartStock can receive sales from, and what each one needs.

export interface PosField {
  key: string;
  label: string;
  /** Column of pos_configurations; anything else is stored in `config`. */
  column?: 'webhook_secret' | 'api_key' | 'api_secret';
  secret?: boolean;
  required?: boolean;
  hint?: string;
}

export interface PosSystem {
  type: string;
  name: string;
  /** push: the till calls SmartStock. fetch: SmartStock reads the till's sales. */
  mode: 'push' | 'fetch';
  fields: PosField[];
  steps: string;
}

const secretField = (label: string, hint?: string): PosField =>
  ({ key: 'webhook_secret', column: 'webhook_secret', label, secret: true, required: true, hint });

export const POS_SYSTEMS: PosSystem[] = [
  {
    type: 'lightspeed_r', name: 'Lightspeed Retail (R-Series)', mode: 'fetch',
    fields: [
      { key: 'account_id', label: 'Account ID', required: true },
      { key: 'shop_id', label: 'Shop ID', required: true, hint: 'The one shop whose sales belong to this store.' },
      { key: 'client_id', label: 'Client ID', required: true },
      { key: 'api_secret', column: 'api_secret', label: 'Client secret', secret: true, required: true },
      { key: 'api_key', column: 'api_key', label: 'Refresh token', secret: true, required: true },
    ],
    steps: 'Register an API client with Lightspeed, authorise it for your account, and enter the refresh token it returns.',
  },
  {
    type: 'lightspeed', name: 'Lightspeed Retail (X-Series)', mode: 'push',
    fields: [secretField('Client secret', 'Of your Lightspeed application; it signs each message.')],
    steps: 'Create a sale.update webhook in Lightspeed with the address shown after saving.',
  },
  {
    type: 'shopify', name: 'Shopify POS', mode: 'push',
    fields: [secretField('App client secret'), { key: 'shop_domain', label: 'Shop domain', hint: 'example.myshopify.com' }],
    steps: 'Subscribe orders/paid, orders/updated, orders/cancelled and refunds/create to the address shown after saving.',
  },
  {
    type: 'sumup', name: 'SumUp', mode: 'fetch',
    fields: [
      { key: 'merchant_code', label: 'Merchant code', required: true },
      { key: 'api_key', column: 'api_key', label: 'API key', secret: true, required: true },
    ],
    steps: 'Create an API key in the SumUp dashboard. SumUp does not report refunds as sales, so check returned goods with a count.',
  },
  {
    type: 'zettle', name: 'PayPal Zettle', mode: 'fetch',
    fields: [
      { key: 'client_id', label: 'Client ID', required: true },
      { key: 'api_key', column: 'api_key', label: 'API key', secret: true, required: true },
    ],
    steps: 'Create an API key with READ:PURCHASE at my.zettle.com/apps/api-keys.',
  },
  {
    type: 'mplus', name: 'Mplus KASSA', mode: 'push',
    fields: [secretField('Webhook secret', 'Shown in the Mplus back office under Settings, Webhooks.')],
    steps: 'In the Mplus back office, subscribe completeSession and creditSession to the address shown after saving.',
  },
  {
    type: 'square', name: 'Square', mode: 'push',
    fields: [secretField('Signature key'), { key: 'api_key', column: 'api_key', label: 'Access token', secret: true, required: true }],
    steps: 'Square does not appear to serve Dutch businesses. Subscribe order.created, order.updated and refund.created.',
  },
  {
    type: 'webhook_cloud', name: 'Other till (signed webhook)', mode: 'push',
    fields: [secretField('Shared secret', 'Sign each message body with HMAC-SHA256 in the x-webhook-signature header.')],
    steps: 'Send each sale as JSON to the address shown after saving.',
  },
];

export const posSystem = (type: string) => POS_SYSTEMS.find((s) => s.type === type);

export function posWebhookUrl(type: string, id: string): string {
  const base = `${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''}/functions/v1/pos-webhook`;
  // Mplus adds the event name to the end of the address, so the id is in the path.
  return type === 'mplus' ? `${base}/${id}` : `${base}?config=${id}`;
}
