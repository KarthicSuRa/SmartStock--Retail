// /src/hooks/useRealtimeInventory.ts

import { useEffect, useState, useCallback } from 'react';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { useStoreContext } from './useStoreContext';

export interface LiveStockItem {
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
        .from('live_inventory_ledger')
        .select('*')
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

      const { data, error: queryError } = await query.order('stock_status', { ascending: false }).limit(200);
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

    if (isSupabaseConfigured && activeStoreId) {
      const channel = supabase
        .channel(`store-${activeStoreId}`)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'inventory_movements',
            filter: `store_id=eq.${activeStoreId}`,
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
