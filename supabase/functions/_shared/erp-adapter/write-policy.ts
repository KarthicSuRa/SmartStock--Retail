// /supabase/functions/_shared/erp-adapter/write-policy.ts
//
// docs/DECISIONS.md decision 0: SmartStock writes only purchase requisitions to
// SAP. erp_configurations.metadata.sap_write_policy.allow lists the write kinds
// an administrator has deliberately enabled; the default is
// ['PURCHASE_REQUISITION']. One definition, used by the SAP adapter (the guard)
// and by the posting worker (to cancel a refused job before doing any SAP reads).

import { SapWriteNotAllowedError } from "./errors.ts";

export type SapWriteKind = "PURCHASE_REQUISITION" | "PURCHASE_ORDER" | "GOODS_MOVEMENT" | "PHYSICAL_INVENTORY";

export const DEFAULT_SAP_WRITE_ALLOW: SapWriteKind[] = ["PURCHASE_REQUISITION"];

export function allowedSapWrites(metadata: unknown): string[] {
  // deno-lint-ignore no-explicit-any
  const allow = (metadata as any)?.sap_write_policy?.allow;
  return Array.isArray(allow) ? allow.map(String) : [...DEFAULT_SAP_WRITE_ALLOW];
}

/** Throws SapWriteNotAllowedError when the policy does not allow this kind of SAP write. */
export function assertSapWriteAllowed(metadata: unknown, kind: SapWriteKind): void {
  if (allowedSapWrites(metadata).includes(kind)) return;
  throw new SapWriteNotAllowedError(
    kind,
    `SmartStock is configured to write only purchase requisitions to SAP, so the ${kind} write was refused and nothing was sent. ` +
    `An administrator can allow it by adding '${kind}' to erp_configurations.metadata.sap_write_policy.allow.`,
  );
}

/** The kind of SAP write an integration_outbox operation_type performs, if it writes to SAP. */
export function writeKindForOperation(operationType: string): SapWriteKind | null {
  switch (operationType) {
    case "POST_GOODS_ISSUE_551": return "GOODS_MOVEMENT";
    case "CREATE_PURCHASE_ORDER_NB":
    case "CREATE_STO_UB": return "PURCHASE_ORDER";
    case "POST_PHYSICAL_INVENTORY_DIFF": return "PHYSICAL_INVENTORY";
    default: return null;
  }
}
