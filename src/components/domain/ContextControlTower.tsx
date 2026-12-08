'use client';

// /src/components/domain/ContextControlTower.tsx
// External demand signals, live: feed health from context_source_health
// (written by context-ingest on every run), plus what the feeds hold now:
// upcoming calendar events, local events and weather coverage per store.
// A feed is shown stale when its last success is older than its freshness SLA.

import React from 'react';
import { Calendar, CloudSun, Globe2, Trophy } from 'lucide-react';
import { Badge } from '../ui/Badge';
import { ErrorBanner, Loading } from '../ui/Live';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import { useStoreContext } from '@/hooks/useStoreContext';

interface Health { source_name: string; category: string; status: string; last_sync_at: string | null; last_success_at: string | null; rows_written: number | null; error_count_24h: number | null; last_error: string | null; freshness_sla_minutes: number | null }

const ICON: Record<string, React.ElementType> = { WEATHER: CloudSun, CALENDAR: Calendar, EVENTS: Trophy };

function effectiveStatus(h: Health): 'HEALTHY' | 'STALE' | 'FAILING' {
  if (h.status !== 'HEALTHY') return 'FAILING';
  if (h.freshness_sla_minutes && h.last_success_at && Date.now() - new Date(h.last_success_at).getTime() > h.freshness_sla_minutes * 60_000) return 'STALE';
  return 'HEALTHY';
}

