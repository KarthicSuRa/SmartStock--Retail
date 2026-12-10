// /src/hooks/useRealtimeInventory.ts
// Live stock for the active store, read from v_inventory_planning (built on
// inventory_position, the event-sourced stock) and refreshed when a position changes.

import { useEffect, useState, useCallback, useRef } from 'react';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { useStoreContext } from './useStoreContext';

export interface LiveStockItem {
  material_id: string;
  sku: string;
  description: string;
  current_calculated_stock: number;
  stock_status: 'HEALTHY' | 'REPLENISHMENT_NEEDED' | 'CRITICAL_RISK' | 'STOCKOUT_IMMINENT' | 'EXPIRY_RISK';
  runout_days: number | null;
  forecast_velocity_daily: number | null;
  uom: string;
  unit_cost: number | null;
  last_movement_at: string | null;
  ean_gtin?: string;
}


export function useRealtimeInventory(filter?: { status?: string[]; search?: string }) {
  const { activeStoreId, tenantId } = useStoreContext();
  const [items, setItems] = useState<LiveStockItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<Date>(new Date());
  // A page can mount this hook more than once (e.g. one per status filter);
  // each needs its own realtime channel, as a shared name is rejected.
  const channelSuffix = useRef(Math.random().toString(36).slice(2, 10));

  const fetchInventory = useCallback(async () => {
    setLoading(true);
    setError(null);

    // Live data only: no tenant/store means nothing to show, and a failed
    // query is surfaced as an error instead of being replaced by sample rows.
    if (!tenantId || !activeStoreId) {
      setItems([]);
      setLoading(false);
      return;
    }

    try {
      let query = supabase
        .from('v_inventory_planning')
        .select('store_id, material_id, sku, description, ean_gtin, uom, current_calculated_stock, stock_status, runout_days, forecast_velocity_daily, unit_cost, last_movement_at')
        .eq('tenant_id', tenantId)
        .eq('store_id', activeStoreId);

      if (filter?.status?.length) {
        query = query.in('stock_status', filter.status);
      }

      // Strip PostgREST filter syntax characters before building the OR filter.
      const search = filter?.search?.replace(/[,()%*\\]/g, ' ').trim();
      if (search) {
        query = query.or(`sku.ilike.%${search}%,description.ilike.%${search}%`);
      }

      const { data, error: queryError } = await query
        .order('runout_days', { ascending: true, nullsFirst: false })
        .order('sku', { ascending: true })
        .limit(200);
      if (queryError) throw queryError;
      setItems((data ?? []) as LiveStockItem[]);
    } catch (e) {
      console.warn('Live inventory query failed:', e);
      setItems([]);
      setError('Could not load live inventory.');
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, tenantId, filter?.status?.join(','), filter?.search]);

  useEffect(() => {
    fetchInventory();

    if (isSupabaseConfigured && activeStoreId && tenantId) {
      const channel = supabase
        .channel(`inventory-${activeStoreId}-${channelSuffix.current}`)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'inventory_position',
            filter: `location_id=eq.${activeStoreId}`,
          },
          () => {
            setLastUpdate(new Date());
            fetchInventory();
          }
        )
        .subscribe();

      return () => {
        supabase.removeChannel(channel);
      };
    }
  }, [activeStoreId, tenantId, fetchInventory]);

  return { items, loading, error, lastUpdate, refetch: fetchInventory };
}
