// Mplus KASSA. Signature and envelope are handled in provider-webhooks.ts.

import { IPOSConnector, IPOSWebhookHandler } from '../../connector-interface.ts';
import { STANDARD_POS_CAPABILITIES } from '../../capabilities.ts';
import { verifyMplusWebhook } from '../../webhook-security.ts';
import { MplusPOSMapper } from './mplus-mapper.ts';

export class MplusPOSConnector implements IPOSConnector {
  getCapabilities() {
    return STANDARD_POS_CAPABILITIES.generic_webhook;
  }
  getWebhookHandler(): IPOSWebhookHandler {
    return {
      verifySignature: async (rawBody, headers, secret) => (await verifyMplusWebhook(rawBody, headers, secret)).ok,
      extractSourceId: (payload) => String((payload.session as { sessionId?: string } | undefined)?.sessionId ?? ''),
      parse: async (rawBody) => {
        const payload = JSON.parse(rawBody);
        return {
          source_system: 'MPLUS',
          source_event_id: String(payload.session?.sessionId ?? ''),
          event_type: 'completeSession',
          payload,
          received_at: new Date().toISOString(),
        };
      },
    };
  }
  getMapper() {
    return new MplusPOSMapper();
  }
}
