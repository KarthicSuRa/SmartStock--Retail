'use client';

// /src/app/(desktop)/admin/org-structure/page.tsx
// SAP organisational structure for the tenant, live from company_codes,
// sales_organizations, distribution_channels, sales_org_channels,
// purchase_organizations, buyers, warehouses and store_org_assignments.
// Administrators maintain it here to match the SAP configuration
// (T001, TVKO, TVTW, T024E, T024, T001L).

import React, { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { PageHeader, ReadOnlyBanner, RoleGuard } from '@/components/domain/RoleGuard';
import { MasterTable } from '@/components/domain/MasterTable';
import { useAuthorization } from '@/lib/roles';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { useStoreContext } from '@/hooks/useStoreContext';

const ADMINS = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);
const opts = (rows: { code: string; name?: string | null }[]) => rows.map((r) => ({ value: r.code, label: r.name ? `${r.code} · ${r.name}` : r.code }));

export default function OrgStructurePage() {
  return (
    <RoleGuard module="org">
      <OrgInner />
    </RoleGuard>
  );
}

function OrgInner() {
  const { canEdit: matrixEdit } = useAuthorization('org');
  const { tenantId, verifiedRole } = useStoreContext();
  const canEdit = matrixEdit && Boolean(verifiedRole && ADMINS.has(verifiedRole));
  const [version, setVersion] = useState(0);
  const bump = () => setVersion((v) => v + 1);

  const refs = useLive(async () => {
    const [cc, so, dc, po, plants] = await Promise.all([
      supabase.from('company_codes').select('code, name').order('code'),
      supabase.from('sales_organizations').select('code, name').order('code'),
      supabase.from('distribution_channels').select('code, name').order('code'),
      supabase.from('purchase_organizations').select('code, name').order('code'),
      supabase.from('stores').select('sap_plant_code, name').not('sap_plant_code', 'is', null).order('sap_plant_code'),
    ]);
    return {
      cc: must(cc) as { code: string; name: string }[],
      so: must(so) as { code: string; name: string }[],
      dc: must(dc) as { code: string; name: string }[],
      po: must(po) as { code: string; name: string }[],
      plants: (must(plants) as { sap_plant_code: string; name: string }[]).map((p) => ({ code: p.sap_plant_code, name: p.name })),
    };
  }, [version], { cc: [], so: [], dc: [], po: [], plants: [] }, Boolean(tenantId));
  const r = refs.data;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Org Structure"
        subtitle="Company codes, sales and purchasing organisations, buyers, warehouses and how each store plant is assigned. Keep these in line with your SAP configuration."
        badge={<Badge status="neutral" size="sm">{r.plants.length} store plants</Badge>}
      />
      <ReadOnlyBanner module="org" />
      {!canEdit && matrixEdit && <p className="text-[11px] text-[#667085]">Only administrators can change the org structure.</p>}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <MasterTable title="Company codes" table="company_codes" module="org" canEdit={canEdit} onChanged={bump}
          description="SAP T001: legal entities."
          columns={[
            { key: 'code', label: 'Code', pk: true, placeholder: '1000' },
            { key: 'name', label: 'Name', required: true },
            { key: 'country', label: 'Country', required: true, placeholder: 'NL' },
            { key: 'currency', label: 'Currency', required: true, placeholder: 'EUR' },
            { key: 'fiscal_variant', label: 'Fiscal year variant', placeholder: 'K4' },
          ]} />
        <MasterTable title="Distribution channels" table="distribution_channels" module="org" canEdit={canEdit} onChanged={bump}
          description="SAP TVTW."
          columns={[
            { key: 'code', label: 'Code', pk: true, placeholder: '10' },
            { key: 'name', label: 'Name', required: true },
            { key: 'description', label: 'Description' },
          ]} />
        <MasterTable title="Sales organisations" table="sales_organizations" module="org" canEdit={canEdit} onChanged={bump}
          description="SAP TVKO."
          columns={[
            { key: 'code', label: 'Code', pk: true },
            { key: 'name', label: 'Name', required: true },
            { key: 'company_code', label: 'Company code', options: opts(r.cc), required: true },
          ]} />
        <MasterTable title="Sales org × channel" table="sales_org_channels" module="org" canEdit={canEdit}
          columns={[
            { key: 'sales_org', label: 'Sales org', pk: true, options: opts(r.so) },
            { key: 'channel', label: 'Channel', pk: true, options: opts(r.dc) },
          ]} />
        <MasterTable title="Purchasing organisations" table="purchase_organizations" module="org" canEdit={canEdit} onChanged={bump}
          description="SAP T024E."
          columns={[
            { key: 'code', label: 'Code', pk: true },
            { key: 'name', label: 'Name', required: true },
            { key: 'company_code', label: 'Company code', options: opts(r.cc) },
            { key: 'scope', label: 'Scope', required: true, options: ['Central', 'Local', 'Cross-company'].map((v) => ({ value: v, label: v })) },
          ]} />
        <MasterTable title="Buyers (purchasing groups)" table="buyers" module="org" canEdit={canEdit}
          description="SAP T024. Buyers own merchandise categories."
          columns={[
            { key: 'code', label: 'Code', pk: true, placeholder: 'B01' },
            { key: 'name', label: 'Name', required: true },
            { key: 'email', label: 'Email' },
            { key: 'purchase_org', label: 'Purchasing org', options: opts(r.po) },
            { key: 'po_limit', label: 'PO limit', type: 'number' },
            { key: 'currency', label: 'Currency', placeholder: 'EUR' },
            { key: 'is_active', label: 'Active', type: 'bool' },
          ]} />
      </div>

      <MasterTable title="Store plant assignment" table="store_org_assignments" module="org" canEdit={canEdit}
        description="Which company code, sales and purchasing organisation each store plant belongs to, and which site supplies it."
        columns={[
          { key: 'plant_code', label: 'Plant', pk: true, options: opts(r.plants) },
          { key: 'store_format', label: 'Format', placeholder: 'Hypermarket' },
          { key: 'company_code', label: 'Company code', options: opts(r.cc) },
          { key: 'sales_org', label: 'Sales org', options: opts(r.so) },
          { key: 'purchase_org', label: 'Purchasing org', options: opts(r.po) },
          { key: 'channels', label: 'Channels', type: 'tags', placeholder: '10, 20' },
          { key: 'supplying_site', label: 'Supplying site', placeholder: 'DC01' },
          { key: 'valid_from', label: 'Valid from', placeholder: 'YYYY-MM-DD' },
        ]} />

      <MasterTable title="Warehouses" table="warehouses" module="org" canEdit={canEdit}
        columns={[
          { key: 'code', label: 'Code', pk: true },
          { key: 'name', label: 'Name', required: true },
          { key: 'warehouse_type', label: 'Type', required: true, options: ['Distribution Centre', 'Store Back-Store', 'Dark Store', 'Returns Centre'].map((v) => ({ value: v, label: v })) },
          { key: 'differentiator', label: 'Warehouse management', required: true, options: ['EWM (bin-managed)', 'Lean WM', 'IM (location only)'].map((v) => ({ value: v, label: v })) },
          { key: 'plant_code', label: 'Plant', options: opts(r.plants) },
        ]} />
    </div>
  );
}
