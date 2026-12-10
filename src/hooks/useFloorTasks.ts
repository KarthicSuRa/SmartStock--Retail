// /src/hooks/useFloorTasks.ts
// SmartStock LiveRetail V2 — Realtime Floor Staff Task Subscription (Stage 14)

import { useState, useEffect } from 'react';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';

export interface FloorTask {
  id: string;
  task_type: string;
  status: string;
  location_id: string;
  operational_case_id: string | null;
  tenant_id: string;
  task_data: Record<string, any>;
  due_at?: string;
  created_at: string;
}

export function useFloorTasks() {
  const { tenantId, activeStoreId } = useStoreContext();
  const [tasks, setTasks] = useState<FloorTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchTasks = async () => {
    setLoading(true);
    if (!tenantId || !activeStoreId) {
      setTasks([]);
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const { data, error } = await supabase
        .from('workflow_tasks')
        .select('*')
        .eq('tenant_id', tenantId)
        .eq('location_id', activeStoreId)
        .in('status', ['OPEN', 'ASSIGNED', 'IN_PROGRESS'])
        .order('due_at', { ascending: true, nullsFirst: false });
      if (error) throw error;
      setTasks((data ?? []) as FloorTask[]);
    } catch (err) {
      setError((err as Error).message ?? 'Could not load tasks');
      setTasks([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchTasks();

    if (isSupabaseConfigured && activeStoreId) {
      const channel = supabase
        .channel(`floor-tasks-${activeStoreId}-${Math.random().toString(36).slice(2, 8)}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'workflow_tasks', filter: `location_id=eq.${activeStoreId}` }, fetchTasks)
        .subscribe();

      return () => {
        supabase.removeChannel(channel);
      };
    }
  }, [tenantId, activeStoreId]);

  return { tasks, loading, error, refresh: fetchTasks };
}
