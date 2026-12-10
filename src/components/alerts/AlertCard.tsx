'use client';

// /src/components/alerts/AlertCard.tsx
// One live reorder alert on the manager's phone. Actions go through the
// role-checked procurement-actions function.

import React, { useState } from 'react';
import Link from 'next/link';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { qty, humanize } from '@/lib/live';
import { AlertRow, ALERT_TYPE_LABEL, procurementAction } from '@/lib/procurement';

interface Props {
  alert: AlertRow;
  canAct: boolean;
  onChanged: (message: string, error?: string) => void;
}

const SEV: Record<string, 'critical' | 'warning' | 'info' | 'neutral'> = { critical: 'critical', high: 'warning', medium: 'info', low: 'neutral' };

export function AlertCard({ alert, canAct, onChanged }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [q, setQ] = useState(alert.recommended_qty != null ? String(alert.recommended_qty) : '');
  const active = alert.status === 'open' || alert.status === 'acknowledged';

  const act = async (key: string, body: Record<string, unknown>, ok: string) => {
    setBusy(key);
    const { error } = await procurementAction(body);
    setBusy(null);
    onChanged(ok, error ?? undefined);
  };

  return (
    <div className="bg-white rounded-[8px] border border-[#E4E7EC] p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-[#101828] truncate">{alert.material_master?.description ?? alert.material_master?.sku}</p>
          <p className="text-[11px] text-[#667085]"><span className="font-mono">{alert.material_master?.sku}</span> · {ALERT_TYPE_LABEL[alert.alert_type] ?? humanize(alert.alert_type)}</p>
        </div>
        <Badge status={SEV[alert.severity] ?? 'neutral'} size="sm">{alert.severity}</Badge>
      </div>
      <div className="grid grid-cols-3 gap-2 text-[11px]">
        <div><p className="text-[#667085]">In stock</p><p className="font-mono">{qty(alert.current_stock, alert.uom)}</p></div>
        <div><p className="text-[#667085]">Reorder point</p><p className="font-mono">{qty(alert.reorder_point)}</p></div>
        <div><p className="text-[#667085]">Runs out</p><p className="font-mono">{alert.runout_days != null ? `${alert.runout_days.toFixed(1)} d` : '—'}</p></div>
      </div>
      {alert.blocked_reason && <p className="text-[11px] text-[#B54708]">{alert.blocked_reason}</p>}
      {!active ? (
        <Badge status="pending" size="sm">Requisition staged</Badge>
      ) : canAct ? (
        <div className="flex items-center gap-1.5 flex-wrap">
          <input type="number" min={0} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Order quantity"
            className="w-20 text-xs font-mono border border-[#D0D5DD] rounded-[6px] px-1.5 py-1" />
          <Button size="sm" disabled={Boolean(busy) || !(Number(q) > 0)} isLoading={busy === 'stage'}
            onClick={() => act('stage', { action: 'stage_from_alert', alert_id: alert.id, qty: Number(q) }, 'Requisition staged')}>
            Stage
          </Button>
          {alert.status === 'open' && (
            <Button size="sm" variant="ghost" disabled={Boolean(busy)} isLoading={busy === 'ack'}
              onClick={() => act('ack', { action: 'acknowledge_alert', alert_id: alert.id }, 'Acknowledged')}>
              Acknowledge
            </Button>
          )}
          <Link href={`/replenishment?alert=${alert.id}`} className="text-xs font-semibold text-[#14706B] px-1">Options</Link>
        </div>
      ) : null}
    </div>
  );
}
