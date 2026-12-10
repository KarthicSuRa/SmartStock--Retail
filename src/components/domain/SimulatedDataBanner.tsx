'use client';

// Marks screens whose figures are built-in sample data rather than live data
// from SmartStock/SAP. Keep this list in step with docs/DEMO_READINESS.md:
// when a screen is wired to live data, remove it here.

import React from 'react';
import { usePathname } from 'next/navigation';
import { FlaskConical } from 'lucide-react';

// Every operational screen reads live data. The only scripted screen left is
// the /demo storyboard, which walks through a fixed example scenario.
const SIMULATED_ROUTES: string[] = ['/demo'];

export function isSimulatedRoute(pathname: string | null): boolean {
  if (!pathname) return false;
  return SIMULATED_ROUTES.some((r) => (r.endsWith('/') ? pathname.startsWith(r) : pathname === r));
}

export function SimulatedDataBanner() {
  const pathname = usePathname();
  if (!isSimulatedRoute(pathname)) return null;
  return (
    <div
      role="note"
      className="flex items-start gap-2 rounded-xl border border-violet-300 bg-violet-50 px-4 py-2.5 text-xs text-violet-900"
    >
      <FlaskConical className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>
        <strong className="font-bold">Simulated data.</strong> This screen shows built-in sample figures to illustrate
        the workflow. It is not connected to your SAP system or live store data yet.
      </span>
    </div>
  );
}
