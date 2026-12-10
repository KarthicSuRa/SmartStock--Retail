'use client';

// /src/app/(desktop)/admin/integrations/sap-guide/page.tsx
// In-app guide for connecting SmartStock to an SAP system and validating it.
// Content comes from src/lib/sap-connection.ts; the settings form is the same
// component the Integration Control Tower uses.

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft, BookOpen, CheckCircle2, Circle, Globe, KeyRound, ListChecks, Network, Play, Server, ShieldAlert, Wrench,
} from 'lucide-react';
import { invokeFunction } from '@/lib/operations';
import { SapConnectionForm } from '@/components/integrations/SapConnectionForm';
import {
  NOT_WRITTEN_TO_SAP, SAP_AUTHORIZATIONS, SAP_INTEGRATIONS, SAP_MASTER_DATA_CHECKLIST, SAP_METHODS, SAP_SERVICES,
} from '@/lib/sap-connection';

const SECTIONS = [
  { id: 'overview', label: 'How it connects', icon: Globe },
  { id: 'network', label: 'Network', icon: Network },
  { id: 'methods', label: 'Log-on methods', icon: KeyRound },
  { id: 'services', label: 'SAP services', icon: Server },
  { id: 'authorizations', label: 'Authorizations & data', icon: ShieldAlert },
  { id: 'integrations', label: 'What is exchanged', icon: BookOpen },
  { id: 'configure', label: 'Enter the connection', icon: Wrench },
  { id: 'validate', label: 'Validate step by step', icon: ListChecks },
  { id: 'troubleshooting', label: 'Troubleshooting', icon: ShieldAlert },
];

const NETWORK_ROUTES: Array<{ route: string; status: 'Supported' | 'Not supported'; detail: string }> = [
  {
    route: 'Public HTTPS (SAP Web Dispatcher or reverse proxy)',
    status: 'Supported',
    detail: 'Recommended for test and rented systems. Expose only /sap/opu/odata/ (and the OAuth token path). The certificate must be from a public CA, or add a custom CA.',
  },
  {
    route: 'SAP S/4HANA Cloud (public or private edition)',
    status: 'Supported',
    detail: 'Already on the internet: use the tenant\'s API host (…-api.s4hana.cloud.sap) with a Communication Arrangement.',
  },
  {
    route: 'API gateway in front of SAP (SAP API Management, Azure APIM, Kong…)',
    status: 'Supported',
    detail: 'The gateway holds the SAP credentials; SmartStock uses an API key or OAuth against the gateway.',
  },
  {
    route: 'SAP BTP + Cloud Connector',
    status: 'Not supported',
    detail: 'Cloud Connector only accepts traffic from applications running on SAP BTP. SmartStock runs on Supabase, so it would need a relay app on BTP; that is not built.',
  },
  {
    route: 'VPN / private network only',
    status: 'Not supported',
    detail: 'Supabase Edge Functions run on the public internet and have no fixed outbound IP addresses, so an IP allow-list or VPN-only system cannot be reached.',
  },
];

