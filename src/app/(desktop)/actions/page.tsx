'use client';

// /src/app/(desktop)/actions/page.tsx
// SmartStock — Operational Actions inbox.
//
// Live queue of open operational cases (operational_cases), joined with the
// store, the SmartStock inventory position and the material master. All reads
// and writes run as the signed-in user, so row-level security limits them to
// the user's tenant. Cases are raised by case-engine, confidence-engine and
// reconciliation (erp-reconciliation / reconciliation-engine).

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { FilterBar, FilterOption } from '@/components/ui/FilterBar';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Drawer } from '@/components/ui/Drawer';
import { ActionCard, ActionItem } from '@/components/domain/ActionCard';
import { InventoryConfidenceBar } from '@/components/domain/InventoryConfidenceBar';
import { EmptyState } from '@/components/ui/EmptyState';
import { ActionImpactModal, ActionImpactData } from '@/components/domain/ActionImpactModal';
import { SavedViewsSelector } from '@/components/domain/SavedViewsSelector';
import { UXTelemetry } from '@/lib/telemetry';
import {
  OPEN_CASE_STATUSES, MANAGER_ROLES, invokeFunction, createCountTask, assignCase, closeCase,
  formatDueIn, formatAgo,
} from '@/lib/operations';
import {
  Check, ClipboardList, Clock, User, Sparkles, AlertCircle, RefreshCw, X, Scale,
} from 'lucide-react';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CaseRow {
  id: string;
  case_type: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  status: string;
  location_id: string | null;
  material_id: string | null;
  sku: string | null;
  confidence: number | null;
  financial_exposure: number | null;
  detected_at: string;
  due_at: string | null;
  assigned_role: string | null;
  assigned_user: string | null;
  recommended_action: Record<string, any> | null;
  updated_at: string;
}

interface PositionRow {
  location_id: string;
  material_id: string;
  product_name: string | null;
  estimated_on_hand: number;
  sellable_qty: number;
  reserved_qty: number | null;
  in_transit_qty: number | null;
  erp_checkpoint_qty: number | null;
  confidence_score: number | null;
}

interface ExtendedActionItem extends ActionItem {
  raw: CaseRow;
  status: string;
  locationId: string | null;
  materialId: string | null;
  assignedTo: string;
  isAssignedToMe: boolean;
  needsMyApproval: boolean;
  priorityScore: number;
  priorityReasons: string[];
  lastUpdated: string;
  expectedQty: number | null;
  reservedQty: number | null;
  inTransitQty: number | null;
  unitPrice: number | null;
  varianceDelta: number | null;
}

interface TimelineEntry {
  at: string;
  title: string;
  detail?: string;
}

const CASE_TYPE_LABEL: Record<string, string> = {
  STOCKOUT_RISK: 'Stockout risk',
  INVENTORY_UNCERTAINTY: 'Low inventory confidence',
  SAP_VARIANCE: 'Difference with SAP',
  EXPIRY_RISK: 'Expiry risk',
  REPLENISHMENT_REQUIRED: 'Replenishment required',
  SHRINK_SUSPECTED: 'Shrink suspected',
  SAP_POST_FAILURE: 'SAP posting failed',
  POS_FEED_FAILURE: 'POS feed stalled',
};

const ACTION_LABEL: Record<string, string> = {
  CYCLE_COUNT_REQUIRED: 'Count the shelf to confirm stock',
  VERIFY_INVENTORY: 'Verify stock on the shelf',
  REPLENISH: 'Replenish from backroom or order',
  MARKDOWN: 'Apply a markdown',
  RETRY_SAP_POST: 'Investigate and retry the SAP posting',
  APPROVE_COUNT_ADJUSTMENT: 'Review the floor count and approve or reject the adjustment',
};

const SEVERITY_BASE: Record<string, number> = { CRITICAL: 70, HIGH: 50, MEDIUM: 30, LOW: 10 };

