// /src/components/scanner/ProductionBarcodeScanner.tsx
'use client';

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { useStoreContext } from '@/hooks/useStoreContext';
import { resolveBarcode as lookupBarcode, reportUnknownBarcode, type Resolved } from '@/lib/barcode';
import { ScanBarcode, PackagePlus, CheckCircle2, Plus, Minus } from 'lucide-react';

/** A resolved scan (see src/lib/barcode.ts). */
export type ScanResult = Resolved;

interface Props {
  mode: 'single' | 'batch' | 'damage' | 'receiving';
  onScan: (result: ScanResult) => void;
  onBatchComplete?: (items: ScanResult[]) => void;
}

export function ProductionBarcodeScanner({ mode, onScan, onBatchComplete }: Props) {
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const { tenantId, activeStoreId, activeStoreName, userId } = useStoreContext();
  const [manual, setManual] = useState('');
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [reported, setReported] = useState<string | null>(null);

  const [batchAccumulator, setBatchAccumulator] = useState<ScanResult[]>([]);
  const [lastScan, setLastScan] = useState<ScanResult | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [scanQty, setScanQty] = useState(1);
  const [successToast, setSuccessToast] = useState<string | null>(null);

  const report = async (r: ScanResult) => {
    if (!tenantId) return;
    const err = await reportUnknownBarcode(tenantId, activeStoreId, userId, r, mode);
    setReported(err ? `Not reported: ${err}` : 'Reported to the back office for identification.');
  };

  const handleExecuteScan = async (rawBarcode: string, formatName?: string) => {
    setIsResolving(true);
    setSuccessToast(null);

    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      navigator.vibrate(40);
    }

    setLookupError(null);
    setReported(null);
    try {
      const resolved = await lookupBarcode(rawBarcode, formatName, activeStoreId);
      setLastScan(resolved);
      setScanQty(resolved.quantityMultiplier || 1);

      if (mode === 'batch') {
        setBatchAccumulator((prev) => [...prev, resolved]);
      }

      onScan(resolved);

      if (!resolved.isUnknown) {
        setSuccessToast(`✓ ${resolved.sku}`);
        setTimeout(() => setSuccessToast(null), 3000);
      }
    } catch (e) {
      setLookupError(`Could not look up ${rawBarcode}: ${(e as Error).message}`);
    } finally {
      setIsResolving(false);
    }
  };

  const initScanner = async () => {
    try {
      const scanner = new Html5Qrcode('scanner-container', {
        formatsToSupport: [
          Html5QrcodeSupportedFormats.EAN_13,
          Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.UPC_A,
          Html5QrcodeSupportedFormats.UPC_E,
          Html5QrcodeSupportedFormats.CODE_128,
          Html5QrcodeSupportedFormats.CODE_39,
          Html5QrcodeSupportedFormats.QR_CODE,
        ],
        verbose: false,
      });

      scannerRef.current = scanner;

      await scanner.start(
        { facingMode: 'environment' },
        {
          fps: 15,
          qrbox: { width: 280, height: 120 },
          aspectRatio: 1.777,
          disableFlip: false,
        },
        (decodedText, decodedResult) => {
          handleExecuteScan(decodedText, decodedResult?.result?.format?.formatName);
        },
        () => {}
      );
      setCameraError(null);
    } catch (err) {
      setCameraError(err instanceof Error ? err.message : 'Camera stream unavailable on this device');
    }
  };

  const safeStopScanner = useCallback(async () => {
    if (scannerRef.current) {
      try {
        await scannerRef.current.stop();
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    initScanner();
    return () => {
      safeStopScanner();
    };
  }, []);

  const handleBatchDone = () => {
    onBatchComplete?.(batchAccumulator);
    setBatchAccumulator([]);
    setLastScan(null);
  };

  return (
    <div className="flex flex-col h-full bg-[#0B0F19] text-white p-4 space-y-4 overflow-y-auto">
      
      {/* ── CAMERA HEADER ── */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">
              {cameraError ? 'Barcode Scanner Console' : 'Live Camera Active'}
            </h2>
          </div>
          <span className="text-[10px] font-mono bg-slate-800 text-emerald-400 px-2 py-0.5 rounded border border-slate-700">
            {activeStoreName ?? 'No store selected'}
          </span>
        </div>

        {/* Manual entry: for damaged labels, or when there is no camera */}
        <form
          onSubmit={(e) => { e.preventDefault(); if (manual.trim()) { handleExecuteScan(manual.trim()); setManual(''); } }}
          className="flex gap-2"
        >
          <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Type a barcode or SKU" inputMode="text"
            className="flex-1 px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-sm font-mono text-white placeholder-slate-500" />
          <button type="submit" disabled={!manual.trim() || isResolving} className="px-3 py-2 rounded-xl bg-[#14706B] text-xs font-bold disabled:opacity-40">Look up</button>
        </form>
        {cameraError && (
          <div className="flex items-center justify-between gap-2 text-[11px] text-amber-300">
            <span>Camera unavailable: {cameraError}</span>
            <button onClick={initScanner} className="underline">Retry camera</button>
          </div>
        )}
        {lookupError && <p className="text-[11px] text-rose-300">{lookupError}</p>}
      </div>

      {/* Camera Preview Box (when hardware camera is active) */}
      {!cameraError && (
        <div className="relative rounded-2xl overflow-hidden border border-slate-800 bg-black min-h-[160px]">
          <div id="scanner-container" className="w-full h-full" />
        </div>
      )}

      {/* Success Toast */}
      {successToast && (
        <div className="p-3 bg-emerald-950 border border-emerald-700 rounded-xl text-emerald-300 text-xs font-bold flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{successToast}</span>
        </div>
      )}

      {/* ── SCANNED PRODUCT RESULT DISPLAY ── */}
      {lastScan ? (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl">
          <div className="flex items-start justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span
                  className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded uppercase ${
                    lastScan.isUnknown
                      ? 'bg-rose-950 text-rose-300 border border-rose-800'
                      : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                  }`}
                >
                  {lastScan.isUnknown ? 'Unknown Barcode' : lastScan.aliasType || lastScan.format}
                </span>
                <span className="text-xs font-mono text-slate-400">{lastScan.sku}</span>
              </div>
              <h3 className="text-base font-black text-white">{lastScan.description}</h3>
              <p className="text-xs font-mono text-slate-400">Raw: {lastScan.rawBarcode}</p>
              {lastScan.isUnknown && (
                reported ? <p className="text-[11px] text-amber-300">{reported}</p> : (
                  <button onClick={() => report(lastScan)} className="mt-1 px-3 py-1.5 rounded-lg bg-rose-900 border border-rose-700 text-[11px] font-bold text-rose-100">Report to back office</button>
                )
              )}
            </div>

            {!lastScan.isUnknown && (
              <div className="text-right p-2.5 bg-slate-800 rounded-xl border border-slate-700">
                <span className="text-[10px] text-slate-400 font-mono uppercase block">Available here</span>
                <span className="text-lg font-black text-white font-mono">{lastScan.systemStock ?? '—'}</span>
                <span className="text-[10px] text-slate-400 block">{lastScan.uom ?? 'units'}</span>
              </div>
            )}
          </div>

          {/* Details Pill Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-800 text-xs font-mono">
            {lastScan.isVariableWeight && (
              <div className="bg-slate-800/80 p-2 rounded-lg border border-slate-700">
                <span className="text-[10px] text-slate-400 block">Extracted Weight:</span>
                <span className="text-emerald-400 font-bold">{lastScan.extractedWeight} kg</span>
              </div>
            )}
            {lastScan.lot && (
              <div className="bg-slate-800/80 p-2 rounded-lg border border-slate-700">
                <span className="text-[10px] text-slate-400 block">Batch Lot:</span>
                <span className="text-teal-300 font-bold">{lastScan.lot}</span>
              </div>
            )}
            {lastScan.expiry && (
              <div className="bg-slate-800/80 p-2 rounded-lg border border-slate-700">
                <span className="text-[10px] text-slate-400 block">Expiry Date:</span>
                <span className="text-amber-400 font-bold">{lastScan.expiry}</span>
              </div>
            )}
          </div>

          {/* Quantity Stepper */}
          {!lastScan.isUnknown && (
            <div className="space-y-2 pt-2">
              <label className="text-[11px] font-bold text-slate-400 uppercase tracking-wider block">
                Quantity Multiplier:
              </label>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => setScanQty((q) => Math.max(1, q - 1))}
                  className="w-10 h-10 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold flex items-center justify-center border border-slate-700"
                >
                  <Minus className="w-4 h-4" />
                </button>
                <div className="flex-1 text-center font-mono font-black text-xl text-white py-2 bg-slate-800 rounded-xl border border-slate-700">
                  {scanQty}
                </div>
                <button
                  onClick={() => setScanQty((q) => q + 1)}
                  className="w-10 h-10 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold flex items-center justify-center border border-slate-700"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* Batch Accumulator controls */}
          {mode === 'batch' && (
            <div className="pt-2 border-t border-slate-800 space-y-2">
              <button
                onClick={handleBatchDone}
                className="w-full py-3 bg-[#14706B] hover:bg-[#0E5652] text-white font-bold rounded-xl text-xs transition-all shadow flex items-center justify-center gap-2"
              >
                <PackagePlus className="w-4 h-4" />
                <span>Complete Batch ({batchAccumulator.length} Scans)</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-8 text-center text-slate-500 space-y-2">
          <ScanBarcode className="w-10 h-10 text-slate-600 mx-auto" />
          <p className="text-xs font-semibold text-slate-400">Point the camera at a barcode, or type it above</p>
          <p className="text-[10px] text-slate-600">Supports EAN-13, GS1-128, UPC-A, and Variable Weight Barcodes</p>
        </div>
      )}
    </div>
  );
}
