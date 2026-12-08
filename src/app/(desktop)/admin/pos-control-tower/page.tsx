'use client';

// /src/app/(desktop)/admin/pos-control-tower/page.tsx
// POS feed health, live: every POS connection (pos_configurations) with its
// feed health (pos_feed_health, written by the reconciliation worker), silence
// against its own limit, unmapped identifiers waiting in quarantine, and the
// tenant's rejected transactions in the last 24 hours.

import React, { useState } from 'react';
import Link from 'next/link';
import { IntegrationHealthRow, IntegrationHealthData } from '@/components/domain/IntegrationHealthRow';
import { Drawer } from '@/components/ui/Drawer';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { ErrorBanner, Loading } from '@/components/ui/Live';
import { Plus, RefreshCw, Layers, ShieldCheck, Activity } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import { useStoreContext } from '@/hooks/useStoreContext';

interface Feed extends IntegrationHealthData {
  storeName: string;
  lagSeconds: number | null;
  sequenceGaps: number | null;
  eventsToday: number | null;
  duplicatesToday: number | null;
  silenceLimit: number | null;
  quarantined: number;
}

export default function POSControlTowerPage() {
  const { tenantId } = useStoreContext();
  const [selected, setSelected] = useState<Feed | null>(null);

  const data = useLive(async () => {
    const since = new Date(Date.now() - 86400_000).toISOString();
    const [configs, health, quarantine, rejected, stores] = await Promise.all([
      supabase.from('pos_configurations').select('id, store_id, pos_type, pos_name, is_active, last_seen_at, activation_mode, shadow_mapping_success_rate, maximum_silence_minutes').order('pos_name'),
      supabase.from('pos_feed_health').select('pos_config_id, health_status, last_event_at, last_reconciled_at, lag_seconds, sequence_gap_count, feed_confidence, events_today, duplicates_today'),
      supabase.from('pos_identity_quarantine').select('pos_config_id, status').eq('status', 'PENDING'),
      supabase.from('pos_rejected_transactions').select('id', { count: 'exact', head: true }).gte('created_at', since),
      supabase.from('stores').select('id, name'),
    ]);
    const cfg = must(configs) as any[];
    const hl = must(health) as any[];
    const q = must(quarantine) as { pos_config_id: string }[];
    if (rejected.error) throw new Error(rejected.error.message);
    const st = must(stores) as { id: string; name: string }[];

    const feeds: Feed[] = cfg.map((c) => {
      const h = hl.find((x) => x.pos_config_id === c.id);
      const lastEvent = h?.last_event_at ?? c.last_seen_at ?? null;
      const silentMin = lastEvent ? (Date.now() - new Date(lastEvent).getTime()) / 60_000 : null;
      const quarantined = q.filter((x) => x.pos_config_id === c.id).length;
      let status: Feed['status'] = (h?.health_status as Feed['status']) ?? 'HEALTHY';
      if (!c.is_active) status = 'FAILED';
      else if (lastEvent == null || (c.maximum_silence_minutes && silentMin! > c.maximum_silence_minutes)) status = 'STALE';
      return {
        id: c.id,
        name: c.pos_name || c.pos_type,
        type: 'POS',
        targetSystem: c.pos_type,
        status,
        lastEventTime: lastEvent ? formatAgo(lastEvent) : 'never',
        lastReconciledTime: h?.last_reconciled_at ? formatAgo(h.last_reconciled_at) : 'never',
        feedConfidence: h?.feed_confidence ?? null,
        mappingRate: c.shadow_mapping_success_rate != null ? Number(c.shadow_mapping_success_rate) : null,
        activeErrors: quarantined + (h?.sequence_gap_count ?? 0),
        isShadowMode: c.activation_mode === 'SHADOW',
        storeName: st.find((s) => s.id === c.store_id)?.name ?? '—',
        lagSeconds: h?.lag_seconds != null ? Number(h.lag_seconds) : null,
        sequenceGaps: h?.sequence_gap_count ?? null,
        eventsToday: h?.events_today != null ? Number(h.events_today) : null,
        duplicatesToday: h?.duplicates_today != null ? Number(h.duplicates_today) : null,
        silenceLimit: c.maximum_silence_minutes ?? null,
        quarantined,
      };
    });
    return { feeds, rejected24h: rejected.count ?? 0 };
  }, [], { feeds: [] as Feed[], rejected24h: 0 }, Boolean(tenantId));

  const { feeds, rejected24h } = data.data;
  const healthy = feeds.filter((f) => f.status === 'HEALTHY').length;

  return (
    <div className="space-y-6">
      <div className="op-card p-6 bg-white flex flex-col md:flex-row md:items-center justify-between gap-4 border-l-4 border-l-[#14706B]">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Badge status={feeds.length && healthy === feeds.length ? 'healthy' : feeds.length ? 'warning' : 'neutral'} size="sm">{healthy} of {feeds.length} feeds healthy</Badge>
            <span className="text-xs text-[#667085] flex items-center gap-1"><Activity className="w-3.5 h-3.5" /> {rejected24h} rejected transactions in 24h</span>
          </div>
          <h1 className="text-xl font-bold text-[#101828] tracking-tight">POS Control Tower</h1>
          <p className="text-xs text-[#475467]">Health of every POS feed: last event, reconciliation, sequence gaps and unmapped products.</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" leftIcon={<RefreshCw className="w-4 h-4" />} onClick={data.refresh}>Refresh</Button>
          <Link href="/admin/pos-connections/new"><Button variant="primary" size="sm" leftIcon={<Plus className="w-4 h-4" />}>Connect New POS</Button></Link>
        </div>
      </div>
      <ErrorBanner error={data.error} onRetry={data.refresh} />

      {data.loading && feeds.length === 0 ? <Loading /> : (
        <div className="space-y-3">
          {feeds.map((f) => <IntegrationHealthRow key={f.id} integration={f} onInspect={() => setSelected(f)} />)}
          {feeds.length === 0 && <div className="op-card bg-white p-6 text-xs text-[#667085]">No POS connections yet. <Link href="/admin/pos-connections/new" className="text-[#14706B] font-semibold">Connect a POS</Link>.</div>}
        </div>
      )}

      {selected && (
        <Drawer isOpen onClose={() => setSelected(null)} title={selected.name} subtitle={`${selected.targetSystem} · ${selected.storeName}`}
          badge={<Badge status={selected.status === 'HEALTHY' ? 'healthy' : selected.status === 'FAILED' ? 'critical' : 'warning'} size="sm">{selected.status}</Badge>}>
          <div className="space-y-4 text-xs">
            <div className="p-4 rounded-[6px] bg-[#F9FAFB] border border-[#EAECF0] grid grid-cols-2 gap-3 font-mono">
              <Metric label="Feed quality" value={selected.feedConfidence == null ? '—' : `${selected.feedConfidence}%`} />
              <Metric label="Mapping coverage (shadow)" value={selected.mappingRate == null ? '—' : `${selected.mappingRate}%`} />
              <Metric label="Last event" value={selected.lastEventTime} />
              <Metric label="Last reconciliation" value={selected.lastReconciledTime} />
              <Metric label="Lag" value={selected.lagSeconds == null ? '—' : `${Math.round(selected.lagSeconds)} s`} />
              <Metric label="Silence limit" value={selected.silenceLimit == null ? '—' : `${selected.silenceLimit} min`} />
              <Metric label="Events today" value={selected.eventsToday ?? '—'} />
              <Metric label="Duplicates today" value={selected.duplicatesToday ?? '—'} />
              <Metric label="Sequence gaps" value={selected.sequenceGaps ?? '—'} />
              <Metric label="Unmapped identifiers" value={selected.quarantined} />
            </div>
            {selected.isShadowMode && (
              <div className="p-3 rounded-[6px] bg-[#F2F4F7] border border-[#D0D5DD] flex gap-2"><Layers className="w-4 h-4 shrink-0" /> Shadow mode: transactions are processed and compared but do not change stock.</div>
            )}
            <div className="flex flex-wrap gap-2">
              <Link href="/admin/pos-connections"><Button variant="secondary" size="sm" leftIcon={<ShieldCheck className="w-4 h-4" />}>Connection settings</Button></Link>
              {selected.quarantined > 0 && <Link href="/admin/quarantine"><Button variant="secondary" size="sm">Resolve {selected.quarantined} unmapped</Button></Link>}
            </div>
          </div>
        </Drawer>
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: React.ReactNode }) {
  return <div><span className="text-[#667085] block font-sans">{label}</span><strong className="text-[#101828] text-sm">{value}</strong></div>;
}
