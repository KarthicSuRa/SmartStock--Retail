// /src/hooks/useOfflineQueue.ts

import { useState, useEffect, useCallback } from 'react';
import { get, set, del, keys } from 'idb-keyval';
import { supabase } from '@/lib/supabase';

export interface QueuedAction {
  id: string;
  type: 'DAMAGE_LOG' | 'STOCK_COUNT' | 'PO_APPROVAL';
  payload: any;
  timestamp: string;
  retryCount: number;
  lastError?: string;
}

/** An offline item the server refused (e.g. unknown SKU); kept so the user sees it. */
export interface RejectedAction { id: string; type: QueuedAction['type']; payload: any; reason: string; rejectedAt: string }

export function useOfflineQueue() {
  const [pendingCount, setPendingCount] = useState(0);
  const [rejected, setRejected] = useState<RejectedAction[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);

  const refreshCount = useCallback(async () => {
    try {
      const allKeys = await keys();
      const queueKeys = allKeys.filter((k) => String(k).startsWith('queue_'));
      setPendingCount(queueKeys.length);
      const rejectedKeys = allKeys.filter((k) => String(k).startsWith('rejected_'));
      const items = await Promise.all(rejectedKeys.map((k) => get(k)));
      setRejected((items.filter(Boolean) as RejectedAction[]).sort((a, b) => b.rejectedAt.localeCompare(a.rejectedAt)));
    } catch {
      setPendingCount(0);
    }
  }, []);

  const dismissRejected = useCallback(async (id: string) => {
    await del(`rejected_${id}`);
    await refreshCount();
  }, [refreshCount]);

  useEffect(() => {
    refreshCount();
    
    const handler = () => refreshCount();
    navigator.serviceWorker?.addEventListener('message', handler);
    return () => navigator.serviceWorker?.removeEventListener('message', handler);
  }, [refreshCount]);

  const enqueue = useCallback(async (action: Omit<QueuedAction, 'id' | 'timestamp' | 'retryCount'>) => {
    const item: QueuedAction = {
      ...action,
      id: `${action.type}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      timestamp: new Date().toISOString(),
      retryCount: 0,
    };
    
    await set(`queue_${item.id}`, item);
    setPendingCount((c) => c + 1);
    
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const tag = action.type === 'DAMAGE_LOG' ? 'sync-damage-logs' 
                  : action.type === 'STOCK_COUNT' ? 'sync-stock-counts'
                  : 'sync-po-approvals';
        await (reg as any).sync.register(tag);
      } catch (e) {
        console.warn('SyncManager registration fallback:', e);
      }
    }
    
    return item.id;
  }, []);

  const flush = useCallback(async () => {
    setIsSyncing(true);
    try {
      const allKeys = await keys();
      const queueKeys = allKeys.filter((k) => String(k).startsWith('queue_'));
      
      for (const key of queueKeys) {
        const item: QueuedAction | undefined = await get(key);
        if (!item) continue;
        
        try {
          // Supabase Edge Function; invoke() attaches the signed-in user's
          // session, which the function uses for tenant and poster identity.
          const { data, error } = await supabase.functions.invoke('pwa-offline-sync', {
            body: {
              action_type: item.type.toLowerCase(),
              // client_id makes a replay of the same item idempotent server-side.
              items: [{ ...item.payload, client_id: item.id }]
            },
          });

          if (!error) {
            // A refused item will never succeed on retry: keep it visible
            // instead of dropping it silently.
            const refusal = data?.rejected?.[0]?.reason as string | undefined;
            if (refusal) {
              await set(`rejected_${item.id}`, { id: item.id, type: item.type, payload: item.payload, reason: refusal, rejectedAt: new Date().toISOString() } satisfies RejectedAction);
            }
            await del(key);
          }
        } catch (err) {
          console.warn('Flush failed for', key, err);
        }
      }
    } finally {
      await refreshCount();
      setIsSyncing(false);
    }
  }, [refreshCount]);

  return { pendingCount, rejected, dismissRejected, isSyncing, enqueue, flush, refreshCount };
}