const TROUBLESHOOTING: Array<{ symptom: string; cause: string; fix: string }> = [
  { symptom: 'HTTP 401 on every service', cause: 'Wrong user/password, expired OAuth secret, wrong SAP client.', fix: 'Check the SAP client (MANDT) and the Edge secret value; for OAuth, check the token URL and grant type in SOAUTH2.' },
  { symptom: '“SAP OAuth failed: 400/401”', cause: 'Token server refuses the client credentials.', fix: 'Confirm the Client Credentials grant is allowed; try “Send client credentials: In request body”.' },
  { symptom: 'HTTP 403 on a service', cause: 'Missing S_SERVICE or business authorization.', fix: 'Run an authorization trace (STAUTHTRACE / ST01) for the technical user while repeating Test Connection.' },
  { symptom: 'HTTP 404 / “service not found”', cause: 'Service not activated or not registered in this system.', fix: '/IWFND/MAINT_SERVICE: add the service (system alias LOCAL), then /IWFND/CACHE_CLEANUP.' },
  { symptom: '“No usable CSRF token”', cause: 'User may read but not change via this service, or a proxy strips the X-CSRF-Token header / cookies.', fix: 'Grant create authorization for requisitions; make the Web Dispatcher/proxy pass X-CSRF-Token and Set-Cookie unchanged.' },
  { symptom: 'TLS / certificate error', cause: 'Self-signed or private-CA certificate.', fix: 'Use a publicly trusted certificate on the Web Dispatcher, or set a custom CA Edge secret (runtime support permitting).' },
  { symptom: 'Timeouts', cause: 'SAP not reachable from the internet, firewall, or IP allow-list.', fix: 'Open https://<host>/sap/opu/odata/sap/API_PRODUCT_SRV/$metadata from outside your network to confirm reachability.' },
  { symptom: '“OData V4” blocker', cause: 'Only the V4 version of a service is exposed.', fix: 'Expose the released OData V2 service; the adapter uses V2.' },
  { symptom: 'Requisition rejected (M7… / ME… messages)', cause: 'Missing org data, closed period, number range, release strategy.', fix: 'Check company code, purchasing org/group, plant, MMPV posting period, number ranges and release strategy for the test material.' },
];

interface Step {
  id: string;
  title: string;
  detail: string;
  where?: { label: string; href: string };
  run?: { label: string; fn: string; body: Record<string, unknown> };
}

const STEPS: Step[] = [
  { id: 'sap-setup', title: 'SAP team finishes the SAP side', detail: 'Technical user, log-on method, services activated, authorizations and test data (sections above).' },
  { id: 'secrets', title: 'Store the secret(s) as Edge secrets', detail: 'npx supabase secrets set SAP_PASSWORD="…" (or SAP_CLIENT_SECRET / SAP_API_KEY / certificate). Secrets never go in the database or Git.' },
  { id: 'save-inactive', title: 'Enter the connection and save it as Inactive', detail: 'Use the form above. Inactive means no scheduled job uses it yet.' },
  { id: 'preflight', title: 'Test Connection until there are no blockers', detail: 'Read-only. READY or CONDITIONAL is fine; CONDITIONAL lists SAP sign-offs (posting periods, number ranges) it cannot see.' },
  { id: 'plants', title: 'Map each test store to its SAP plant', detail: 'Set the SAP plant code on the store. Stores without a plant are skipped by every SAP job.', where: { label: 'Admin → Stores', href: '/admin/stores' } },
  { id: 'activate', title: 'Set the connection to Active', detail: 'From here SmartStock jobs read from this SAP system.' },
  { id: 'master', title: 'Run the master data sync', detail: 'Reads products, suppliers and stock baselines. Check the counts against SAP (e.g. MM60 / MMBE).', run: { label: 'Run master sync', fn: 'erp-master-sync', body: { mode: 'full', triggered_by: 'manual' } } },
  { id: 'opening', title: 'Load opening stock: preview, then apply', detail: 'Preview shows SAP\'s unrestricted stock per item for the store\'s plant. Apply it before the store\'s tills go live.', where: { label: 'Admin → Stores', href: '/admin/stores' } },
  { id: 'batches', title: 'Run the batch & expiry sync (if batch-managed)', detail: 'Creates batches SmartStock does not know yet, with SAP expiry dates.', run: { label: 'Run batch sync', fn: 'erp-batch-stock-sync', body: {} } },
  { id: 'gr', title: 'Read goods receipts', detail: 'Post a goods receipt in SAP (MIGO) for a test material, then run this and check it appears.', run: { label: 'Run goods receipts', fn: 'erp-goods-receipt', body: {} } },
  { id: 'recon', title: 'Run the SAP stock comparison', detail: 'Change stock in SAP for one item and check SmartStock opens a difference case for it.', where: { label: 'Admin → Reconciliation', href: '/admin/reconciliation' } },
  { id: 'pr-dry', title: 'Purchase requisitions: dry run (level 1)', detail: 'Approve a recommendation and run the batch as a dry run: it shows what would be created and writes nothing.', where: { label: 'Procurement', href: '/manager/procurement' } },
  { id: 'pr-live', title: 'Create one real requisition (level 2)', detail: 'Switch to level 2, create one requisition, check the number in SAP (ME53N), then return to level 1 until UAT sign-off.', where: { label: 'Procurement', href: '/manager/procurement' } },
  { id: 'schedules', title: 'Turn on the schedules', detail: 'select public.smartstock_enable_schedules(\'<tenant-uuid>\'); runs master sync every 30 min, goods receipts hourly, comparison nightly. Jobs that create SAP documents are never scheduled.' },
];

