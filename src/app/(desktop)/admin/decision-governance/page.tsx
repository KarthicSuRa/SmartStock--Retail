'use client';

// /src/app/(desktop)/admin/decision-governance/page.tsx
// Decision governance: automation pauses (automation_controls) and the live
// health of the forecasts and confidence scores that drive automatic
// decisions (forecast_accuracy, v_inventory_planning).

import React from 'react';
import { Cpu } from 'lucide-react';
import { PageHeader } from '@/components/domain/RoleGuard';
import { AutomationControls } from '@/components/domain/AutomationControls';
import { ErrorBanner, Stat } from '@/components/ui/Live';
import { fetchForecastQuality } from '@/lib/analytics';
import { fetchPlanning, useLive } from '@/lib/live';
import { useStoreContext } from '@/hooks/useStoreContext';

export default function DecisionGovernancePage() {
  const { tenantId } = useStoreContext();
  const forecast = useLive(() => fetchForecastQuality(30), [], null as Awaited<ReturnType<typeof fetchForecastQuality>> | null, Boolean(tenantId));
  const confidence = useLive(async () => {
    const rows = await fetchPlanning(null);
    const scored = rows.filter((r) => r.confidence_score != null);
    return {
      items: rows.length,
      scored: scored.length,
      low: scored.filter((r) => (r.confidence_score ?? 0) < 70).length,
      noForecast: rows.filter((r) => r.forecast_velocity_daily == null).length,
    };
  }, [], null as { items: number; scored: number; low: number; noForecast: number } | null, Boolean(tenantId));
  const f = forecast.data;
  const c = confidence.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Decision Governance"
        subtitle="Pause automatic actions and check the quality of the signals they rely on."
        badge={<span className="inline-flex items-center gap-1 text-xs text-[#14706B] font-semibold"><Cpu className="w-3.5 h-3.5" /> Guardrails</span>}
      />
      <AutomationControls />

      <div className="op-card bg-white p-5 space-y-3">
        <h2 className="text-sm font-bold text-[#101828]">Signal quality</h2>
        <ErrorBanner error={forecast.error ?? confidence.error} />
        <div className="stat-strip grid grid-cols-2 lg:grid-cols-4">
          <Stat label="Forecasts measured (30 days)" value={f ? f.measured.toLocaleString() : '—'} />
          <Stat label="Median forecast error (WAPE)" value={f?.medianWapePct != null ? `${f.medianWapePct.toFixed(1)}%` : '—'} />
          <Stat label="Mean bias" value={f?.meanBiasPct != null ? `${f.meanBiasPct > 0 ? '+' : ''}${f.meanBiasPct.toFixed(1)}%` : '—'} />
          <Stat label="Forecasts in drift" value={f ? f.drifted.toLocaleString() : '—'} />
          <Stat label="Items with a confidence score" value={c ? `${c.scored.toLocaleString()} of ${c.items.toLocaleString()}` : '—'} />
          <Stat label="Below confidence 70 (no auto-order)" value={c ? c.low.toLocaleString() : '—'} />
          <Stat label="Items without a forecast" value={c ? c.noForecast.toLocaleString() : '—'} />
        </div>
        <ul className="text-xs text-[#475467] list-disc ps-5 space-y-1">
          <li>An item is ordered automatically only when it is set to auto-reorder, its stock confidence is at or above its minimum (70 unless configured), no context signal is stale and its forecast is not in drift.</li>
          <li>Store-to-store transfers are never automatic: they always need a manager&apos;s approval.</li>
          <li>A forecast in drift falls back to the statistical velocity and blocks automatic ordering until it recovers.</li>
        </ul>
      </div>
    </div>
  );
}
