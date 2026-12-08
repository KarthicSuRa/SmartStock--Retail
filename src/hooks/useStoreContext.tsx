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
  const [claims, setClaims] = useState<LiveRetailClaims | null>({
    tenant_id: 'default-tenant',
    role: 'store_manager',
    stores: [
      { store_id: '1001', store_name: 'Amsterdam Central', level: 'manager', perms: { approve: true, emergency: true, adjust_safety: true } },
      { store_id: '1002', store_name: 'Rotterdam Centraal', level: 'read', perms: { approve: false, emergency: false, adjust_safety: false } },
      { store_id: '1004', store_name: 'Utrecht Station', level: 'manager', perms: { approve: true, emergency: true, adjust_safety: true } },
    ],
    global_perms: { view_all: true, audit: true, financials: true }
  });

  // The store list above is sample data for simulated screens; it never
  // supplies a tenant id for real queries.
  const [hasVerifiedClaims, setHasVerifiedClaims] = useState(false);
  const [activeStoreId, setActiveStoreId] = useState<string | null>('1001');
  const [role, setRoleState] = useState<string>('store_manager');
  const [density, setDensityState] = useState<'compact' | 'comfortable'>('comfortable');

  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.auth.getUser();
      const user = data?.user;
      if (!user || cancelled) return;
      setUserId(user.id);

      // Tenant and role are trusted only from app_metadata (set by an admin or
      // by auth-store-claims), never from user_metadata.
      const appMeta = (user.app_metadata ?? {}) as Record<string, any>;
      const userClaims = appMeta.live_retail_claims as LiveRetailClaims | undefined;
      const tenant = userClaims?.tenant_id ?? appMeta.tenant_id;
      if (!tenant) return;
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
      setActiveStoreId(stores[0]?.store_id ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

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
