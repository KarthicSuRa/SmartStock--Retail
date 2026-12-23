'use client';

// /src/components/integrations/SapConnectionForm.tsx
// SAP connection settings: every connection method the adapter supports
// (supabase/functions/_shared/erp-adapter/auth.ts). Saves through the admin-only
// erp-config Edge Function; secrets are write-only and never come back.

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useStoreContext } from '@/hooks/useStoreContext';
import { AlertTriangle, BookOpen, CheckCircle2, ShieldCheck } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { SAP_METHODS, SAP_METHOD_BY_ID, type SapAuthMethod } from '@/lib/sap-connection';

interface SapFormState {
  config_id: string | null;
  erp_name: string;
  erp_type: 'sap_s4hana' | 'sap_ecc';
  connection_status: 'active' | 'inactive';
  base_url: string;
  sap_client: string;
  system_time_zone: string;
  auth_method: SapAuthMethod;
  // oauth2
  token_url: string;
  cloud_connector_url: string;
  client_id: string;
  scope: string;
  token_auth_style: 'header' | 'body';
  // basic
  username: string;
  // api_key
  api_key_header: string;
  // main secret of oauth2 / basic / api_key
  secret_mode: 'env' | 'inline';
  secret_env: string;
  secret_value: string;
  has_inline_secret: boolean;
  // x509
  client_cert_env: string;
  client_key_env: string;
  // any method
  ca_cert_env: string;
  company_code: string;
  purchasing_org: string;
  purchasing_group: string;
}

const INITIAL: SapFormState = {
  config_id: null,
  erp_name: 'SAP S/4HANA',
  erp_type: 'sap_s4hana',
  // A new connection starts inactive: test it first, then activate.
  connection_status: 'inactive',
  base_url: '',
  sap_client: '',
  system_time_zone: 'Europe/Amsterdam',
  auth_method: 'basic',
  token_url: '',
  cloud_connector_url: '',
  client_id: '',
  scope: '',
  token_auth_style: 'header',
  username: '',
  api_key_header: 'APIKey',
  secret_mode: 'env',
  secret_env: 'SAP_PASSWORD',
  secret_value: '',
  has_inline_secret: false,
  client_cert_env: 'SAP_CLIENT_CERT',
  client_key_env: 'SAP_CLIENT_KEY',
  ca_cert_env: '',
  company_code: '',
  purchasing_org: '',
  purchasing_group: '',
};

const input = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900';
const mono = `${input} font-mono`;

function secretLabel(method: SapAuthMethod): string {
  return method === 'oauth2' ? 'OAuth client secret' : method === 'basic' ? 'Password' : 'API key';
}

/** Non-secret auth_config for a preflight draft (secrets are referenced by Edge-secret name only). */
function draftAuthConfig(f: SapFormState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const put = (k: string, v: string) => { if (v.trim()) out[k] = v.trim(); };
  put('sap_client', f.sap_client);
  put('ca_cert_env', f.ca_cert_env);
  switch (f.auth_method) {
    case 'oauth2':
      put('client_id', f.client_id); put('token_url', f.token_url);
      put('cloud_connector_url', f.cloud_connector_url); put('scope', f.scope);
      put('client_secret_env', f.secret_env);
      if (f.token_auth_style === 'body') out.token_auth_style = 'body';
      break;
    case 'basic':
      put('username', f.username); put('password_env', f.secret_env);
      break;
    case 'api_key':
      put('api_key_header', f.api_key_header); put('api_key_env', f.secret_env);
      break;
    case 'x509':
      put('client_cert_env', f.client_cert_env); put('client_key_env', f.client_key_env);
      break;
  }
  return out;
}

