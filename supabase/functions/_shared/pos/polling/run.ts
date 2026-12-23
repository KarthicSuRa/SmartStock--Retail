// One run over one till connection: fetch, book each sale, remember how far we got.

import { processCanonical, sha256Hex, POSConfigRecord } from '../ingest.ts';
import { Poller } from './types.ts';
import { pollZettle } from './zettle.ts';
import { pollSumUp } from './sumup.ts';
import { pollLightspeedR } from './lightspeed-r.ts';

export const POLLERS: Record<string, Poller> = {
  zettle: pollZettle,
  sumup: pollSumUp,
  lightspeed_r: pollLightspeedR,
};

/**
 * After a finished run the next one re-reads this far back, so a sale saved late
 * is not missed. A run that stopped at its limit resumes where it stopped, or a
 * busy shop would read the same sales for ever.
 */
const OVERLAP_MS = 10 * 60_000;
const PER_RUN = 40;

export interface PollingConfig extends POSConfigRecord {
  created_at: string;
  poll_cursor?: string | null;
}

export function pollWindow(config: PollingConfig, now: Date): Date {
  const connected = new Date(config.created_at).getTime();
  const resume = config.poll_cursor ? new Date(config.poll_cursor).getTime() : connected;
  return new Date(Math.min(now.getTime(), Math.max(connected, resume)));
}

// deno-lint-ignore no-explicit-any
export async function runPoll(supabase: any, config: PollingConfig, deps: { fetch?: typeof fetch; now?: Date; book?: typeof processCanonical } = {}) {
  const now = deps.now ?? new Date();
  const book = deps.book ?? processCanonical;

  // One run at a time per connection: a refresh token may be used only once.
  const lease = new Date(now.getTime() + 3 * 60_000).toISOString();
  const { data: claimed, error: claimError } = await supabase.from('pos_configurations')
    .update({ poll_locked_until: lease })
    .eq('id', config.id)
    .or(`poll_locked_until.is.null,poll_locked_until.lt.${now.toISOString()}`)
    .select('id, api_key');
  if (claimError) throw new Error(claimError.message);
  if (!claimed?.length) return { config_id: config.id, status: 'busy', booked: 0 };

  let booked = 0;
  const finish = async (patch: Record<string, unknown>) => {
    await supabase.from('pos_configurations').update({ ...patch, poll_locked_until: null }).eq('id', config.id);
  };

  try {
    const since = pollWindow(config, now);
    const { sales, complete } = await POLLERS[config.pos_type]({
      // The credential as it is now: the previous run may have replaced it.
      config: { ...config, api_key: claimed[0].api_key },
      since,
      until: now,
      limit: PER_RUN,
      fetch: deps.fetch ?? fetch,
      saveCredential: async (apiKey) => {
        const { error } = await supabase.from('pos_configurations').update({ api_key: apiKey }).eq('id', config.id);
        if (error) throw new Error(`The new refresh token could not be stored: ${error.message}`);
      },
    });

    let reached = config.poll_cursor ?? null;
    for (const item of sales) {
      if (item.soldAt >= new Date(config.created_at).toISOString() && !(await alreadyHeld(supabase, config, item.canonical.source_transaction_id))) {
        const result = await book(supabase, config, item.canonical, {
          payloadHash: await sha256Hex(JSON.stringify(item.raw)),
          rawPayload: item.raw,
        });
        if (result.status >= 500) throw new Error(`A sale could not be recorded (${result.body.error})`);
        booked++;
      }
      reached = item.cursor;
      // Saved per sale, so a later failure does not repeat the whole window.
      await supabase.from('pos_configurations').update({ poll_cursor: reached }).eq('id', config.id);
    }

    await finish({ poll_cursor: complete ? new Date(now.getTime() - OVERLAP_MS).toISOString() : reached, last_seen_at: now.toISOString(), last_poll_error: null });
    return { config_id: config.id, status: complete ? 'completed' : 'more_waiting', booked };
  } catch (error) {
    const message = (error as Error).message.slice(0, 300);
    await finish({ last_poll_error: message });
    return { config_id: config.id, status: 'failed', booked, error: message };
  }
}

/** Sales already waiting for a product mapping, or already seen in shadow mode. */
// deno-lint-ignore no-explicit-any
async function alreadyHeld(supabase: any, config: PollingConfig, transactionId: string): Promise<boolean> {
  const table = config.activation_mode === 'SHADOW' ? 'pos_shadow_events' : 'pos_quarantined_events';
  const { data } = await supabase.from(table).select('id')
    .eq('pos_config_id', config.id).eq('source_transaction_id', transactionId).limit(1);
  return Boolean(data?.length);
}
