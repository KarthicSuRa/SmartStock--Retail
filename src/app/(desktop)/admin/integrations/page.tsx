'use client';

// /src/app/(desktop)/admin/integrations/page.tsx
// SmartStock LiveRetail V2 — Enterprise Integration Control Tower
//
// All numbers shown here come from Supabase tables that actually exist in
// supabase/migrations. Where no table persists a signal (adapter latency,
// browser-side IndexedDB queue state), the UI says so explicitly instead of
// inventing a plausible-looking value. See docs/SAP_INTEGRATION_ARCHITECTURE.md §14 item 15.

import React, { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Database, RefreshCw, Server, Settings2, ShieldCheck, Zap } from 'lucide-react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';

type Tone = 'good' | 'warn' | 'bad' | 'neutral';

interface ErpConfiguration {
  id: string;
  erp_name: string;
  erp_type: string;
  connection_status: string;
  last_health_check_at: string | null;
  last_sync_at: string | null;
  last_error_message: string | null;
}

interface PosFeedHealth {
  id: string;
  health_status: string;
  last_event_at: string | null;
  last_reconciled_at: string | null;
  sequence_gap_count: number | null;
  events_today: number | null;
  feed_confidence: number | null;
}

interface OutboxCounts {
  pending: number;
  retrying: number;
  outcomeUnknown: number;
  deadLetter: number;
}

interface SapFormState {
  erp_name: string;
  erp_type: 'sap_s4hana' | 'sap_ecc';
  base_url: string;
  token_url: string;
  cloud_connector_url: string;
  client_id: string;
  scope: string;
  secret_mode: 'env' | 'inline';
  client_secret_env: string;
  client_secret: string;
  has_inline_secret: boolean;
  company_code: string;
  purchasing_org: string;
  purchasing_group: string;
  system_time_zone: string;
  connection_status: 'active' | 'inactive';
}

const INITIAL_SAP_FORM: SapFormState = {
  erp_name: 'SAP S/4HANA Production',
  erp_type: 'sap_s4hana',
  base_url: '',
  token_url: '',
  cloud_connector_url: '',
  client_id: '',
  scope: '',
  secret_mode: 'env',
  client_secret_env: 'SAP_CLIENT_SECRET',
  client_secret: '',
  has_inline_secret: false,
  company_code: '',
  purchasing_org: '',
  purchasing_group: '',
  system_time_zone: 'Europe/Amsterdam',
  connection_status: 'active',
};

const ERP_COLUMNS =
  'id, erp_name, erp_type, connection_status, last_health_check_at, last_sync_at, last_error_message';
