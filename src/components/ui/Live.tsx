'use client';

// /src/components/ui/Live.tsx
// Small building blocks shared by live-data screens.

import React from 'react';
import { RefreshCw } from 'lucide-react';

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col md:flex-row md:items-end justify-between gap-3 pb-3 border-b border-[#E4E7EC]">
      <div>
        <h1 className="text-lg font-semibold text-[#101828]">{title}</h1>
        {subtitle && <p className="text-xs text-[#667085] mt-0.5">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function ErrorBanner({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div role="alert" className="rounded-[8px] border border-[#FDA29B] bg-[#FEF3F2] px-4 py-3 text-xs text-[#B42318] flex items-center justify-between gap-3">
      <span>Could not load live data: {error}</span>
      {onRetry && (
        <button onClick={onRetry} className="font-semibold underline">Try again</button>
      )}
    </div>
  );
}

export function Loading({ label = 'Loading live data…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-xs text-[#667085]">
      <RefreshCw className="w-4 h-4 animate-spin" /> {label}
    </div>
  );
}

export function Stat({
  label,
  value,
  hint,
  tone = 'neutral',
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  tone?: 'neutral' | 'critical' | 'warning' | 'good';
}) {
  const color = { neutral: 'text-[#101828]', critical: 'text-[#D92D20]', warning: 'text-[#B54708]', good: 'text-[#067647]' }[tone];
  return (
    <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px]">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-[#667085]">{label}</p>
      <p className={`text-2xl font-semibold font-mono mt-1 ${color}`}>{value}</p>
      {hint && <p className="text-[11px] text-[#667085] mt-1">{hint}</p>}
    </div>
  );
}

export function Card({ title, actions, children, className = '' }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={`op-card bg-white border border-[#E4E7EC] rounded-[8px] ${className}`}>
      {(title || actions) && (
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#EAECF0]">
          <h2 className="text-sm font-semibold text-[#101828]">{title}</h2>
          {actions}
        </div>
      )}
      <div className="p-4">{children}</div>
    </div>
  );
}

export function NoStore() {
  return (
    <div className="rounded-[8px] border border-[#E4E7EC] bg-white px-4 py-6 text-center text-xs text-[#667085]">
      Your account is not assigned to a tenant or store yet. Ask an administrator to provision it, then sign in again.
    </div>
  );
}

/**
 * Asks for a written reason before a consequential action (dismiss, reject,
 * emergency order). `onSubmit` returns an error message or null.
 */
export function ReasonDialog({
  open,
  title,
  description,
  label = 'Reason',
  confirmLabel = 'Confirm',
  minLength = 3,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  title: string;
  description?: React.ReactNode;
  label?: string;
  confirmLabel?: string;
  minLength?: number;
  onCancel: () => void;
  onSubmit: (reason: string) => Promise<string | null>;
}) {
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  React.useEffect(() => { if (open) { setText(''); setErr(null); setBusy(false); } }, [open]);
  if (!open) return null;
  const ok = text.trim().length >= minLength;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-md rounded-[8px] bg-white shadow-xl border border-[#E4E7EC]">
        <div className="px-4 py-3 border-b border-[#EAECF0]">
          <h3 className="text-sm font-semibold text-[#101828]">{title}</h3>
          {description && <div className="text-xs text-[#667085] mt-1">{description}</div>}
        </div>
        <div className="p-4 space-y-2">
          <label className="text-[11px] font-semibold uppercase text-[#667085]">{label}</label>
          <textarea
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            className="w-full text-xs border border-[#D0D5DD] rounded-[6px] p-2 focus:outline-none focus:border-[#14706B]"
          />
          {err && <p className="text-xs text-[#B42318]">{err}</p>}
        </div>
        <div className="px-4 py-3 border-t border-[#EAECF0] flex justify-end gap-2">
          <button onClick={onCancel} disabled={busy} className="px-3 py-1.5 text-xs font-semibold rounded-[6px] border border-[#D0D5DD]">Cancel</button>
          <button
            disabled={!ok || busy}
            onClick={async () => {
              setBusy(true);
              const e = await onSubmit(text.trim());
              setBusy(false);
              if (e) setErr(e);
            }}
            className="px-3 py-1.5 text-xs font-semibold rounded-[6px] bg-[#14706B] text-white disabled:opacity-50"
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
