'use client';

// /src/components/layout/SyncStatusBar.tsx
// Connection and offline-queue status for the floor app. Sends queued actions
// when the device is back online (and every minute while any are waiting),
// and shows actions the server refused.

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, CloudOff, RefreshCw, AlertTriangle } from 'lucide-react';
import { useOfflineQueue } from '@/hooks/useOfflineQueue';
import { useStoreContext } from '@/hooks/useStoreContext';

export const SyncStatusBar: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { activeStoreName } = useStoreContext();
  const { pendingCount, rejected, isSyncing, flush } = useOfflineQueue();
  const [isOnline, setIsOnline] = useState(true);

  useEffect(() => {
    setIsOnline(navigator.onLine);
    const on = () => { setIsOnline(true); flush(); };
    const off = () => setIsOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    if (navigator.onLine) flush();
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, [flush]);

  useEffect(() => {
    if (!isOnline || pendingCount === 0) return;
    const t = setInterval(() => flush(), 60_000);
    return () => clearInterval(t);
  }, [isOnline, pendingCount, flush]);

  if (rejected.length > 0) {
    return (
      <Link href="/floor/damage" className={`bg-[#FEF3F2] border-b border-[#FDA29B] px-4 py-1.5 flex items-center gap-1.5 text-xs text-[#B42318] ${className}`}>
        <AlertTriangle className="w-3.5 h-3.5" />
        <span className="font-semibold">{rejected.length} saved action{rejected.length === 1 ? ' was' : 's were'} refused. Tap to review.</span>
      </Link>
    );
  }

  if (isOnline && pendingCount === 0) {
    return (
      <div className={`bg-[#EDFDF5] border-b border-[#A6F4C5] px-4 py-1.5 flex items-center justify-between text-xs text-[#027A48] ${className}`}>
        <div className="flex items-center gap-1.5 font-medium">
          <CheckCircle2 className="w-3.5 h-3.5 text-[#039855]" />
          <span>Online{activeStoreName ? ` · ${activeStoreName}` : ''}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={`bg-[#FEF6EE] border-b border-[#FEDF89] px-4 py-2 flex items-center justify-between text-xs text-[#B54708] ${className}`}>
      <div className="flex items-center gap-2">
        {isOnline ? <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} /> : <CloudOff className="w-4 h-4 text-[#DC6803]" />}
        <div>
          <p className="font-semibold leading-tight">{isOnline ? 'Sending saved actions' : 'Offline'}</p>
          <p className="text-[11px]">
            {pendingCount > 0 ? `${pendingCount} action${pendingCount === 1 ? '' : 's'} saved on this device.` : 'New actions are saved on this device.'}
            {isOnline ? '' : ' They are sent when the connection returns.'}
          </p>
        </div>
      </div>
      {isOnline && pendingCount > 0 && (
        <button onClick={() => flush()} disabled={isSyncing} className="px-2 py-0.5 rounded bg-white font-semibold text-[11px] border border-[#FEDF89]">Send now</button>
      )}
    </div>
  );
};