const POS_HEALTH_COLUMNS =
  'id, health_status, last_event_at, last_reconciled_at, sequence_gap_count, events_today, feed_confidence';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function formatUtc(value: string | null | undefined, emptyLabel = 'Not yet probed'): string {
  if (!value) return emptyLabel;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return emptyLabel;
  const stamp = date.toLocaleString('en-GB', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `${stamp} UTC`;
}

function relativeTime(value: string | null | undefined): string {
  if (!value) return 'never';
  const target = new Date(value).getTime();
  if (Number.isNaN(target)) return 'unknown';
  const seconds = Math.max(0, Math.floor((Date.now() - target) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function sapStatus(connectionStatus: string | undefined): { label: string; tone: Tone } {
  switch (connectionStatus) {
    case 'active':
      return { label: 'ACTIVE', tone: 'good' };
    case 'error':
      return { label: 'ERROR', tone: 'bad' };
    case 'inactive':
      return { label: 'INACTIVE', tone: 'neutral' };
    default:
      return { label: 'NOT CONFIGURED', tone: 'neutral' };
  }
}

function posStatus(healthStatus: string | undefined): { label: string; tone: Tone } {
  switch (healthStatus) {
    case 'HEALTHY':
      return { label: 'STREAMING', tone: 'good' };
    case 'DEGRADED':
      return { label: 'DEGRADED', tone: 'warn' };
    case 'STALE':
      return { label: 'STALE', tone: 'warn' };
    case 'FAILED':
      return { label: 'FAILED', tone: 'bad' };
    default:
      return { label: 'NO TELEMETRY', tone: 'neutral' };
  }
}

function StatusBadge({ label, tone, live = false }: { label: string; tone: Tone; live?: boolean }) {
  const tones: Record<Tone, { wrap: string; dot: string }> = {
    good: {
      wrap: 'text-emerald-700 bg-emerald-50 border-emerald-200',
      dot: 'bg-emerald-500',
    },
    warn: {
      wrap: 'text-amber-700 bg-amber-50 border-amber-200',
      dot: 'bg-amber-500',
    },
    bad: {
      wrap: 'text-rose-700 bg-rose-50 border-rose-200',
      dot: 'bg-rose-500',
    },
    neutral: {
      wrap: 'text-slate-600 bg-slate-50 border-slate-200',
      dot: 'bg-slate-400',
    },
  };
  const t = tones[tone];
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded border ${t.wrap}`}
      title={live ? 'Derived from the latest persisted health signal' : 'No persisted health signal'}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${t.dot} ${live && tone === 'good' ? 'animate-ping' : ''}`} />
      {label}
    </span>
  );
}

// Static generation: Next serves /admin/integrations from the static cache
// instead of re-rendering per request — the first few seconds of the hillclimb.
export const dynamic = 'force-static'

export default function IntegrationControlTowerPage() {
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tenantScoped, setTenantScoped] = useState(false);
  const [erpConfig, setErpConfig] = useState<ErpConfiguration | null>(null);
  const [posFeeds, setPosFeeds] = useState<PosFeedHealth[]>([]);
  const [outbox, setOutbox] = useState<OutboxCounts | null>(null);
  const [showSapForm, setShowSapForm] = useState(false);
  const [sapForm, setSapForm] = useState<SapFormState>(INITIAL_SAP_FORM);
  const [sapLoading, setSapLoading] = useState(false);
  const [sapSaving, setSapSaving] = useState(false);
  const [sapTesting, setSapTesting] = useState(false);
  const [sapMessage, setSapMessage] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null);

  const loadTelemetry = useCallback(async () => {
    setLoading(true);
    setProbing(true);
    setError(null);

    try {
      // Resolve a tenant only when the signed-in user actually carries one.
      // A non-UUID or missing claim is never used to filter UUID columns.
      let tenantId: string | null = null;
      try {
        const { data } = await supabase.auth.getUser();
        const user = data?.user;
        const claims = user?.app_metadata?.live_retail_claims as { tenant_id?: string } | undefined;
        const candidate =
          claims?.tenant_id ??
          (user?.app_metadata?.tenant_id as string | undefined);
        if (candidate && UUID_PATTERN.test(candidate)) tenantId = candidate;
      } catch {
        // Anonymous / expired session: fall back to an unscoped read below.
      }
      setTenantScoped(Boolean(tenantId));

      const problems: string[] = [];

      // --- SAP ERP: authoritative signal is erp_configurations (§14.15). ---
      let erpQuery = supabase.from('erp_configurations').select(ERP_COLUMNS);
      if (tenantId) erpQuery = erpQuery.eq('tenant_id', tenantId);
      const erpRes = await erpQuery
        .order('connection_status', { ascending: true }) // 'active' sorts first
        .order('created_at', { ascending: false })
        .limit(1);
      if (erpRes.error) {
        problems.push(`SAP configuration: ${erpRes.error.message}`);
        setErpConfig(null);
      } else {
        setErpConfig((erpRes.data?.[0] as ErpConfiguration) ?? null);
      }

      // --- POS feed telemetry (real table: migration 55). ---
      let posQuery = supabase.from('pos_feed_health').select(POS_HEALTH_COLUMNS);
      if (tenantId) posQuery = posQuery.eq('tenant_id', tenantId);
      const posRes = await posQuery.order('updated_at', { ascending: false });
      if (posRes.error) {
        problems.push(`POS feed health: ${posRes.error.message}`);
        setPosFeeds([]);
      } else {
        setPosFeeds((posRes.data ?? []) as PosFeedHealth[]);
      }

      // --- Durable outbox counts (real table: migration 35). ---
      const countOutbox = async (status: string) => {
        let q = supabase
          .from('integration_outbox')
          .select('id', { count: 'exact', head: true })
          .eq('status', status);
        if (tenantId) q = q.eq('tenant_id', tenantId);
        return q;
      };
      const [pending, retrying, outcomeUnknown, deadLetter] = await Promise.all([
        countOutbox('PENDING'),
        countOutbox('RETRYING'),
        countOutbox('OUTCOME_UNKNOWN'),
        countOutbox('DEAD_LETTER'),
      ]);
      const outboxErrors = [pending, retrying, outcomeUnknown, deadLetter]
        .filter((r) => r.error)
        .map((r) => r.error!.message);
      if (outboxErrors.length) {
        problems.push(`Integration outbox: ${outboxErrors.join('; ')}`);
        setOutbox(null);
      } else {
        setOutbox({
          pending: pending.count ?? 0,
          retrying: retrying.count ?? 0,
          outcomeUnknown: outcomeUnknown.count ?? 0,
          deadLetter: deadLetter.count ?? 0,
        });
      }

      if (problems.length) setError(problems.join(' • '));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to probe integration telemetry.');
    } finally {
      setLoading(false);
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void loadTelemetry();
  }, [loadTelemetry]);

  const openSapForm = async () => {
    const next = !showSapForm;
    setShowSapForm(next);
    setSapMessage(null);
    if (!next) return;

    setSapLoading(true);
    try {
      const { data, error: fnError } = await supabase.functions.invoke('erp-config', {
        body: { action: 'get' },
      });
      if (fnError) throw new Error(fnError.message);
      if (data?.error) throw new Error(data.error);
      const cfg = data?.config;
      if (cfg) {
        const hasInline = Boolean(cfg.auth_config?.has_inline_secret);
        setSapForm({
          erp_name: cfg.erp_name ?? 'SAP S/4HANA Production',
          erp_type: cfg.erp_type === 'sap_ecc' ? 'sap_ecc' : 'sap_s4hana',
          base_url: cfg.base_url ?? '',
          token_url: cfg.auth_config?.token_url ?? '',
          cloud_connector_url: cfg.auth_config?.cloud_connector_url ?? '',
          client_id: cfg.auth_config?.client_id ?? '',
          scope: cfg.auth_config?.scope ?? '',
          secret_mode: hasInline && !cfg.auth_config?.client_secret_env ? 'inline' : 'env',
          client_secret_env: cfg.auth_config?.client_secret_env || 'SAP_CLIENT_SECRET',
          client_secret: '',
          has_inline_secret: hasInline,
          company_code: cfg.company_code ?? '',
          purchasing_org: cfg.purchasing_org ?? '',
          purchasing_group: cfg.purchasing_group ?? '',
          system_time_zone: cfg.system_time_zone ?? 'Europe/Amsterdam',
          connection_status: cfg.connection_status === 'inactive' ? 'inactive' : 'active',
        });
      }
    } catch (e) {
      setSapMessage({
        tone: 'bad',
        text: e instanceof Error ? e.message : 'Unable to load SAP configuration (admin role required).',
      });
    } finally {
      setSapLoading(false);
    }
  };

  const saveSapConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSapSaving(true);
    setSapMessage(null);
    try {
      const { data, error: fnError } = await supabase.functions.invoke('erp-config', {
        body: {
          action: 'save',
          erp_name: sapForm.erp_name,
          erp_type: sapForm.erp_type,
          base_url: sapForm.base_url,
          token_url: sapForm.token_url,
          cloud_connector_url: sapForm.cloud_connector_url,
          client_id: sapForm.client_id,
          scope: sapForm.scope,
          secret_mode: sapForm.secret_mode,
          client_secret_env: sapForm.client_secret_env,
          client_secret: sapForm.client_secret,
          company_code: sapForm.company_code,
          purchasing_org: sapForm.purchasing_org,
          purchasing_group: sapForm.purchasing_group,
          system_time_zone: sapForm.system_time_zone,
          connection_status: sapForm.connection_status,
        },
      });
      if (fnError) throw new Error(fnError.message);
      if (data?.error) throw new Error(data.error);
      setSapForm((prev) => ({
        ...prev,
        client_secret: '',
        has_inline_secret: Boolean(data?.config?.auth_config?.has_inline_secret),
      }));
      setSapMessage({ tone: 'good', text: 'SAP connection saved. Run "Test Connection" to verify OData reachability.' });
      await loadTelemetry();
    } catch (err) {
      setSapMessage({
        tone: 'bad',
        text: err instanceof Error ? err.message : 'Failed to save SAP configuration.',
      });
    } finally {
      setSapSaving(false);
    }
  };

  const testSapConnection = async () => {
    setSapTesting(true);
    setSapMessage(null);
    try {
      const body =
        sapForm.secret_mode === 'env' && sapForm.base_url.trim()
          ? {
              mode: 'discover',
              draft: {
                erp_type: sapForm.erp_type,
                erp_name: sapForm.erp_name,
                base_url: sapForm.base_url.trim(),
                auth_method: 'oauth2',
                auth_config: {
                  client_id: sapForm.client_id.trim(),
                  client_secret_env: sapForm.client_secret_env.trim(),
                  token_url: sapForm.token_url.trim() || undefined,
                  cloud_connector_url: sapForm.cloud_connector_url.trim() || undefined,
                },
                company_code: sapForm.company_code.trim() || undefined,
                purchasing_org: sapForm.purchasing_org.trim() || undefined,
                purchasing_group: sapForm.purchasing_group.trim() || undefined,
              },
              options: { check_timeout_ms: 10000, max_sample: 3 },
            }
          : { mode: 'verify', options: { check_timeout_ms: 10000, max_sample: 3 } };

      const { data, error: fnError } = await supabase.functions.invoke('erp-preflight', { body });
      if (fnError) throw new Error(fnError.message);
      if (data?.error) throw new Error(data.error);

      const verdict = data?.verdict ?? 'UNKNOWN';
      const score = data?.readiness_score ?? 0;
      const blockers = Array.isArray(data?.blocking_findings)
        ? data.blocking_findings.map((b: { message?: string }) => b.message).filter(Boolean).join('; ')
        : '';
      if (verdict === 'READY' || verdict === 'CONDITIONAL') {
        setSapMessage({
          tone: 'good',
          text: `Preflight ${verdict} (readiness score ${score}/100).${blockers ? ` Notes: ${blockers}` : ''}`,
        });
      } else {
        setSapMessage({
          tone: 'bad',
          text: `Preflight ${verdict} (score ${score}/100)${blockers ? `: ${blockers}` : '. Check URL, OAuth credentials, and SAP Gateway services.'}`,
        });
      }
    } catch (err) {
      setSapMessage({
        tone: 'bad',
        text: err instanceof Error ? err.message : 'Preflight test failed.',
      });
    } finally {
      setSapTesting(false);
    }
  };

  const sap = sapStatus(erpConfig?.connection_status);
  const pos = posStatus(posFeeds[0]?.health_status);
  const hasPosTelemetry = posFeeds.length > 0;
  const totalGaps = posFeeds.reduce((sum, feed) => sum + (feed.sequence_gap_count ?? 0), 0);
  const lastSale = hasPosTelemetry
    ? posFeeds
        .map((feed) => feed.last_event_at)
        .filter((value): value is string => Boolean(value))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))[0]
    : null;
  const eventsToday = posFeeds.reduce((sum, feed) => sum + (feed.events_today ?? 0), 0);

  const outboxKpis: Array<{ label: string; value: number | null; accent: string; hint: string }> = [
    {
      label: 'Pending Outbound',
      value: outbox?.pending ?? null,
      accent: 'text-blue-600',
      hint: "integration_outbox rows with status = 'PENDING'",
    },
    {
      label: 'Retrying Backoff',
      value: outbox?.retrying ?? null,
      accent: 'text-amber-600',
      hint: "integration_outbox rows with status = 'RETRYING'",
    },
    {
      label: 'Outcome Unknown',
      value: outbox?.outcomeUnknown ?? null,
      accent: 'text-slate-800',
      hint: "integration_outbox rows with status = 'OUTCOME_UNKNOWN' (SAP result may already be posted)",
    },
    {
      label: 'Dead Letter Queue',
      value: outbox?.deadLetter ?? null,
      accent: 'text-rose-600',
      hint: "integration_outbox rows with status = 'DEAD_LETTER'",
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white rounded-3xl p-6 shadow-xl flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-xs font-extrabold uppercase">
              Operational Gateways Active
            </span>
            <span className="text-xs text-slate-400">Enterprise Control Tower</span>
          </div>
          <h1 className="text-2xl font-black tracking-tight mt-2">Integration Health &amp; Outbox Pipeline</h1>
          <p className="text-xs text-slate-400 mt-1">
            Real-time feed health, SAP S/4HANA OData gateway status, and durable outbox telemetry.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Link
            href="/admin/integrations/performance"
            className="px-4 py-2 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 text-violet-200 text-xs font-bold transition flex items-center gap-2 border border-violet-400/30"
          >
            Performance Hillclimb
          </Link>
          <Link
            href="/admin/integrations/onboarding"
            className="px-4 py-2 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-100 text-xs font-bold transition flex items-center gap-2 border border-indigo-400/30"
          >
            Onboard SAP (Preflight)
          </Link>
          <button
            type="button"
            onClick={() => void openSapForm()}
            className="px-4 py-2 rounded-xl bg-blue-500/25 hover:bg-blue-500/35 text-blue-100 text-xs font-bold transition flex items-center gap-2 border border-blue-400/30"
          >
            <Settings2 className="w-4 h-4" />
            <span>{showSapForm ? 'Close SAP Config' : 'Configure SAP'}</span>
          </button>
          <button
            onClick={() => void loadTelemetry()}
            disabled={probing}
            className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-60 text-white text-xs font-bold transition flex items-center gap-2 border border-white/10"
          >
            <RefreshCw className={`w-4 h-4 ${probing ? 'animate-spin' : ''}`} />
            <span>{probing ? 'Probing…' : 'Probe Gateways'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 text-rose-800 px-4 py-3 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            <strong className="font-bold">Telemetry probe incomplete:</strong> {error}. Values that could not be
            read are shown as “—” / “No telemetry available”.
          </span>
        </div>
      )}

      {!tenantScoped && !loading && (
        <p className="text-[11px] text-slate-500">
          No tenant claim could be resolved from the current session, so ERP configuration is read unscoped (first
          available row) and is not asserted to be tenant-specific.
        </p>
      )}

      {/* Systems Status Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* SAP ERP */}
        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3 shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-xl bg-blue-50 text-blue-600 border border-blue-200">
                <Server className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">SAP S/4HANA OData</h3>
                <span
                  className="text-[10px] text-slate-400 font-mono block"
                  title="Gateway client / adapter latency are not persisted in erp_configurations"
                >
                  {erpConfig
                    ? `${erpConfig.erp_name} · ${erpConfig.erp_type}`
                    : 'No ERP configuration found'}
                </span>
              </div>
            </div>
            <StatusBadge label={sap.label} tone={sap.tone} live={Boolean(erpConfig)} />
          </div>
          <div className="text-xs text-slate-500 pt-2 border-t border-slate-100 space-y-1 font-mono">
            <div className="flex justify-between gap-2">
              <span>
                Last health check:{' '}
                <span className="text-slate-700">{formatUtc(erpConfig?.last_health_check_at)}</span>
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span>
                Last sync:{' '}
                <span className="text-slate-700">
                  {formatUtc(erpConfig?.last_sync_at, 'Not yet recorded')}
                </span>
              </span>
            </div>
            <div
              className="flex justify-between gap-2 text-slate-400"
              title="adapter.healthCheck() latency is not stored in erp_configurations; only the check timestamp is persisted"
            >
              <span>Latency not recorded</span>
            </div>
            {erpConfig?.last_error_message && (
              <div
                className="text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1 break-words"
                title="last_error_message from erp_configurations"
              >
                {erpConfig.last_error_message}
              </div>
            )}
          </div>
        </div>

        {/* POS Ingestion */}
        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3 shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-xl bg-purple-50 text-purple-600 border border-purple-200">
                <Zap className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">POS Stream Gateway</h3>
                <span
                  className="text-[10px] text-slate-400 font-mono block"
                  title="Active feeds are rows in pos_feed_health (migration 55), not a hard-coded register count"
                >
                  {hasPosTelemetry
                    ? `${posFeeds.length} Active ${posFeeds.length === 1 ? 'Register' : 'Registers'}`
                    : 'No connector telemetry'}
                </span>
              </div>
            </div>
            <StatusBadge label={pos.label} tone={pos.tone} live={hasPosTelemetry} />
          </div>
          <div className="text-xs text-slate-500 pt-2 border-t border-slate-100 space-y-1 font-mono">
            {hasPosTelemetry ? (
              <>
                <div className="flex justify-between gap-2">
                  <span>
                    Last Sale: <span className="text-slate-700">{relativeTime(lastSale)}</span>
                  </span>
                  <span title="Sum of sequence_gap_count across reported feeds">
                    <span className="text-slate-700 font-bold">{totalGaps}</span> Sequence
                    {totalGaps === 1 ? '' : 's'} Gap{totalGaps === 1 ? '' : 's'}
                  </span>
                </div>
                <div
                  className="flex justify-between gap-2 text-[10px] text-slate-400"
                  title="events_today and feed_confidence from pos_feed_health"
                >
                  <span>{eventsToday} events today</span>
                  <span>Last reconciled: {formatUtc(posFeeds[0]?.last_reconciled_at, 'Not yet recorded')}</span>
                </div>
              </>
            ) : (
              <div
                className="text-slate-400"
                title="pos_feed_health has no rows for this tenant. Registers, last-sale time and sequence gaps are only reported once a POS connector publishes feed health."
              >
                No telemetry available
              </div>
            )}
          </div>
        </div>

        {/* PWA Mobile Offline Queue */}
        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3 shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-xl bg-amber-50 text-amber-600 border border-amber-200">
                <Activity className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">PWA Offline Sync</h3>
                <span
                  className="text-[10px] text-slate-400 font-mono block"
                  title="IndexedDB queue state lives in each browser and is not written to any Supabase table"
                >
                  No telemetry available
                </span>
              </div>
            </div>
            <StatusBadge label="NO TELEMETRY" tone="neutral" />
          </div>
          <div
            className="text-xs text-slate-500 pt-2 border-t border-slate-100 space-y-1 font-mono"
            title="No Supabase migration persists browser IndexedDB queue depth or flush rate; these values are intentionally not fabricated"
          >
            <div className="flex justify-between gap-2">
              <span>IndexedDB Queue: Not yet probed</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-700 font-bold">Flush rate: No telemetry available</span>
            </div>
          </div>
        </div>
      </div>

      {showSapForm && (
        <form
          onSubmit={(e) => void saveSapConfig(e)}
          className="bg-white rounded-2xl border border-blue-200 p-6 space-y-5 shadow-sm"
        >
          <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-sm font-black uppercase tracking-wider text-slate-900">
                SAP S/4HANA / ECC Connection Settings
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Saves to <span className="font-mono">erp_configurations</span> via the admin-only{' '}
                <span className="font-mono">erp-config</span> Edge Function. Secrets are write-only and never returned to
                the browser.
              </p>
            </div>
            {sapLoading && <span className="text-xs text-slate-400 font-mono">Loading…</span>}
          </div>

          {sapMessage && (
            <div
              className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-xs ${
                sapMessage.tone === 'good'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {sapMessage.tone === 'good' ? (
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              )}
              <span>{sapMessage.text}</span>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Connection Name</span>
              <input
                type="text"
                required
                value={sapForm.erp_name}
                onChange={(e) => setSapForm((p) => ({ ...p, erp_name: e.target.value }))}
                placeholder="SAP S/4HANA Production"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">SAP System Type</span>
              <select
                value={sapForm.erp_type}
                onChange={(e) =>
                  setSapForm((p) => ({ ...p, erp_type: e.target.value === 'sap_ecc' ? 'sap_ecc' : 'sap_s4hana' }))
                }
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900 bg-white"
              >
                <option value="sap_s4hana">SAP S/4HANA (OData V2)</option>
                <option value="sap_ecc">SAP ECC (OData V2)</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Status</span>
              <select
                value={sapForm.connection_status}
                onChange={(e) =>
                  setSapForm((p) => ({
                    ...p,
                    connection_status: e.target.value === 'inactive' ? 'inactive' : 'active',
                  }))
                }
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900 bg-white"
              >
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </label>

            <label className="space-y-1 md:col-span-2">
              <span className="font-semibold text-slate-700">SAP Gateway Base URL *</span>
              <input
                type="url"
                required
                value={sapForm.base_url}
                onChange={(e) => setSapForm((p) => ({ ...p, base_url: e.target.value }))}
                placeholder="https://my-sap-gateway.example.com:44300"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">SAP System Time Zone (IANA)</span>
              <input
                type="text"
                value={sapForm.system_time_zone}
                onChange={(e) => setSapForm((p) => ({ ...p, system_time_zone: e.target.value }))}
                placeholder="Europe/Amsterdam"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1 md:col-span-2">
              <span className="font-semibold text-slate-700">OAuth 2.0 Token URL *</span>
              <input
                type="url"
                value={sapForm.token_url}
                onChange={(e) => setSapForm((p) => ({ ...p, token_url: e.target.value }))}
                placeholder="https://my-sap-auth.example.com/oauth/token"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Cloud Connector URL (optional)</span>
              <input
                type="url"
                value={sapForm.cloud_connector_url}
                onChange={(e) => setSapForm((p) => ({ ...p, cloud_connector_url: e.target.value }))}
                placeholder="https://connector.example.com"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">OAuth Client ID *</span>
              <input
                type="text"
                required
                value={sapForm.client_id}
                onChange={(e) => setSapForm((p) => ({ ...p, client_id: e.target.value }))}
                placeholder="sb-smartstock-sap-client"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">OAuth Scope (optional)</span>
              <input
                type="text"
                value={sapForm.scope}
                onChange={(e) => setSapForm((p) => ({ ...p, scope: e.target.value }))}
                placeholder="API_MATERIAL_STOCK_SRV"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <div className="space-y-1">
              <span className="font-semibold text-slate-700 block">Client Secret Storage</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSapForm((p) => ({ ...p, secret_mode: 'env' }))}
                  className={`flex-1 rounded-lg border px-2.5 py-2 font-semibold ${
                    sapForm.secret_mode === 'env'
                      ? 'border-blue-500 bg-blue-50 text-blue-700'
                      : 'border-slate-200 text-slate-600'
                  }`}
                >
                  Edge Secret (Recommended)
                </button>
                <button
                  type="button"
                  onClick={() => setSapForm((p) => ({ ...p, secret_mode: 'inline' }))}
                  className={`flex-1 rounded-lg border px-2.5 py-2 font-semibold ${
                    sapForm.secret_mode === 'inline'
                      ? 'border-blue-500 bg-blue-50 text-blue-700'
                      : 'border-slate-200 text-slate-600'
                  }`}
                >
                  Enter in UI
                </button>
              </div>
            </div>

            {sapForm.secret_mode === 'env' ? (
              <label className="space-y-1 md:col-span-3">
                <span className="font-semibold text-slate-700">
                  Supabase Edge Secret Name *{' '}
                  <span className="font-normal text-slate-400">
                    (run{' '}
                    <code className="font-mono bg-slate-100 px-1 rounded">
                      npx supabase secrets set {sapForm.client_secret_env || 'SAP_CLIENT_SECRET'}=&quot;...&quot;
                    </code>
                    )
                  </span>
                </span>
                <input
                  type="text"
                  required
                  value={sapForm.client_secret_env}
                  onChange={(e) => setSapForm((p) => ({ ...p, client_secret_env: e.target.value.toUpperCase() }))}
                  placeholder="SAP_CLIENT_SECRET"
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
                />
              </label>
            ) : (
              <label className="space-y-1 md:col-span-3">
                <span className="font-semibold text-slate-700">
                  OAuth Client Secret {sapForm.has_inline_secret ? '(leave blank to keep existing)' : '*'}
                </span>
                <input
                  type="password"
                  required={!sapForm.has_inline_secret}
                  value={sapForm.client_secret}
                  onChange={(e) => setSapForm((p) => ({ ...p, client_secret: e.target.value }))}
                  placeholder={sapForm.has_inline_secret ? '•••••••••••• (saved write-only)' : 'Enter OAuth client secret'}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
                />
              </label>
            )}

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Company Code (BUKRS)</span>
              <input
                type="text"
                value={sapForm.company_code}
                onChange={(e) => setSapForm((p) => ({ ...p, company_code: e.target.value }))}
                placeholder="1000"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Purchasing Org (EKORG)</span>
              <input
                type="text"
                value={sapForm.purchasing_org}
                onChange={(e) => setSapForm((p) => ({ ...p, purchasing_org: e.target.value }))}
                placeholder="1000"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Purchasing Group (EKGRP)</span>
              <input
                type="text"
                value={sapForm.purchasing_group}
                onChange={(e) => setSapForm((p) => ({ ...p, purchasing_group: e.target.value }))}
                placeholder="001"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-slate-900"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-100">
            <button
              type="button"
              disabled={sapTesting || sapSaving}
              onClick={() => void testSapConnection()}
              className="px-4 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-60 text-slate-700 text-xs font-bold flex items-center gap-2"
            >
              <ShieldCheck className="w-4 h-4" />
              <span>{sapTesting ? 'Running Preflight…' : 'Test Connection (Preflight)'}</span>
            </button>
            <button
              type="submit"
              disabled={sapSaving || sapTesting}
              className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-bold"
            >
              {sapSaving ? 'Saving…' : 'Save SAP Configuration'}
            </button>
          </div>
        </form>
      )}

      {/* Outbox Pipeline Status */}
      <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 shadow-xs">
        <div className="flex items-center gap-2">
          <Database className="w-4 h-4 text-slate-500" />
          <h2 className="text-sm font-black uppercase tracking-wider text-slate-800">
            Durable Integration Outbox State
          </h2>
        </div>
        <p className="text-[11px] text-slate-500 -mt-2">
          Live counts by <span className="font-mono">integration_outbox.status</span>
          {tenantScoped ? ' (scoped to the resolved tenant)' : ' (no tenant claim resolved)'}.
        </p>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs font-mono">
          {outboxKpis.map((kpi) => (
            <div
              key={kpi.label}
              className="p-4 rounded-xl bg-slate-50 border border-slate-200"
              title={kpi.hint}
            >
              <span className="text-slate-400 block text-[10px] uppercase font-bold">{kpi.label}</span>
              <span className={`text-2xl font-extrabold ${kpi.accent}`}>
                {loading ? '…' : kpi.value === null ? '—' : kpi.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