const CHECKLIST_KEY = 'smartstock.sap-guide.checklist.v1';

function Section({ id, title, icon: Icon, children }: { id: string; title: string; icon: React.ElementType; children: React.ReactNode }) {
  return (
    <section id={id} className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 shadow-xs scroll-mt-6">
      <h2 className="flex items-center gap-2 text-sm font-black uppercase tracking-wider text-slate-900">
        <Icon className="w-4 h-4 text-blue-600" /> {title}
      </h2>
      {children}
    </section>
  );
}

function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 text-left text-[10px] uppercase tracking-wider text-slate-500">
          <tr>{head.map((h) => <th key={h} className="px-3 py-2 font-bold">{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((r, i) => (
            <tr key={i} className="align-top">{r.map((c, j) => <td key={j} className="px-3 py-2 text-slate-700">{c}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SapConnectionGuidePage() {
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string }>>({});

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(CHECKLIST_KEY);
      if (saved) setDone(JSON.parse(saved));
    } catch {
      /* private mode: progress is just not remembered */
    }
  }, []);

  const toggle = (id: string) =>
    setDone((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try { window.localStorage.setItem(CHECKLIST_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });

  const run = async (step: Step) => {
    if (!step.run) return;
    setRunning(step.id);
    const { data, error } = await invokeFunction<Record<string, any>>(step.run.fn, step.run.body);
    let text: string;
    if (error) {
      text = error;
    } else if (data?.summary) {
      const s = data.summary;
      text = `${data.status ?? 'done'}: processed ${s.total_processed ?? 0}, inserted ${s.total_inserted ?? 0}, updated ${s.total_updated ?? 0}, failed ${s.total_failed ?? 0}`;
    } else {
      text = JSON.stringify(data).slice(0, 400);
    }
    setResults((prev) => ({ ...prev, [step.id]: { ok: !error && data?.status !== 'failed', text } }));
    setRunning(null);
  };

  const completed = STEPS.filter((s) => done[s.id]).length;

  return (
    <div className="space-y-6">
      <div className="bg-gradient-to-r from-slate-900 via-blue-950 to-slate-900 text-white rounded-3xl p-6 shadow-xl">
        <Link href="/admin/integrations" className="text-xs text-slate-300 hover:text-white inline-flex items-center gap-1">
          <ArrowLeft className="w-3.5 h-3.5" /> Integration Control Tower
        </Link>
        <h1 className="text-2xl font-black tracking-tight mt-2">Connect SmartStock to SAP</h1>
        <p className="text-xs text-slate-300 mt-1 max-w-3xl">
          What the SAP team sets up, how SmartStock logs on, what it reads and writes, and how to validate the
          connection step by step. Written for SAP Basis, security and the SmartStock administrator.
        </p>
        <p className="text-[11px] text-emerald-300 mt-3 font-semibold">
          Validation progress: {completed} / {STEPS.length} steps
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[200px_1fr] gap-6">
        <nav className="hidden lg:block">
          <ul className="sticky top-4 space-y-1 text-xs">
            {SECTIONS.map(({ id, label, icon: Icon }) => (
              <li key={id}>
                <a href={`#${id}`} className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900">
                  <Icon className="w-3.5 h-3.5" /> {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="space-y-6 min-w-0">
          <Section id="overview" title="How SmartStock connects to SAP" icon={Globe}>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              {[
                ['SmartStock', 'Supabase Edge Functions (cloud). Every SAP call is made server-side; browsers never talk to SAP.'],
                ['HTTPS · OData V2 · JSON', 'Standard released SAP APIs under /sap/opu/odata/sap/. No RFC, IDoc or database access.'],
                ['SAP Gateway', 'S/4HANA (on-premise, private or public cloud) or ECC with the same OData V2 services.'],
              ].map(([t, d]) => (
                <div key={t} className="rounded-xl bg-slate-50 border border-slate-200 p-4">
                  <p className="font-bold text-slate-900">{t}</p>
                  <p className="text-slate-600 mt-1">{d}</p>
                </div>
              ))}
            </div>
            <ul className="text-xs text-slate-700 list-disc pl-5 space-y-1">
              <li><strong>Reads</strong> products, suppliers, stock, batches, goods receipts and open purchase orders.</li>
              <li><strong>Writes only purchase requisitions</strong>, and only when purchasing level 2 is switched on. Writes are sent once and never retried blindly.</li>
              <li>Reads retry three times with back-off; a circuit breaker pauses calls after five failures in a row.</li>
              <li>Changes to SAP: modifying requests fetch a CSRF token first, as SAP Gateway requires.</li>
            </ul>
          </Section>

          <Section id="network" title="Network: how SAP must be reachable" icon={Network}>
            <Table
              head={['Route', 'Status', 'Details']}
              rows={NETWORK_ROUTES.map((r) => [
                <span key="r" className="font-semibold">{r.route}</span>,
                <span key="s" className={`font-bold ${r.status === 'Supported' ? 'text-emerald-700' : 'text-rose-700'}`}>{r.status}</span>,
                r.detail,
              ])}
            />
          </Section>

          <Section id="methods" title="Log-on methods" icon={KeyRound}>
            <p className="text-xs text-slate-600">
              Pick one. All four are supported by the connector; the settings form below shows only the fields the chosen method needs.
            </p>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              {SAP_METHODS.map((m) => (
                <div key={m.id} className="rounded-xl border border-slate-200 p-4 space-y-2 text-xs">
                  <p className="font-black text-slate-900">{m.label}</p>
                  <p className="text-slate-600"><strong>Best for:</strong> {m.bestFor}</p>
                  {m.caveat && <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">{m.caveat}</p>}
                  <p className="font-bold text-slate-700 pt-1">In SAP</p>
                  <ol className="list-decimal pl-5 space-y-1 text-slate-700">{m.sapSteps.map((s) => <li key={s}>{s}</li>)}</ol>
                  <p className="font-bold text-slate-700 pt-1">In SmartStock</p>
                  <ol className="list-decimal pl-5 space-y-1 text-slate-700">{m.appSteps.map((s) => <li key={s}>{s}</li>)}</ol>
                </div>
              ))}
            </div>
          </Section>

          <Section id="services" title="SAP services to activate" icon={Server}>
            <p className="text-xs text-slate-600">
              On-premise: <span className="font-mono">/IWFND/MAINT_SERVICE</span> → Add Service, system alias LOCAL.
              S/4HANA Cloud: a Communication Arrangement per scenario (check the scenario ID in your release). Verify each with{' '}
              <span className="font-mono">https://&lt;host&gt;/sap/opu/odata/sap/&lt;SERVICE&gt;/$metadata?sap-client=&lt;client&gt;</span>.
            </p>
            <Table
              head={['Service', 'Used for', 'Access', 'Needed', 'Cloud scenario']}
              rows={SAP_SERVICES.map((s) => [
                <span key="s" className="font-mono font-semibold">{s.service}</span>,
                s.purpose,
                s.access,
                s.required ? <span key="r" className="font-bold text-slate-900">Required</span> : 'Optional',
                <span key="c" className="font-mono">{s.cloudScenario ?? '—'}</span>,
              ])}
            />
          </Section>

          <Section id="authorizations" title="Technical user authorizations and test data" icon={ShieldAlert}>
            <p className="text-xs text-slate-600">
              Restrict by company code, plant and purchasing organisation. Never use SAP_ALL. Object names vary by release:
              confirm with an authorization trace while running Test Connection.
            </p>
            <Table head={['Capability', 'Typical authorization objects']} rows={SAP_AUTHORIZATIONS.map((a) => [a.capability, <span key="o" className="font-mono">{a.objects}</span>])} />
            <p className="text-xs font-bold text-slate-800 pt-2">Data the test client needs</p>
            <ul className="text-xs text-slate-700 list-disc pl-5 space-y-1">{SAP_MASTER_DATA_CHECKLIST.map((c) => <li key={c}>{c}</li>)}</ul>
          </Section>

          <Section id="integrations" title="Everything SmartStock exchanges with SAP" icon={BookOpen}>
            <Table
              head={['Integration', 'Direction', 'What', 'Started from', 'Writes to SAP']}
              rows={SAP_INTEGRATIONS.map((i) => [
                <span key="n"><span className="font-semibold">{i.name}</span><br /><span className="font-mono text-[10px] text-slate-400">{i.fn}</span></span>,
                i.direction,
                i.what,
                i.trigger,
                i.writesToSap ? <span key="w" className="font-bold text-amber-700">Requisitions only</span> : 'No',
              ])}
            />
            <div className="text-xs text-slate-700">
              <p className="font-bold text-slate-800">Never written to SAP (refused by the connector by policy)</p>
              <ul className="list-disc pl-5 space-y-1 mt-1">{NOT_WRITTEN_TO_SAP.map((n) => <li key={n}>{n}</li>)}</ul>
            </div>
          </Section>

          <section id="configure" className="space-y-3 scroll-mt-6">
            <h2 className="flex items-center gap-2 text-sm font-black uppercase tracking-wider text-slate-900 px-1">
              <Wrench className="w-4 h-4 text-blue-600" /> Enter the connection
            </h2>
            <SapConnectionForm />
          </section>

          <Section id="validate" title="Validate step by step" icon={ListChecks}>
            <p className="text-xs text-slate-600">
              Tick each step as you go; progress is kept in this browser. Read-only steps first; the only SAP write is one test requisition at the end.
            </p>
            <ol className="space-y-2">
              {STEPS.map((step, index) => {
                const result = results[step.id];
                return (
                  <li key={step.id} className={`rounded-xl border p-3 text-xs ${done[step.id] ? 'border-emerald-200 bg-emerald-50/50' : 'border-slate-200'}`}>
                    <div className="flex items-start gap-3">
                      <button type="button" onClick={() => toggle(step.id)} aria-label={`Mark step ${index + 1} done`} className="mt-0.5 shrink-0">
                        {done[step.id] ? <CheckCircle2 className="w-5 h-5 text-emerald-600" /> : <Circle className="w-5 h-5 text-slate-300" />}
                      </button>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-slate-900">{index + 1}. {step.title}</p>
                        <p className="text-slate-600 mt-0.5 break-words">{step.detail}</p>
                        {result && (
                          <p className={`mt-2 font-mono text-[11px] rounded-lg px-2 py-1 break-words ${result.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800'}`}>
                            {result.text}
                          </p>
                        )}
                      </div>
                      <div className="flex gap-2 shrink-0">
                        {step.where && (
                          <Link href={step.where.href} className="px-3 py-1.5 rounded-lg border border-slate-200 text-slate-700 font-semibold hover:bg-slate-50">
                            {step.where.label}
                          </Link>
                        )}
                        {step.run && (
                          <button
                            type="button" disabled={running !== null} onClick={() => void run(step)}
                            className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold flex items-center gap-1"
                          >
                            <Play className="w-3.5 h-3.5" /> {running === step.id ? 'Running…' : step.run.label}
                          </button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </Section>

          <Section id="troubleshooting" title="Troubleshooting" icon={ShieldAlert}>
            <Table head={['Symptom', 'Likely cause', 'Fix']} rows={TROUBLESHOOTING.map((t) => [<span key="s" className="font-semibold">{t.symptom}</span>, t.cause, t.fix])} />
          </Section>
        </div>
      </div>
    </div>
  );
}