const humanize = (s: string) => s.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const num = (v: unknown): number | null => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const eur = (v: number) => `€${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

/** Transparent rule: severity, then urgency, then exposure. Capped at 100. */
function prioritize(c: CaseRow, exposure: number | null, now: number) {
  const reasons: string[] = [`${humanize(c.severity)} severity: ${CASE_TYPE_LABEL[c.case_type] ?? humanize(c.case_type)} (+${SEVERITY_BASE[c.severity] ?? 0})`];
  let score = SEVERITY_BASE[c.severity] ?? 0;
  if (c.due_at) {
    const hours = (new Date(c.due_at).getTime() - now) / 3600_000;
    if (hours < 0) { score += 20; reasons.push(`Overdue by ${formatDueIn(c.due_at, now)?.replace('overdue ', '')} (+20)`); }
    else if (hours < 4) { score += 10; reasons.push(`Due within 4 hours (+10)`); }
  }
  if (exposure != null && exposure >= 1000) { score += 10; reasons.push(`${eur(exposure)} at stake (+10)`); }
  else if (exposure != null && exposure >= 250) { score += 5; reasons.push(`${eur(exposure)} at stake (+5)`); }
  else if (exposure == null) reasons.push('Financial exposure unknown: no unit price from SAP');
  if (c.recommended_action?.reason) reasons.push(String(c.recommended_action.reason));
  return { score: Math.min(100, score), reasons };
}

export default function ActionsPage() {
  const { tenantId, userId, role, activeStoreId, availableStores } = useStoreContext();
  const { toast } = useToast();
  const [activeFilter, setActiveFilter] = useState('ALL');
  const [activeSavedView, setActiveSavedView] = useState('view-all');
  const [scope, setScope] = useState<'STORE' | 'ALL'>('STORE');
  const [actions, setActions] = useState<ExtendedActionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [pendingUpdates, setPendingUpdates] = useState(0);
  const [, setTick] = useState(0);

  const [selectedAction, setSelectedAction] = useState<ExtendedActionItem | null>(null);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [awaitingTaskId, setAwaitingTaskId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [isStaleDataDetected, setIsStaleDataDetected] = useState(false);
  const [closeMode, setCloseMode] = useState<'RESOLVED' | 'CANCELLED' | null>(null);
  const [closeNote, setCloseNote] = useState('');
  const [impactModalData, setImpactModalData] = useState<ActionImpactData | null>(null);
  const pendingApproval = useRef<{ caseId: string; taskId: string | null } | null>(null);
  // automation_controls.sap_post_count_differences: a missing row or a failed read counts as paused.
  const [sapCountPostingOn, setSapCountPostingOn] = useState(false);

  const isManager = MANAGER_ROLES.has(role);
  const storeFilter = scope === 'STORE' && activeStoreId && UUID_RE.test(activeStoreId) ? activeStoreId : null;
  const storeNames = useMemo(
    () => new Map(availableStores.map((s) => [s.store_id, s.store_name ?? s.store_id])),
    [availableStores],
  );

  const load = useCallback(async () => {
    if (!tenantId) {
      setActions([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      let q = supabase
        .from('operational_cases')
        .select('id, case_type, severity, status, location_id, material_id, sku, confidence, financial_exposure, detected_at, due_at, assigned_role, assigned_user, recommended_action, updated_at')
        .in('status', [...OPEN_CASE_STATUSES])
        .order('detected_at', { ascending: false })
        .limit(500);
      if (storeFilter) q = q.eq('location_id', storeFilter);
      const { data: cases, error } = await q;
      if (error) throw error;
      const rows = (cases ?? []) as CaseRow[];

      const materialIds = Array.from(new Set(rows.map((c) => c.material_id).filter(Boolean))) as string[];
      const locationIds = Array.from(new Set(rows.map((c) => c.location_id).filter(Boolean))) as string[];

      const positions = new Map<string, PositionRow>();
      const materials = new Map<string, { description: string | null; category_l1: string | null; standard_price: number | null }>();
      const stores = new Map<string, string>();
      for (let i = 0; i < materialIds.length; i += 200) {
        const ids = materialIds.slice(i, i + 200);
        const [posRes, matRes] = await Promise.all([
          supabase
            .from('inventory_position')
            .select('location_id, material_id, product_name, estimated_on_hand, sellable_qty, reserved_qty, in_transit_qty, erp_checkpoint_qty, confidence_score')
            .in('material_id', ids)
            .in('location_id', locationIds.length ? locationIds : ['00000000-0000-0000-0000-000000000000']),
          supabase.from('material_master').select('id, description, category_l1, standard_price').in('id', ids),
        ]);
        if (posRes.error) throw posRes.error;
        for (const p of (posRes.data ?? []) as PositionRow[]) positions.set(`${p.location_id}:${p.material_id}`, p);
        // material_master may be empty before the first SAP sync; not fatal.
        for (const m of matRes.data ?? []) materials.set(m.id, m);
      }
      if (locationIds.length) {
        const { data: storeRows } = await supabase.from('stores').select('id, name').in('id', locationIds);
        for (const s of storeRows ?? []) stores.set(s.id, s.name);
      }

      const now = Date.now();
      const mapped = rows.map((c): ExtendedActionItem => {
        const pos = c.location_id && c.material_id ? positions.get(`${c.location_id}:${c.material_id}`) : undefined;
        const mat = c.material_id ? materials.get(c.material_id) : undefined;
        const ra = c.recommended_action ?? {};
        const exposure = num(c.financial_exposure) && num(c.financial_exposure)! > 0 ? num(c.financial_exposure) : null;
        const { score, reasons } = prioritize(c, exposure, now);
        const assignedToMe = Boolean(userId && c.assigned_user === userId);
        return {
          raw: c,
          id: c.id,
          status: c.status,
          locationId: c.location_id,
          materialId: c.material_id,
          sku: c.sku ?? '—',
          productName: pos?.product_name ?? mat?.description ?? ra.product_name ?? c.sku ?? 'Unknown item',
          category: mat?.category_l1 ?? '',
          storeName: (c.location_id && (stores.get(c.location_id) ?? storeNames.get(c.location_id))) || 'Unknown store',
          caseType: c.case_type,
          severity: c.severity,
          exposure,
          dueIn: formatDueIn(c.due_at, now),
          confidence: num(pos?.confidence_score) ?? num(c.confidence),
          sellableQty: num(pos?.sellable_qty),
          sapQty: num(ra.sap_quantity) ?? num(pos?.erp_checkpoint_qty),
          expectedQty: num(pos?.estimated_on_hand) ?? num(ra.expected_quantity),
          reservedQty: num(pos?.reserved_qty),
          inTransitQty: num(pos?.in_transit_qty),
          unitPrice: num(ra.unit_price) ?? num(mat?.standard_price),
          varianceDelta: num(ra.variance_delta) ?? num(ra.unexplained_units),
          recommendedAction: ACTION_LABEL[ra.action] ?? (ra.action ? humanize(String(ra.action)) : 'Review the case'),
          recommendationReason: ra.reason ?? CASE_TYPE_LABEL[c.case_type] ?? humanize(c.case_type),
          assignedTo: assignedToMe ? 'You' : c.assigned_user ? 'Another user' : `Unassigned${c.assigned_role ? ` (${humanize(c.assigned_role)} queue)` : ''}`,
          isAssignedToMe: assignedToMe,
          needsMyApproval: isManager && c.status === 'AWAITING_APPROVAL',
          priorityScore: score,
          priorityReasons: reasons,
          lastUpdated: formatAgo(c.updated_at, now),
        };
      });
      mapped.sort((a, b) => b.priorityScore - a.priorityScore);
      setActions(mapped);
      setLoadedAt(now);
      setPendingUpdates(0);
    } catch (err) {
      setLoadError((err as Error).message);
      setActions([]);
    } finally {
      setLoading(false);
    }
  }, [tenantId, storeFilter, userId, isManager, storeNames]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!tenantId) return;
    let cancelled = false;
    supabase
      .from('automation_controls')
      .select('is_paused')
      .eq('control_key', 'sap_post_count_differences')
      .maybeSingle()
      .then(({ data, error }) => {
        if (!cancelled) setSapCountPostingOn(!error && data != null && data.is_paused === false);
      });
    return () => { cancelled = true; };
  }, [tenantId]);

  // New or changed cases are announced, not pushed into the list under the
  // user's cursor.
  useEffect(() => {
    if (!tenantId) return;
    const channel = supabase
      .channel('actions-inbox-cases')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'operational_cases' }, () =>
        setPendingUpdates((n) => n + 1),
      )
      .subscribe();
    const timer = setInterval(() => setTick((t) => t + 1), 15_000);
    return () => {
      supabase.removeChannel(channel);
      clearInterval(timer);
    };
  }, [tenantId]);

  const loadDetails = useCallback(async (action: ExtendedActionItem) => {
    setTimeline([]);
    setOpenTaskId(null);
    setAwaitingTaskId(null);
    const [tasksRes, recRes] = await Promise.all([
      supabase
        .from('workflow_tasks')
        .select('id, task_type, status, created_at, resolved_at, approved_at, worker_result')
        .eq('operational_case_id', action.id)
        .order('created_at', { ascending: true }),
      supabase
        .from('inventory_reconciliations')
        .select('created_at, expected_qty, sap_qty, unexplained_variance, status')
        .eq('operational_case_id', action.id)
        .order('created_at', { ascending: true })
        .limit(20),
    ]);
    const entries: TimelineEntry[] = [
      { at: action.raw.detected_at, title: `Case opened: ${CASE_TYPE_LABEL[action.caseType] ?? humanize(action.caseType)}`, detail: action.recommendationReason },
    ];
    for (const r of recRes.data ?? []) {
      entries.push({
        at: r.created_at,
        title: `SAP comparison: ${humanize(r.status)}`,
        detail: `SmartStock ${Number(r.expected_qty)} · SAP ${Number(r.sap_qty)} · unexplained ${Number(r.unexplained_variance)}`,
      });
    }
    for (const t of tasksRes.data ?? []) {
      entries.push({ at: t.created_at, title: `${humanize(t.task_type)} task created`, detail: `Status: ${humanize(t.status)}` });
      if (t.worker_result?.counted_qty != null) {
        entries.push({ at: t.resolved_at ?? t.created_at, title: 'Count submitted', detail: `Counted ${t.worker_result.counted_qty}` });
      }
      if (t.approved_at) entries.push({ at: t.approved_at, title: 'Count approved' });
      if (['OPEN', 'ASSIGNED', 'IN_PROGRESS'].includes(t.status)) setOpenTaskId(t.id);
      if (t.status === 'AWAITING_APPROVAL') setAwaitingTaskId(t.id);
    }
    if (action.raw.assigned_user) {
      entries.push({ at: action.raw.updated_at, title: `Assigned to ${action.isAssignedToMe ? 'you' : 'another user'}` });
    }
    entries.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    setTimeline(entries);
  }, []);

  const handleReviewAction = (action: ExtendedActionItem) => {
    setSelectedAction(action);
    setIsStaleDataDetected(false);
    setCloseMode(null);
    setCloseNote('');
    loadDetails(action);
    UXTelemetry.track('action_opened', { sku: action.sku, caseId: action.id });
  };

  /** True when the case changed since the list was loaded (another user or a job). */
  const caseChangedSinceLoad = async (action: ExtendedActionItem) => {
    const { data } = await supabase
      .from('operational_cases')
      .select('updated_at, status')
      .eq('id', action.id)
      .maybeSingle();
    if (!data || data.updated_at !== action.raw.updated_at || data.status !== action.status) {
      setIsStaleDataDetected(true);
      UXTelemetry.track('stale_action_blocked', { sku: action.sku, caseId: action.id });
      return true;
    }
    return false;
  };

  const finish = async (title: string, description?: string) => {
    toast({ type: 'success', title, description });
    setSelectedAction(null);
    await load();
  };

  const handleCreateCountTask = async (action: ExtendedActionItem) => {
    if (!tenantId || !action.locationId) return;
    setBusy('count');
    const { error, existing } = await createCountTask({
      tenantId,
      caseId: action.id,
      locationId: action.locationId,
      materialId: action.materialId,
      sku: action.sku,
      productName: action.productName,
      // Shown to floor staff: no quantities, so the count stays blind.
      reason: `Confirm the shelf quantity (${CASE_TYPE_LABEL[action.caseType] ?? humanize(action.caseType)})`,
      expectedQty: action.expectedQty,
      sapQty: action.sapQty,
      dueInHours: action.severity === 'CRITICAL' || action.severity === 'HIGH' ? 4 : 24,
    });
    setBusy(null);
    if (error) {
      toast({ type: 'error', title: 'Count task not created', description: error });
      return;
    }
    UXTelemetry.track('count_assigned', { caseId: action.id });
    await finish(existing ? 'A count task is already open' : 'Count task created', 'Floor staff will see it in their task list.');
  };

  const handleAssignToMe = async (action: ExtendedActionItem) => {
    if (!userId) return;
    setBusy('assign');
    if (await caseChangedSinceLoad(action)) { setBusy(null); return; }
    const { error } = await assignCase(action.id, userId, action.status);
    setBusy(null);
    if (error) toast({ type: 'error', title: 'Could not assign the case', description: error });
    else await finish('Assigned to you');
  };

  const handleClose = async (action: ExtendedActionItem) => {
    if (!closeMode || closeNote.trim().length < 3) return;
    setBusy('close');
    if (await caseChangedSinceLoad(action)) { setBusy(null); return; }
    const { error } = await closeCase(action.id, closeMode, userId, closeNote.trim());
    setBusy(null);
    if (error) toast({ type: 'error', title: 'Could not close the case', description: error });
    else await finish(closeMode === 'RESOLVED' ? 'Case resolved' : 'Case dismissed', 'No inventory quantity was changed.');
  };

  /** Opens the impact check for an adjustment that count-approval-handler will apply. */
  const handleAdjust = async (action: ExtendedActionItem, taskId: string | null) => {
    if (await caseChangedSinceLoad(action)) return;
    const delta = action.varianceDelta ?? 0;
    // The figure the difference was measured against (at count or comparison time).
    const ra = action.raw.recommended_action ?? {};
    const current = num(ra.expected_at_count) ?? num(ra.expected_quantity) ?? action.expectedQty ?? 0;
    pendingApproval.current = { caseId: action.id, taskId };
    setImpactModalData({
      title: action.caseType === 'SAP_VARIANCE' && !taskId ? 'Accept the SAP quantity' : 'Approve count adjustment',
      sku: action.sku,
      productName: action.productName,
      storeName: action.storeName,
      currentSystemQty: current,
      newTargetQty: Math.round((current + delta) * 10000) / 10000,
      deltaQty: delta,
      unitValue: action.unitPrice,
      totalFinancialImpact: action.unitPrice != null ? Math.round(Math.abs(delta) * action.unitPrice * 100) / 100 : null,
      targetLabel: action.caseType === 'SAP_VARIANCE' && !taskId ? 'Target quantity (SAP)' : 'Target quantity (count)',
      reason: action.recommendationReason,
      erpActionType: 'INVENTORY_ADJUSTMENT',
      notice: ra.counted_qty == null
        ? 'This corrects the stock record in SmartStock and closes the case. SAP already holds this quantity, so nothing is posted to SAP.'
        : sapCountPostingOn
          ? 'This corrects the stock record in SmartStock, closes the case, and the difference will be posted to SAP as a physical inventory document.'
          : 'This corrects the stock record in SmartStock and closes the case. SAP posting is paused by an administrator, so SAP is not updated.',
      confirmLabel: 'Apply adjustment',
    });
  };

  const confirmAdjustment = async () => {
    const pending = pendingApproval.current;
    if (!pending) return;
    const { data, error } = await invokeFunction('count-approval-handler', {
      case_id: pending.caseId,
      task_id: pending.taskId,
      approved: true,
    });
    if (error) {
      toast({ type: 'error', title: 'Adjustment not applied', description: error });
      return;
    }
    UXTelemetry.track('action_approved', { caseId: pending.caseId });
    setImpactModalData(null);
    const sap = data?.sap_posting as { status?: string; message?: string } | undefined;
    const changed = `SmartStock stock changed by ${data?.variance_applied ?? 0} units.`;
    if (sap?.status === 'error' || sap?.status === 'not_queued') {
      // The adjustment is recorded; say clearly that SAP was not updated.
      toast({ type: 'warning', title: 'SAP was not updated', description: `${sap.message ?? 'The difference could not be queued for SAP.'} Post it in SAP manually or ask an administrator.` });
    }
    const sapNote =
      sap?.status === 'queued' || sap?.status === 'already_queued' ? ' The difference is queued for posting to SAP.'
      : sap?.status === 'paused' ? ' SAP posting is paused by an administrator, so SAP was not updated.'
      : '';
    await finish('Adjustment applied', changed + sapNote);
  };

  const handleReject = async (action: ExtendedActionItem, taskId: string | null) => {
    setBusy('reject');
    const { error } = await invokeFunction('count-approval-handler', {
      case_id: action.id,
      task_id: taskId,
      approved: false,
      rejection_reason: 'Rejected by manager in the Actions inbox',
    });
    setBusy(null);
    if (error) toast({ type: 'error', title: 'Could not reject', description: error });
    else {
      UXTelemetry.track('action_rejected', { caseId: action.id });
      await finish('Count adjustment rejected', 'No inventory quantity was changed.');
    }
  };

  const counts = useMemo(() => ({
    mine: actions.filter((a) => a.isAssignedToMe).length,
    approval: actions.filter((a) => a.needsMyApproval).length,
    unassigned: actions.filter((a) => !a.raw.assigned_user).length,
    critical: actions.filter((a) => a.severity === 'CRITICAL').length,
  }), [actions]);

  const filterOptions: FilterOption[] = [
    { id: 'ALL', label: 'All Actions', count: actions.length },
    { id: 'MY_WORK', label: 'My Work', count: counts.mine },
    { id: 'APPROVAL', label: 'Needs My Approval', count: counts.approval },
    { id: 'UNASSIGNED', label: 'Unassigned', count: counts.unassigned },
    { id: 'CRITICAL', label: 'Critical Only', count: counts.critical },
  ];

  const filteredActions = useMemo(() => actions.filter((a) => {
    switch (activeFilter) {
      case 'MY_WORK': return a.isAssignedToMe;
      case 'APPROVAL': return a.needsMyApproval;
      case 'UNASSIGNED': return !a.raw.assigned_user;
      case 'CRITICAL': return a.severity === 'CRITICAL';
      case 'UNCERTAINTY': return a.caseType === 'INVENTORY_UNCERTAINTY' || a.caseType === 'SAP_VARIANCE' || (a.confidence != null && a.confidence < 70);
      case 'EXPIRY': return a.caseType === 'EXPIRY_RISK';
      case 'INTEGRATION': return a.caseType === 'POS_FEED_FAILURE' || a.caseType === 'SAP_POST_FAILURE';
      default: return true;
    }
  }), [actions, activeFilter]);

  const sel = selectedAction;
  const canAcceptSap = Boolean(sel && isManager && sel.caseType === 'SAP_VARIANCE' && sel.varianceDelta && sel.status !== 'AWAITING_APPROVAL');
  const canApproveCount = Boolean(sel && isManager && sel.status === 'AWAITING_APPROVAL');
  const activeStoreName = activeStoreId ? storeNames.get(activeStoreId) ?? activeStoreId : null;

  return (
    <div className="space-y-6">
      {/* ── HEADER & SAVED VIEWS ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-[#E4E7EC] pb-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold text-[#101828] tracking-tight">Operational Actions</h1>
            {loadedAt && (
              <span className="text-[11px] font-mono text-[#667085]">Updated {formatAgo(new Date(loadedAt).toISOString())}</span>
            )}
          </div>
          <p className="text-xs text-[#475467] mt-0.5">
            Prioritized exception queue · {scope === 'STORE' && activeStoreName ? activeStoreName : 'All stores'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex rounded-[6px] border border-[#D0D5DD] overflow-hidden text-xs">
            {(['STORE', 'ALL'] as const).map((s) => (
              <button
                key={s}
                onClick={() => setScope(s)}
                className={`px-2.5 py-1.5 ${scope === s ? 'bg-[#F2F4F7] font-semibold text-[#101828]' : 'bg-white text-[#475467]'}`}
              >
                {s === 'STORE' ? 'This store' : 'All stores'}
              </button>
            ))}
          </div>
          <Button variant="ghost" size="sm" onClick={load} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>
            Refresh
          </Button>
          <SavedViewsSelector
            activeViewId={activeSavedView}
            onSelectView={(v) => {
              setActiveSavedView(v.id);
              setActiveFilter(v.filterKey);
            }}
          />
        </div>
      </div>

      {/* ── NON-DISRUPTIVE LIVE UPDATE BANNER ── */}
      {pendingUpdates > 0 && (
        <div className="p-3 bg-[#EFF8FF] border border-[#B2DDFF] rounded-[6px] flex items-center justify-between text-xs text-[#175CD3]">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#1570EF]" />
            <span><strong>{pendingUpdates} case update{pendingUpdates === 1 ? '' : 's'}</strong> since this list was loaded.</span>
          </div>
          <Button variant="outline" size="sm" onClick={load}>
            Refresh View
          </Button>
        </div>
      )}

      {/* ── WORK QUEUE FILTER BAR ── */}
      <FilterBar options={filterOptions} activeId={activeFilter} onChange={setActiveFilter} />

      {/* ── ACTION LIST ── */}
      <div className="space-y-2.5">
        {!tenantId ? (
          <EmptyState
            title="Your account is not assigned to a tenant"
            description="Ask an administrator to assign your tenant and role, then sign out and back in."
          />
        ) : loading ? (
          <p className="text-xs text-[#667085] py-6 text-center">Loading open cases…</p>
        ) : loadError ? (
          <EmptyState
            title="Could not load the action queue"
            description={loadError}
            actionLabel="Try again"
            onAction={load}
          />
        ) : filteredActions.length === 0 ? (
          <EmptyState
            title="Zero Actions in this Queue"
            description={actions.length === 0
              ? 'No open cases. Cases appear here when the case engine, confidence engine or an SAP comparison finds an exception.'
              : 'No open cases match the active work filter.'}
            isSuccess={true}
          />
        ) : (
          filteredActions.map((action) => (
            <ActionCard key={action.id} action={action} onReview={() => handleReviewAction(action)} />
          ))
        )}
      </div>

      {/* ── ACTION DETAIL DRAWER ── */}
      {sel && (
        <Drawer
          isOpen={Boolean(sel)}
          onClose={() => setSelectedAction(null)}
          title={sel.productName}
          subtitle={`SKU: ${sel.sku} · ${sel.storeName}`}
          badge={
            <Badge status={sel.severity === 'CRITICAL' ? 'critical' : 'degraded'} size="sm">
              {sel.severity}
            </Badge>
          }
          footer={
            <div className="flex flex-wrap justify-end gap-2 w-full">
              {closeMode ? (
                <>
                  <Button variant="secondary" size="sm" onClick={() => setCloseMode(null)}>Back</Button>
                  <Button
                    variant={closeMode === 'CANCELLED' ? 'danger' : 'primary'}
                    size="sm"
                    disabled={closeNote.trim().length < 3 || isStaleDataDetected}
                    isLoading={busy === 'close'}
                    onClick={() => handleClose(sel)}
                  >
                    {closeMode === 'RESOLVED' ? 'Mark resolved' : 'Dismiss case'}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="ghost" size="sm" onClick={() => setCloseMode('CANCELLED')} leftIcon={<X className="w-4 h-4" />}>
                    Dismiss
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setCloseMode('RESOLVED')}>
                    Resolve
                  </Button>
                  {!sel.isAssignedToMe && userId && (
                    <Button variant="secondary" size="sm" isLoading={busy === 'assign'} disabled={isStaleDataDetected} onClick={() => handleAssignToMe(sel)} leftIcon={<User className="w-4 h-4" />}>
                      Assign to me
                    </Button>
                  )}
                  {canApproveCount ? (
                    <>
                      <Button variant="danger" size="sm" isLoading={busy === 'reject'} disabled={isStaleDataDetected} onClick={() => handleReject(sel, awaitingTaskId)}>
                        Reject count
                      </Button>
                      <Button variant="primary" size="sm" disabled={isStaleDataDetected} onClick={() => handleAdjust(sel, awaitingTaskId)} leftIcon={<Check className="w-4 h-4" />}>
                        Approve count
                      </Button>
                    </>
                  ) : (
                    <>
                      {canAcceptSap && (
                        <Button variant="secondary" size="sm" disabled={isStaleDataDetected} onClick={() => handleAdjust(sel, null)} leftIcon={<Scale className="w-4 h-4" />}>
                          Accept SAP quantity
                        </Button>
                      )}
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={!sel.locationId || Boolean(openTaskId) || isStaleDataDetected}
                        isLoading={busy === 'count'}
                        onClick={() => handleCreateCountTask(sel)}
                        leftIcon={<ClipboardList className="w-4 h-4" />}
                      >
                        {openTaskId ? 'Count task open' : 'Create count task'}
                      </Button>
                    </>
                  )}
                </>
              )}
            </div>
          }
        >
          <div className="space-y-6">
            {/* ── STALE DATA WARNING ── */}
            {isStaleDataDetected && (
              <div className="p-4 rounded-[6px] bg-[#FEF3F2] border border-[#FECDCA] space-y-2 text-xs text-[#B42318]">
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <AlertCircle className="w-4 h-4 text-[#D92D20]" />
                  <span>This case changed while you were reviewing it</span>
                </div>
                <p>Another user or a background job updated it. Reload to see the current state before acting.</p>
                <Button variant="outline" size="sm" onClick={async () => { setSelectedAction(null); await load(); }}>
                  Reload queue
                </Button>
              </div>
            )}

            {closeMode && (
              <div className="space-y-2 text-xs">
                <label className="font-semibold text-[#101828] block">
                  {closeMode === 'RESOLVED' ? 'How was this resolved?' : 'Why is this not a real exception?'}
                </label>
                <textarea
                  value={closeNote}
                  onChange={(e) => setCloseNote(e.target.value)}
                  rows={3}
                  className="w-full rounded-[6px] border border-[#D0D5DD] p-2 text-xs"
                  placeholder="Required. Stored with the case."
                />
                <p className="text-[#667085]">Closing a case does not change any stock quantity.</p>
              </div>
            )}

            {/* ── PRIORITIZATION RATIONALE ── */}
            <div className="p-4 rounded-[6px] bg-[#F9FAFB] border border-[#EAECF0] space-y-2.5">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-[#101828]">Why this priority?</h4>
                <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-[#FEF3F2] text-[#D92D20]">
                  Score {sel.priorityScore} / 100
                </span>
              </div>
              <ul className="space-y-1.5 text-xs text-[#475467]">
                {sel.priorityReasons.map((reason, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="text-[#14706B] font-bold">•</span>
                    <span>{reason}</span>
                  </li>
                ))}
              </ul>
            </div>

            {/* ── OWNERSHIP ── */}
            <div className="p-3 bg-white rounded-[6px] border border-[#EAECF0] flex items-center justify-between text-xs font-mono">
              <div className="flex items-center gap-2 font-sans">
                <User className="w-3.5 h-3.5 text-[#667085]" />
                <span>Assigned: <strong className="text-[#101828]">{sel.assignedTo}</strong> · {humanize(sel.status)}</span>
              </div>
              <div className="flex items-center gap-1 text-[#667085]">
                <Clock className="w-3.5 h-3.5" />
                <span>Due: <strong className="text-[#D92D20]">{sel.dueIn ?? 'no due date'}</strong></span>
              </div>
            </div>

            {/* ── POSITION ── */}
            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase text-[#667085]">Inventory position</h4>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                {[
                  ['SmartStock on hand', sel.expectedQty],
                  ['Sellable', sel.sellableQty],
                  ['SAP recorded', sel.sapQty],
                  ['In transit', sel.inTransitQty],
                ].map(([label, value]) => (
                  <div key={label as string} className="p-2.5 rounded-[6px] border border-[#EAECF0] bg-white">
                    <span className="text-[10px] text-[#667085] block">{label}</span>
                    <span className="font-mono font-semibold text-[#101828]">{value == null ? '—' : String(value)}</span>
                  </div>
                ))}
              </div>
              {sel.unitPrice == null && (
                <p className="text-[11px] text-[#667085]">No unit price from SAP for this material; values are not estimated.</p>
              )}
            </div>

            {/* ── RECOMMENDATION ── */}
            <div className="space-y-2 p-4 rounded-[6px] bg-[#E8F4F3] border border-[#14706B]/20">
              <h4 className="text-xs font-semibold text-[#14706B] uppercase tracking-wider">Recommended action</h4>
              <p className="text-sm font-semibold text-[#101828]">{sel.recommendedAction}</p>
              <p className="text-xs text-[#475467]">{sel.recommendationReason}</p>
              {canAcceptSap && (
                <p className="text-[11px] text-[#475467]">
                  If you trust SAP for this item, “Accept SAP quantity” sets SmartStock to the SAP figure without a count.
                </p>
              )}
            </div>

            {sel.confidence != null && (
              <div className="p-4 rounded-[6px] border border-[#EAECF0] bg-white">
                <InventoryConfidenceBar score={Math.round(sel.confidence)} />
              </div>
            )}

            {/* ── CASE TIMELINE ── */}
            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase text-[#667085]">Case history</h4>
              {timeline.length === 0 ? (
                <p className="text-xs text-[#667085]">Loading…</p>
              ) : (
                <ol className="border-l border-[#EAECF0] ml-1.5 space-y-3">
                  {timeline.map((e, i) => (
                    <li key={i} className="pl-4 relative text-xs">
                      <span className="absolute -left-[5px] top-1 w-2.5 h-2.5 rounded-full bg-[#14706B]" />
                      <p className="font-semibold text-[#101828]">{e.title}</p>
                      {e.detail && <p className="text-[#475467]">{e.detail}</p>}
                      <p className="text-[10px] font-mono text-[#98A2B3]">{new Date(e.at).toLocaleString()}</p>
                    </li>
                  ))}
                </ol>
              )}
              <p className="text-[10px] font-mono text-[#98A2B3]">Case {sel.id}</p>
            </div>
          </div>
        </Drawer>
      )}

      {/* ── ADJUSTMENT SAFEGUARD MODAL ── */}
      {impactModalData && (
        <ActionImpactModal
          isOpen={Boolean(impactModalData)}
          onClose={() => setImpactModalData(null)}
          impactData={impactModalData}
          onConfirm={confirmAdjustment}
        />
      )}
    </div>
  );
}
