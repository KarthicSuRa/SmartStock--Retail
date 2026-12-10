'use client';

// /src/hooks/useStoreContext.tsx
// SmartStock Experience V1 — Store & User Claim Context

import React, { createContext, useContext, useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';

export interface StoreClaim {
  store_id: string;
  store_name?: string;
  level: 'read' | 'write' | 'manager' | 'admin';
  perms: { approve: boolean; emergency: boolean; adjust_safety: boolean };
}

export interface LiveRetailClaims {
  tenant_id: string;
  role: string;
  stores: StoreClaim[];
  global_perms: { view_all: boolean; audit: boolean; financials: boolean };
}

export interface StoreContextType {
  tenantId: string | null;
  /** Signed-in user's id, or null while loading / signed out. */
  userId: string | null;
  activeStoreId: string | null;
  setActiveStoreId: (id: string) => void;
  availableStores: StoreClaim[];
  activeStoreName: string | null;
  /** Display name (full name or email) of the signed-in user. */
  userName: string | null;
  /** True once the user's claims have been read (or found missing). */
  loaded: boolean;
  /** Role granted by an administrator (app_metadata); `role` may be a preview. */
  verifiedRole: string | null;
  role: string;
  setRole: (role: string) => void;
  density: 'compact' | 'comfortable';
  setDensity: (d: 'compact' | 'comfortable') => void;
  perms: {
    canApprovePR: boolean;
    canEmergencyPO: boolean;
    canAdjustSafetyStock: boolean;
    canViewAnalytics: boolean;
    canAccessAudit: boolean;
  };
}

const StoreContext = createContext<StoreContextType | null>(null);

const MANAGER_ROLES = new Set([
  'store_manager', 'district_manager', 'regional_manager',
  'tenant_admin', 'integration_admin', 'system_admin', 'admin',
]);
const AUDIT_ROLES = new Set(['auditor', 'tenant_admin', 'system_admin', 'admin']);

export function StoreProvider({ children }: { children: React.ReactNode }) {
  // Nothing is assumed before the user's verified claims load: no sample
  // tenant, no sample stores.
  const [claims, setClaims] = useState<LiveRetailClaims | null>(null);
  const [hasVerifiedClaims, setHasVerifiedClaims] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [activeStoreId, setActiveStoreIdState] = useState<string | null>(null);
  const [userName, setUserName] = useState<string | null>(null);
  const [role, setRoleState] = useState<string>('store_manager');
  const [density, setDensityState] = useState<'compact' | 'comfortable'>('comfortable');

  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.auth.getUser();
      const user = data?.user;
      if (!user || cancelled) { if (!cancelled) setLoaded(true); return; }
      setUserId(user.id);
      setUserName((user.user_metadata?.full_name as string | undefined) ?? user.email ?? null);

      // Tenant and role are trusted only from app_metadata (set by an admin or
      // by auth-store-claims), never from user_metadata.
      const appMeta = (user.app_metadata ?? {}) as Record<string, any>;
      const userClaims = appMeta.live_retail_claims as LiveRetailClaims | undefined;
      const tenant = userClaims?.tenant_id ?? appMeta.tenant_id;
      if (!tenant) { setLoaded(true); return; }
      const verifiedRole: string = userClaims?.role ?? appMeta.role ?? 'floor_staff';

      let stores: StoreClaim[] = userClaims?.stores ?? [];
      if (stores.length === 0) {
        // No per-store claims yet: list the tenant's stores (RLS-scoped).
        const { data: rows } = await supabase.from('stores').select('id, name').order('name');
        const manager = MANAGER_ROLES.has(verifiedRole);
        stores = (rows ?? []).map((r: { id: string; name: string }) => ({
          store_id: r.id,
          store_name: r.name,
          level: manager ? 'manager' : 'read',
          perms: { approve: manager, emergency: manager, adjust_safety: manager },
        }));
      }
      if (cancelled) return;

      setClaims({
        tenant_id: tenant,
        role: verifiedRole,
        stores,
        global_perms: userClaims?.global_perms ?? {
          view_all: true,
          audit: AUDIT_ROLES.has(verifiedRole),
          financials: MANAGER_ROLES.has(verifiedRole),
        },
      });
      setHasVerifiedClaims(true);
      setRoleState(verifiedRole);
      // Keep the store the user last picked, if they still have access to it.
      let remembered: string | null = null;
      try { remembered = window.localStorage.getItem('ss.activeStore'); } catch { /* storage blocked */ }
      setActiveStoreIdState(stores.some((s) => s.store_id === remembered) ? remembered : stores[0]?.store_id ?? null);
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const setActiveStoreId = (id: string) => {
    setActiveStoreIdState(id);
    try { window.localStorage.setItem('ss.activeStore', id); } catch { /* storage blocked */ }
  };

  const setRole = (newRole: string) => {
    setRoleState(newRole);
  };

  const setDensity = (newDensity: 'compact' | 'comfortable') => {
    setDensityState(newDensity);
    document.documentElement.setAttribute('data-density', newDensity);
  };

  const activeStore = claims?.stores.find((s) => s.store_id === activeStoreId);
  
  const perms = {
    canApprovePR: activeStore?.perms.approve ?? false,
    canEmergencyPO: activeStore?.perms.emergency ?? false,
    canAdjustSafetyStock: activeStore?.perms.adjust_safety ?? false,
    canViewAnalytics: claims?.global_perms.financials ?? false,
    canAccessAudit: claims?.global_perms.audit ?? false,
  };

  return (
    <StoreContext.Provider
      value={{
        // Only a tenant granted by an administrator (app_metadata) is real.
        tenantId: hasVerifiedClaims ? claims?.tenant_id ?? null : null,
        userId,
        activeStoreId,
        setActiveStoreId,
        availableStores: claims?.stores || [],
        activeStoreName: claims?.stores.find((s) => s.store_id === activeStoreId)?.store_name ?? null,
        userName,
        loaded,
        verifiedRole: hasVerifiedClaims ? claims?.role ?? null : null,
        role,
        setRole,
        density,
        setDensity,
        perms,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}

export const useStoreContext = () => {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStoreContext must be used within StoreProvider');
  return ctx;
};