export function SapConnectionForm({ onSaved }: { onSaved?: () => void | Promise<void> }) {
  // Only an administrator may read the connection settings (erp-config).
  const { verifiedRole } = useStoreContext();
  const canRead = ['system_admin', 'tenant_admin', 'admin', 'integration_admin'].includes(verifiedRole ?? '');
  const [form, setForm] = useState<SapFormState>(INITIAL);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null);

  const set = <K extends keyof SapFormState>(key: K, value: SapFormState[K]) =>
    setForm((p) => ({ ...p, [key]: value }));

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase.functions.invoke('erp-config', { body: { action: 'get' } });
        if (error) throw new Error(error.message);
        if (data?.error) throw new Error(data.error);
        const cfg = data?.config;
        if (!cfg || cancelled) return;
        const a = cfg.auth_config ?? {};
        const method: SapAuthMethod = ['oauth2', 'basic', 'api_key', 'x509'].includes(cfg.auth_method)
          ? cfg.auth_method
          : 'oauth2';
        setForm({
          ...INITIAL,
          config_id: cfg.id ?? null,
          erp_name: cfg.erp_name ?? INITIAL.erp_name,
          erp_type: cfg.erp_type === 'sap_ecc' ? 'sap_ecc' : 'sap_s4hana',
          connection_status: cfg.connection_status === 'active' ? 'active' : 'inactive',
          base_url: cfg.base_url ?? '',
          sap_client: cfg.sap_client ?? '',
          system_time_zone: cfg.system_time_zone || INITIAL.system_time_zone,
          auth_method: method,
          token_url: a.token_url ?? '',
          cloud_connector_url: a.cloud_connector_url ?? '',
          client_id: a.client_id ?? '',
          scope: a.scope ?? '',
          token_auth_style: a.token_auth_style === 'body' ? 'body' : 'header',
          username: a.username ?? '',
          api_key_header: a.api_key_header || 'APIKey',
          secret_mode: a.has_inline_secret && !a.secret_env ? 'inline' : 'env',
          secret_env: a.secret_env || SAP_METHOD_BY_ID[method].secretEnvDefault || '',
          has_inline_secret: Boolean(a.has_inline_secret),
          client_cert_env: a.client_cert_env || INITIAL.client_cert_env,
          client_key_env: a.client_key_env || INITIAL.client_key_env,
          ca_cert_env: a.ca_cert_env ?? '',
          company_code: cfg.company_code ?? '',
          purchasing_org: cfg.purchasing_org ?? '',
          purchasing_group: cfg.purchasing_group ?? '',
        });
      } catch (e) {
        if (!cancelled) {
          setMessage({ tone: 'bad', text: e instanceof Error ? e.message : 'Unable to load SAP configuration (admin role required).' });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [canRead]);

  const chooseMethod = (method: SapAuthMethod) =>
    setForm((p) => ({
      ...p,
      auth_method: method,
      secret_env: SAP_METHOD_BY_ID[method].secretEnvDefault ?? p.secret_env,
      secret_value: '',
      // An inline secret belongs to the method it was saved with.
      has_inline_secret: false,
      secret_mode: 'env',
    }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const { data, error } = await supabase.functions.invoke('erp-config', {
        body: {
          action: 'save',
          erp_name: form.erp_name,
          erp_type: form.erp_type,
          connection_status: form.connection_status,
          base_url: form.base_url,
          sap_client: form.sap_client,
          system_time_zone: form.system_time_zone,
          auth_method: form.auth_method,
          token_url: form.token_url,
          cloud_connector_url: form.cloud_connector_url,
          client_id: form.client_id,
          scope: form.scope,
          token_auth_style: form.token_auth_style,
          username: form.username,
          api_key_header: form.api_key_header,
          secret_mode: form.secret_mode,
          secret_env: form.secret_env,
          secret_value: form.secret_value,
          client_cert_env: form.client_cert_env,
          client_key_env: form.client_key_env,
          ca_cert_env: form.ca_cert_env,
          company_code: form.company_code,
          purchasing_org: form.purchasing_org,
          purchasing_group: form.purchasing_group,
        },
      });
      if (error) throw new Error(error.message);
      if (data?.error) throw new Error(data.error);
      setForm((p) => ({
        ...p,
        config_id: data?.config?.id ?? p.config_id,
        secret_value: '',
        has_inline_secret: Boolean(data?.config?.auth_config?.has_inline_secret),
      }));
      setMessage({
        tone: 'good',
        text: form.connection_status === 'active'
          ? 'SAP connection saved and active. SmartStock jobs will use it.'
          : 'SAP connection saved as inactive. Run "Test Connection", fix any blockers, then set it to Active.',
      });
      await onSaved?.();
    } catch (err) {
      setMessage({ tone: 'bad', text: err instanceof Error ? err.message : 'Failed to save SAP configuration.' });
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setMessage(null);
    try {
      // A draft can be tested before saving when every secret is an Edge-secret
      // reference; an inline secret is only ever read from the saved row.
      const draftable = (form.auth_method === 'x509' || form.secret_mode === 'env') && form.base_url.trim();
      if (!draftable && !form.config_id) {
        throw new Error('Save the connection first: a secret entered in the UI is tested from the saved configuration.');
      }
      const body = draftable
        ? {
            mode: 'discover',
            draft: {
              erp_type: form.erp_type,
              erp_name: form.erp_name,
              base_url: form.base_url.trim().replace(/\/+$/, ''),
              auth_method: form.auth_method,
              auth_config: draftAuthConfig(form),
              company_code: form.company_code.trim() || undefined,
              purchasing_org: form.purchasing_org.trim() || undefined,
              purchasing_group: form.purchasing_group.trim() || undefined,
            },
            options: { check_timeout_ms: 10000, max_sample: 3 },
          }
        : { mode: 'discover', config_id: form.config_id, options: { check_timeout_ms: 10000, max_sample: 3 } };

      const { data, error } = await supabase.functions.invoke('erp-preflight', { body });
      if (error) throw new Error(error.message);
      if (data?.error) throw new Error(data.error);

      const verdict = data?.verdict ?? 'UNKNOWN';
      const score = data?.readiness_score ?? 0;
      const blockers = Array.isArray(data?.blocking_findings)
        ? data.blocking_findings.map((b: { message?: string }) => b.message).filter(Boolean).join(' • ')
        : '';
      const good = verdict === 'READY' || verdict === 'CONDITIONAL';
      setMessage({
        tone: good ? 'good' : 'bad',
        text: good
          ? `Preflight ${verdict} (readiness ${score}/100) using ${SAP_METHOD_BY_ID[form.auth_method].short}.${
              verdict === 'CONDITIONAL' ? ' Remaining items are SAP-side sign-offs (posting periods, number ranges).' : ''
            }`
          : `Preflight ${verdict} (score ${score}/100)${blockers ? `: ${blockers}` : '.'} See the SAP connection guide → Troubleshooting.`,
      });
    } catch (err) {
      setMessage({ tone: 'bad', text: err instanceof Error ? err.message : 'Preflight test failed.' });
    } finally {
      setTesting(false);
    }
  };

  const method = SAP_METHOD_BY_ID[form.auth_method];

  return (
    <form onSubmit={(e) => void save(e)} className="bg-white rounded-xl border border-blue-200 p-6 space-y-5 shadow-sm">
      <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
        <div>
          <h2 className="text-sm font-black text-slate-900">SAP S/4HANA / ECC Connection Settings</h2>
          <p className="text-2xs text-slate-500 mt-0.5">
            Saved to <span className="font-mono">erp_configurations</span> by the admin-only{' '}
            <span className="font-mono">erp-config</span> function. Secrets are write-only and never shown again.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {loading && <span className="text-xs text-slate-500 font-mono">Loading…</span>}
          <Link
            href="/admin/integrations/sap-guide"
            className="text-xs font-bold text-blue-700 hover:text-blue-900 flex items-center gap-1"
          >
            <BookOpen className="w-4 h-4" /> Connection guide
          </Link>
        </div>
      </div>

      {message && (
        <div
          className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-xs ${
            message.tone === 'good' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {message.tone === 'good' ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" /> : <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />}
          <span>{message.text}</span>
        </div>
      )}

      {/* 1. System */}
      <fieldset className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <legend className="text-2xs font-black text-slate-500 mb-2">1 · SAP system</legend>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">Connection name</span>
          <input type="text" required value={form.erp_name} onChange={(e) => set('erp_name', e.target.value)} className={input} />
        </label>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">SAP system type</span>
          <select
            value={form.erp_type}
            onChange={(e) => set('erp_type', e.target.value === 'sap_ecc' ? 'sap_ecc' : 'sap_s4hana')}
            className={`${input} bg-white`}
          >
            <option value="sap_s4hana">SAP S/4HANA (OData V2)</option>
            <option value="sap_ecc">SAP ECC (OData V2)</option>
          </select>
        </label>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">Status</span>
          <select
            value={form.connection_status}
            onChange={(e) => set('connection_status', e.target.value === 'active' ? 'active' : 'inactive')}
            className={`${input} bg-white`}
          >
            <option value="inactive">Inactive (testing)</option>
            <option value="active">Active (jobs use it)</option>
          </select>
        </label>
        <label className="space-y-1 md:col-span-2">
          <span className="font-semibold text-slate-700">SAP Gateway base URL *</span>
          <input
            type="url" required value={form.base_url} onChange={(e) => set('base_url', e.target.value)}
            placeholder="https://sap.example.com:44300" className={mono}
          />
          <span className="text-2xs text-slate-500">
            Public HTTPS address of the Gateway or Web Dispatcher, without /sap/opu/odata. Must be reachable from Supabase.
          </span>
        </label>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">SAP client (MANDT)</span>
          <input
            type="text" inputMode="numeric" maxLength={3} value={form.sap_client}
            onChange={(e) => set('sap_client', e.target.value.replace(/\D/g, ''))} placeholder="100" className={mono}
          />
          <span className="text-2xs text-slate-500">Leave empty for the sandbox or when the URL fixes the client.</span>
        </label>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">SAP system time zone (IANA)</span>
          <input type="text" value={form.system_time_zone} onChange={(e) => set('system_time_zone', e.target.value)} placeholder="Europe/Amsterdam" className={mono} />
        </label>
      </fieldset>

      {/* 2. Connection method */}
      <fieldset className="space-y-3 text-xs">
        <legend className="text-2xs font-black text-slate-500 mb-2">2 · How SmartStock logs on</legend>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
          {SAP_METHODS.map((m) => (
            <button
              key={m.id} type="button" onClick={() => chooseMethod(m.id)}
              className={`text-left rounded-xl border px-3 py-2.5 transition ${
                form.auth_method === m.id ? 'border-blue-500 bg-blue-50 ring-1 ring-blue-500' : 'border-slate-200 hover:border-slate-300'
              }`}
            >
              <span className={`block font-bold ${form.auth_method === m.id ? 'text-blue-800' : 'text-slate-800'}`}>{m.short}</span>
              <span className="block text-2xs text-slate-500 leading-snug mt-0.5">{m.bestFor.split('.')[0]}.</span>
            </button>
          ))}
        </div>
        {method.caveat && (
          <p className="text-2xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{method.caveat}</p>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {form.auth_method === 'oauth2' && (
            <>
              <label className="space-y-1 md:col-span-2">
                <span className="font-semibold text-slate-700">Token URL *</span>
                <input
                  type="url" value={form.token_url} onChange={(e) => set('token_url', e.target.value)}
                  placeholder="https://sap.example.com:44300/sap/bc/sec/oauth2/token" className={mono}
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-slate-700">Client ID *</span>
                <input type="text" value={form.client_id} onChange={(e) => set('client_id', e.target.value)} placeholder="SMARTSTOCK_INT" className={mono} />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-slate-700">Scope (optional)</span>
                <input type="text" value={form.scope} onChange={(e) => set('scope', e.target.value)} className={mono} />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-slate-700">Send client credentials</span>
                <select
                  value={form.token_auth_style}
                  onChange={(e) => set('token_auth_style', e.target.value === 'body' ? 'body' : 'header')}
                  className={`${input} bg-white`}
                >
                  <option value="header">As Basic header (SAP, BTP, IAS)</option>
                  <option value="body">In request body</option>
                </select>
              </label>
              {form.cloud_connector_url && (
                <label className="space-y-1">
                  <span className="font-semibold text-slate-700">Cloud Connector URL (legacy)</span>
                  <input type="url" value={form.cloud_connector_url} onChange={(e) => set('cloud_connector_url', e.target.value)} className={mono} />
                  <span className="text-2xs text-amber-700">Clear this and use Token URL; see the guide, “Network”.</span>
                </label>
              )}
            </>
          )}

          {form.auth_method === 'basic' && (
            <label className="space-y-1">
              <span className="font-semibold text-slate-700">SAP user *</span>
              <input
                type="text" required value={form.username} onChange={(e) => set('username', e.target.value.toUpperCase())}
                placeholder="SMARTSTOCK_INT" className={mono} autoComplete="off"
              />
            </label>
          )}

          {form.auth_method === 'api_key' && (
            <label className="space-y-1">
              <span className="font-semibold text-slate-700">Header name</span>
              <input type="text" value={form.api_key_header} onChange={(e) => set('api_key_header', e.target.value)} placeholder="APIKey" className={mono} />
            </label>
          )}

          {form.auth_method === 'x509' ? (
            <>
              <label className="space-y-1">
                <span className="font-semibold text-slate-700">Certificate Edge secret *</span>
                <input
                  type="text" required value={form.client_cert_env}
                  onChange={(e) => set('client_cert_env', e.target.value.toUpperCase())} className={mono}
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-slate-700">Private key Edge secret *</span>
                <input
                  type="text" required value={form.client_key_env}
                  onChange={(e) => set('client_key_env', e.target.value.toUpperCase())} className={mono}
                />
              </label>
            </>
          ) : (
            <>
              <div className="space-y-1">
                <span className="font-semibold text-slate-700 block">{secretLabel(form.auth_method)} storage</span>
                <div className="flex gap-2">
                  {(['env', 'inline'] as const).map((mode) => (
                    <button
                      key={mode} type="button" onClick={() => set('secret_mode', mode)}
                      className={`flex-1 rounded-lg border px-2.5 py-2 font-semibold ${
                        form.secret_mode === mode ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 text-slate-600'
                      }`}
                    >
                      {mode === 'env' ? 'Edge secret (recommended)' : 'Enter here'}
                    </button>
                  ))}
                </div>
              </div>
              {form.secret_mode === 'env' ? (
                <label className="space-y-1 md:col-span-3">
                  <span className="font-semibold text-slate-700">
                    Edge secret name *{' '}
                    <span className="font-normal text-slate-500">
                      (run{' '}
                      <code className="font-mono bg-slate-100 px-1 rounded">
                        npx supabase secrets set {form.secret_env || 'SAP_SECRET'}=&quot;…&quot;
                      </code>
                      )
                    </span>
                  </span>
                  <input
                    type="text" required value={form.secret_env}
                    onChange={(e) => set('secret_env', e.target.value.toUpperCase())} className={mono}
                  />
                </label>
              ) : (
                <label className="space-y-1 md:col-span-3">
                  <span className="font-semibold text-slate-700">
                    {secretLabel(form.auth_method)} {form.has_inline_secret ? '(leave blank to keep the saved one)' : '*'}
                  </span>
                  <input
                    type="password" required={!form.has_inline_secret} value={form.secret_value}
                    onChange={(e) => set('secret_value', e.target.value)} autoComplete="new-password"
                    placeholder={form.has_inline_secret ? '•••••••••••• (saved, write-only)' : ''} className={mono}
                  />
                  <span className="text-2xs text-slate-500">
                    Stored server-side and never readable from the browser. An Edge secret is still preferred for production.
                  </span>
                </label>
              )}
            </>
          )}

          <label className="space-y-1">
            <span className="font-semibold text-slate-700">Custom CA Edge secret (optional)</span>
            <input
              type="text" value={form.ca_cert_env} onChange={(e) => set('ca_cert_env', e.target.value.toUpperCase())}
              placeholder="SAP_CA_CERT" className={mono}
            />
            <span className="text-2xs text-slate-500">Only if SAP&apos;s certificate is from a private CA.</span>
          </label>
        </div>
      </fieldset>

      {/* 3. Organisation */}
      <fieldset className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <legend className="text-2xs font-black text-slate-500 mb-2">
          3 · Organisation (needed for purchase requisitions)
        </legend>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">Company code (BUKRS)</span>
          <input type="text" value={form.company_code} onChange={(e) => set('company_code', e.target.value)} placeholder="1000" className={mono} />
        </label>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">Purchasing org (EKORG)</span>
          <input type="text" value={form.purchasing_org} onChange={(e) => set('purchasing_org', e.target.value)} placeholder="1000" className={mono} />
        </label>
        <label className="space-y-1">
          <span className="font-semibold text-slate-700">Purchasing group (EKGRP)</span>
          <input type="text" value={form.purchasing_group} onChange={(e) => set('purchasing_group', e.target.value)} placeholder="001" className={mono} />
        </label>
      </fieldset>

      <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-100">
        <button
          type="button" disabled={testing || saving || loading} onClick={() => void test()}
          className="px-4 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-60 text-slate-700 text-xs font-bold flex items-center gap-2"
        >
          <ShieldCheck className="w-4 h-4" />
          <span>{testing ? 'Running preflight…' : 'Test Connection (read-only)'}</span>
        </button>
        <button
          type="submit" disabled={saving || testing || loading}
          className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-bold"
        >
          {saving ? 'Saving…' : 'Save SAP Configuration'}
        </button>
      </div>
    </form>
  );
}
