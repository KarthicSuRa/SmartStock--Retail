// src/app/(dashboard)/floor/scan/page.tsx

'use client';

import React, { useState, lazy, Suspense } from 'react';
import { ShelfEmptyButton } from '@/components/domain/ShelfEmptyButton';
import { useRouter } from 'next/navigation';
import { useRealtimeInventory } from '@/hooks/useRealtimeInventory';
import { useOfflineQueue } from '@/hooks/useOfflineQueue';
import type { ScanResult } from '@/components/scanner/ProductionBarcodeScanner';
import { BottomNav } from '@/components/layout/BottomNav';
import { ArrowLeft, ClipboardCheck, Layers, Loader2 } from 'lucide-react';

// Lazy: html5-qrcode is a large third-party scanner chunk; only load it when the scan page opens.
const ProductionBarcodeScanner = lazy(() =>
  import('@/components/scanner/ProductionBarcodeScanner').then((m) => ({ default: m.ProductionBarcodeScanner })),
);

function ScannerSkeleton() {
  return (
    <div className="flex items-center justify-center h-full gap-2 text-slate-500 text-sm">
      <Loader2 className="w-4 h-4 animate-spin" />
      Loading scanner…
    </div>
  );
}

export default function ScanPage() {
  const router = useRouter();
  const { items, lastUpdate } = useRealtimeInventory();
  const { pendingCount } = useOfflineQueue();

  const [mode, setMode] = useState<'single' | 'batch'>('single');
  const [lastResult, setLastResult] = useState<ScanResult | null>(null);
  const [batchItems, setBatchItems] = useState<ScanResult[]>([]);

  // Scanning is a lookup only. It used to queue every scanned item as a
  // DAMAGE_LOG, which wrote stock off without anyone asking for it; damage is
  // now recorded only from the damage screen.
  const handleScan = (result: ScanResult) => setLastResult(result);
  const handleBatchComplete = (results: ScanResult[]) => setBatchItems(results);

  const stockFor = (sku?: string) => (sku ? items.find((i) => i.sku === sku) : undefined);
  const lookups = mode === 'single' ? (lastResult ? [lastResult] : []) : batchItems;

  return (
    <div className="flex flex-col h-screen bg-slate-50">

      {/* Mode selector header */}
      <header className="px-4 py-3 bg-white border-b flex items-center gap-3">
        <button onClick={() => router.back()} className="p-2 -ml-2 text-slate-600">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1 flex gap-1 bg-slate-100 p-1 rounded-xl">
          <button
            onClick={() => setMode('single')}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-bold transition-all ${mode === 'single' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'}`}
          >
            <ClipboardCheck className="w-3.5 h-3.5" />
            Single Scan
          </button>
          <button
            onClick={() => setMode('batch')}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-bold transition-all ${mode === 'batch' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'}`}
          >
            <Layers className="w-3.5 h-3.5" />
            Batch Mode
          </button>
        </div>
        {pendingCount > 0 && (
          <span className="bg-amber-100 text-amber-800 text-2xs font-bold px-2 py-1 rounded-full">
            {pendingCount} queued
          </span>
        )}
      </header>

      {lookups.length > 0 && (
        <div className="px-4 py-2 bg-white border-b space-y-1 max-h-40 overflow-y-auto">
          {lookups.map((r, idx) => {
            const live = stockFor(r.sku);
            return (
              <div key={`${r.rawBarcode}-${idx}`} className="flex items-center justify-between gap-2 text-xs">
                <span className="font-mono text-slate-700">{r.isUnknown ? `Unknown barcode ${r.rawBarcode}` : r.sku}</span>
                <span className="text-slate-500">
                  {r.isUnknown
                    ? 'Not in the material master'
                    : live
                      ? `${live.current_calculated_stock} ${live.uom} available`
                      : 'No live stock for this store'}
                </span>
                {!r.isUnknown && r.sku && <ShelfEmptyButton sku={r.sku} />}
              </div>
            );
          })}
          <button
            onClick={() => {
              const known = lookups.find((r) => !r.isUnknown);
              router.push(known ? `/floor/damage?sku=${encodeURIComponent(known.sku ?? '')}` : '/floor/damage');
            }}
            className="text-2xs font-semibold text-teal-700 underline"
          >
            Write off damaged stock
          </button>
        </div>
      )}

      <div className="flex-1 overflow-hidden">
        <Suspense fallback={<ScannerSkeleton />}>
          <ProductionBarcodeScanner
            mode={mode}
            onScan={handleScan}
            onBatchComplete={handleBatchComplete}
          />
        </Suspense>
      </div>

      <BottomNav role="floor_staff" />
    </div>
  );
}
