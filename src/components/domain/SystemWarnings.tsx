'use client';

// Problems with background work (system_warnings, filled by the database every
// five minutes). Row-level security decides who sees which warning.

import React, { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { warningLines } from '@/lib/warnings';

export function SystemWarnings() {
  const { tenantId, verifiedRole } = useStoreContext();
  const [lines, setLines] = useState<string[]>([]);

  useEffect(() => {
    if (!tenantId) return;
    let live = true;
    const load = async () => {
      const [warnings, check] = await Promise.all([
        supabase.from('system_warnings').select('message').order('since').limit(20),
        supabase.from('system_health_checks').select('checked_at').maybeSingle(),
      ]);
      // A failed read shows nothing rather than a false alarm.
      if (live && !warnings.error && !check.error) {
        setLines(warningLines(warnings.data ?? [], check.data?.checked_at ?? null, verifiedRole ?? ''));
      }
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, [tenantId, verifiedRole]);

  if (!lines.length) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <ul className="space-y-1">
        {lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </div>
  );
}