export const ContextControlTower: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { tenantId } = useStoreContext();
  const data = useLive(async () => {
    const today = new Date().toISOString().slice(0, 10);
    const in30 = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
    const [health, calendar, local, weather, stores] = await Promise.all([
      supabase.from('context_source_health').select('source_name, category, status, last_sync_at, last_success_at, rows_written, error_count_24h, last_error, freshness_sla_minutes').order('source_name'),
      supabase.from('context_calendar_events').select('event_type, event_name, start_date, end_date, scope_type, is_store_closed').gte('end_date', today).lte('start_date', in30).order('start_date').limit(50),
      supabase.from('context_local_events').select('store_id, event_name, venue_name, start_time, impact_score, expected_attendance').gte('start_time', new Date().toISOString()).lte('start_time', `${in30}T23:59:59Z`).order('start_time').limit(50),
      supabase.from('context_weather_daily').select('store_id, forecast_date, fetched_at').gte('forecast_date', today).order('fetched_at', { ascending: false }).limit(5000),
      supabase.from('stores').select('id, name').order('name'),
    ]);
    return {
      health: must(health) as Health[],
      calendar: must(calendar) as { event_type: string; event_name: string; start_date: string; end_date: string; scope_type: string; is_store_closed: boolean | null }[],
      local: must(local) as { store_id: string; event_name: string; venue_name: string | null; start_time: string; impact_score: number | null; expected_attendance: number | null }[],
      weather: must(weather) as { store_id: string; forecast_date: string; fetched_at: string }[],
      stores: must(stores) as { id: string; name: string }[],
    };
  }, [], null as null | { health: Health[]; calendar: any[]; local: any[]; weather: { store_id: string; forecast_date: string; fetched_at: string }[]; stores: { id: string; name: string }[] }, Boolean(tenantId));

  if (data.error) return <ErrorBanner error={data.error} onRetry={data.refresh} />;
  if (!data.data) return <Loading />;
  const { health, calendar, local, weather, stores } = data.data;
  const statuses = health.map(effectiveStatus);
  const healthy = statuses.filter((s) => s === 'HEALTHY').length;
  const storeName = (id: string) => stores.find((s) => s.id === id)?.name ?? id.slice(0, 8);
  const weatherByStore = stores.map((s) => {
    const rows = weather.filter((w) => w.store_id === s.id);
    return { ...s, days: new Set(rows.map((r) => r.forecast_date)).size, fetched: rows[0]?.fetched_at ?? null };
  });

  return (
    <div className={`op-card p-6 bg-white border border-[#E4E7EC] rounded-[8px] space-y-6 ${className}`}>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#EAECF0] pb-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-[6px] bg-[#E8F4F3] border border-[#14706B]/20 text-[#14706B] flex items-center justify-center"><Globe2 className="w-5 h-5" /></div>
          <div>
            <h2 className="text-base font-semibold text-[#101828]">Context Intelligence</h2>
            <p className="text-xs text-[#475467]">External demand signals used by forecasting and replenishment: weather, holidays and local events.</p>
          </div>
        </div>
        <Badge status={health.length === 0 ? 'neutral' : healthy === health.length ? 'healthy' : 'warning'} size="md">
          {health.length === 0 ? 'No feed has run yet' : `${healthy} of ${health.length} feeds healthy`}
        </Badge>
      </div>

      {health.length === 0 ? (
        <p className="text-xs text-[#667085]">The context feeds have not run for this organisation yet. They run on the context-ingest schedule (see the deployment guide); until then forecasts use no external signals and those signals count as unavailable, which blocks automatic ordering.</p>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {health.map((h, i) => {
            const Icon = ICON[h.category] ?? Globe2;
            const st = statuses[i];
            return (
              <div key={h.source_name} className="p-4 rounded-[6px] bg-[#F9FAFB] border border-[#EAECF0] space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#101828] flex items-center gap-1.5"><Icon className="w-4 h-4 text-[#14706B]" /> {h.source_name}</span>
                  <Badge status={st === 'HEALTHY' ? 'healthy' : st === 'STALE' ? 'warning' : 'critical'} size="sm">{st}</Badge>
                </div>
                <p className="text-[11px] text-[#667085]">{h.category}</p>
                <p className="text-[11px] text-[#475467]">Last success: <b>{formatAgo(h.last_success_at)}</b>{h.freshness_sla_minutes ? ` (SLA ${h.freshness_sla_minutes} min)` : ''}</p>
                <p className="text-[11px] text-[#475467]">Rows written last run: <b className="font-mono">{h.rows_written ?? 0}</b> · errors 24h: <b className="font-mono">{h.error_count_24h ?? 0}</b></p>
                {h.last_error && st !== 'HEALTHY' && <p className="text-[11px] text-[#B42318] break-words">{h.last_error}</p>}
              </div>
            );
          })}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#475467]">Weather forecast coverage</h3>
          <ul className="text-xs divide-y divide-[#F2F4F7] border border-[#EAECF0] rounded">
            {weatherByStore.map((s) => (
              <li key={s.id} className="px-2 py-1.5 flex justify-between gap-2"><span>{s.name}</span><span className={`font-mono ${s.days === 0 ? 'text-[#B42318]' : 'text-[#667085]'}`}>{s.days} days{s.fetched ? ` · ${formatAgo(s.fetched)}` : ''}</span></li>
            ))}
            {weatherByStore.length === 0 && <li className="px-2 py-1.5 text-[#667085]">No stores.</li>}
          </ul>
        </div>
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#475467]">Calendar, next 30 days ({calendar.length})</h3>
          <ul className="text-xs divide-y divide-[#F2F4F7] border border-[#EAECF0] rounded">
            {calendar.slice(0, 12).map((c, i) => (
              <li key={i} className="px-2 py-1.5 flex justify-between gap-2"><span>{c.event_name}{c.is_store_closed ? ' (stores closed)' : ''}</span><span className="font-mono text-[#667085]">{c.start_date}</span></li>
            ))}
            {calendar.length === 0 && <li className="px-2 py-1.5 text-[#667085]">No holidays or calendar events loaded.</li>}
          </ul>
        </div>
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#475467]">Local events, next 30 days ({local.length})</h3>
          <ul className="text-xs divide-y divide-[#F2F4F7] border border-[#EAECF0] rounded">
            {local.slice(0, 12).map((e, i) => (
              <li key={i} className="px-2 py-1.5"><div className="flex justify-between gap-2"><span>{e.event_name}</span><span className="font-mono text-[#667085]">{e.start_time.slice(0, 10)}</span></div><div className="text-[10px] text-[#667085]">{storeName(e.store_id)}{e.venue_name ? ` · ${e.venue_name}` : ''}{e.expected_attendance ? ` · ${Number(e.expected_attendance).toLocaleString()} expected` : ''}</div></li>
            ))}
            {local.length === 0 && <li className="px-2 py-1.5 text-[#667085]">No local events loaded.</li>}
          </ul>
        </div>
      </div>
    </div>
  );
};
