# Implementation plan: closing the open items

Author: Opus (planning). Implementers: Sonnet (WP-A, WP-B), Haiku (WP-C).
Source: `docs/DEMO_READINESS.md` §5 "Still open".

## Ground rules for every work package

- Work only in the files listed for your package. Another agent is editing other files at the same time.
- Do not run `git commit`, `git push`, `git stash`, `git checkout` or `git reset`. The planner reviews and commits.
- No placeholders, sample data, `Math.random()` figures or "TODO" stubs. If something cannot be done honestly (for example, an SAP field is unknown), make the code refuse with a clear error, and say so in your report.
- Anything that writes to SAP must:
  - go through `integration_outbox` and `posting-worker`;
  - carry an idempotency key;
  - be gated by an `automation_controls` key that is **paused by default**, so nothing is posted to SAP until an admin turns it on.
- Migrations must be re-runnable (`IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP POLICY IF EXISTS`). Follow the style of `0860_admin_hardening_and_controls.sql`, use `public.current_tenant_id()` for RLS, and grant writes only to the roles that need them.
- Verify before you report:
  - **Frontend:** `npx tsc --noEmit -p .` and `npx vitest run tests`.
  - **Edge Functions:** from `supabase/functions`, run
    `/tmp/claude-0/s/827069965322/scratchpad/denobin/node_modules/.bin/deno check --import-map /tmp/claude-0/s/827069965322/scratchpad/importmap.json <files>`
    and the same `deno test --no-check -A --import-map …` on your test files, then `rm -f deno.lock`.
  - **SQL:** copy the migration to `/var/tmp/`, `chmod 644`, then `su postgres -c "psql -d sstest -v ON_ERROR_STOP=1 -f /var/tmp/<file>"` twice (second run proves it is re-runnable).
- Report: the files changed, what you verified and how, and what you could not do.

---

## WP-A (Sonnet): post count differences to SAP

**Problem.** When a manager approves a floor count, or accepts SAP's quantity in the Actions inbox, SmartStock's stock is corrected but SAP's is not. The doc tells users to say "corrects SmartStock, not SAP".

**Design.**
1. **Migration `supabase/migrations/0870_sap_count_posting.sql`:**
   - Insert the `automation_controls` key `sap_post_count_differences`, paused by default, with the reason "Off until SAP physical inventory posting is tested". Check the table's constraints, keys and seeding pattern in 0860 first.
   - Add a SECURITY DEFINER function `enqueue_count_difference(p_case_id uuid, p_counted_qty numeric, p_note text)` that does the following:
     - Allows store managers and above only (reuse the role helpers from 0850 and 0860).
     - Inserts an `integration_outbox` row with `operation_type = 'POST_PHYSICAL_INVENTORY_DIFF'`, destination `SAP`, aggregate `operational_case`, a deterministic `idempotency_key` (`'PI-' || case id`), and a payload of plant, storage location, SAP material, counted qty, uom and the SmartStock expected qty.
     - Get plant and storage location from `stores`, `storage_locations` and `sku_location_map`. If they are missing, raise an exception; do not guess.
     - Does nothing (returns a status `'paused'`) when the control is paused. Writes `audit_log` via `log_user_action`.
2. **Adapter, `supabase/functions/_shared/erp-adapter/sap-adapter.ts`** (and `types.ts`, `base-adapter.ts`, `mock-adapter.ts` for the interface):
   - Add a method `postPhysicalInventoryDifference(item)` using SAP's `API_PHYSICAL_INVENTORY_DOC_SRV`:
     1. Create a PI document (`A_PhysInventoryDocHeader` with item).
     2. Enter the count (PATCH on `A_PhysInventoryDocItem` with `QuantityInUnitOfEntry`, `UnitOfEntry`).
     3. Post the difference (the `PostDifferences` function import / bound action).
   - Use the existing `sapRequest`, CSRF and `withRetry` helpers.
   - Return the PI document number and fiscal year. Treat a missing document number as failure, not success.
   - Classify timeouts as outcome-unknown, the same way `postInventoryMovements` does.
   - The mock adapter must return `simulated: true` without inventing a SAP number (follow the existing mock pattern).
3. **`supabase/functions/posting-worker/index.ts`:** add a branch for `POST_PHYSICAL_INVENTORY_DIFF` that mirrors the existing branches: completion requires a document number; simulated runs store no `external_document_id`.
4. **Hooking it up:** find where count approval and "Accept SAP quantity" apply the SmartStock adjustment. Look in `supabase/functions/count-approval-handler/index.ts` and in `src/app/(desktop)/actions/page.tsx`, which calls an RPC or function. After a successful adjustment from a **floor count**, call `enqueue_count_difference`.
   - Do **not** post when the user accepted SAP's quantity: SAP is already right in that case.
   - In the UI, replace the notice "does not post a document to SAP" with the real behaviour, by control state: "will be posted to SAP" when the control is on, "SAP posting is paused by an administrator" when it is off.
5. **Tests:** Deno tests for the adapter's request sequence (stub `fetch`, the way existing adapter tests do in `_shared/erp-adapter/*.test.ts`) and for the posting-worker success and missing-document cases, if the worker is testable; otherwise test the adapter only.

**Your files:**
- `0870_sap_count_posting.sql`;
- the erp-adapter files (`sap-adapter.ts`, `types.ts`, `base-adapter.ts`, `mock-adapter.ts`) and new tests beside them;
- `posting-worker/index.ts`;
- `count-approval-handler/index.ts`;
- `src/app/(desktop)/actions/page.tsx`.

---

## WP-B (Sonnet): batches and expiry, plus better SAP-difference explanations

**Problem 1.** `inventory_batches` (created in 0840) is never filled, so expiry cases, the FEFO screen and the morning-brief expiry list are always empty.

1. **`supabase/functions/erp-goods-receipt/index.ts`:** when a goods receipt item has a batch (`Batch`) and a shelf-life expiry date (`ShelfLifeExpirationDate`; SAP OData v2 dates arrive as `/Date(ms)/`):
   - Upsert into `inventory_batches` (tenant, store, material, batch_number, manufacturing_date if present, expiry_date, initial_qty, remaining_qty, uom).
   - Add a unique key on (tenant_id, store_id, material_id, batch_number) in the migration, so a re-run does not double the quantity.
   - Check what `fetchGoodsReceipts` in `sap-adapter.ts` selects, and the `GoodsReceipt` type in `types.ts`. If batch and expiry are not selected, add them. **Coordinate:** WP-A also edits `sap-adapter.ts`. Only touch `fetchGoodsReceipts` and the `GoodsReceipt` type, nothing else in that file.
   - Items without a batch or expiry are skipped (not every product is batch-managed). Count them in the function's response.
2. **First-expiry-first-out depletion on sale.** Add a migration `supabase/migrations/0880_batches_and_explanations.sql` with the SQL function `consume_batches_fefo(p_tenant uuid, p_store uuid, p_material uuid, p_qty numeric)`:
   - It reduces `remaining_qty` across active batches ordered by expiry_date, then created_at, marks a batch `sold` at zero, and never goes below zero.
   - Call it where sales are applied to stock. Find the projection path: `apply_projection_event_v2` in 0840 and/or `supabase/functions/projection-worker/index.ts`. Use the least invasive hook: a call from the worker after a SALE event has been applied, or an `AFTER INSERT` trigger on the table the sale lands in.
   - Returns add nothing back to a batch (the batch is unknown). Write-offs (damage, scrap) also consume FEFO.
   - Pick one hook, explain the choice in a comment, and make sure the same sale cannot be consumed twice (use the event id).

**Problem 2.** Reconciliation explains SAP differences only by unposted scraps. Returns and transfers in flight show as unexplained, and the console says "not tracked yet".

3. **`supabase/functions/_shared/reconciliation/` (`persist.ts` and the classify logic):** in addition to `pending_scrap_qty`, compute:
   - `pending_return_qty`: POS returns not yet in SAP. Use `pos_transactions` RETURN lines after the SAP checkpoint time, or whatever source the scrap logic uses for "not yet posted". Read how `pending` is computed and mirror it.
   - `in_transit_qty`: open stock transfers (`inventory_position.in_transit_qty`, or outbox `CREATE_STO_UB` rows not completed).

   Explained variance = scrap + returns + in transit, with signs considered. Store the new fields in `explanation`. Extend `persist.test.ts` and `classify.test.ts`.
4. **Reconciliation console (`src/app/(desktop)/admin/reconciliation/page.tsx`):** show the new explanation parts and remove "not tracked yet".

**Your files:**
- `erp-goods-receipt/index.ts`;
- in `sap-adapter.ts` and `types.ts`, `fetchGoodsReceipts` and the `GoodsReceipt` type only;
- `0880_batches_and_explanations.sql`;
- `projection-worker/index.ts`;
- `_shared/reconciliation/*`;
- `src/app/(desktop)/admin/reconciliation/page.tsx`.

---

## WP-C (Haiku): replenishment settings editor and tasks badge

**Problem 1.** There is no screen to edit `reorder_config` (per store × item replenishment settings). Migration 0860 already allows planners (`is_planner()`) to write it.

1. Create `src/app/(desktop)/admin/policies/item-settings/page.tsx`:
   - A store selector (from `useStoreContext`), a search box (SKU or description) and a paged table of `reorder_config` rows joined to `material_master` (sku, description). Load with `fetchAllRows` from `@/lib/live`, or page with `.range()`.
   - Editable columns:
     - `service_level_pct`: 50–99.9;
     - `lead_time_days`: 0–365, integer;
     - `review_period_days`: 1–90, integer;
     - `lead_time_variability_pct`: 0–200;
     - `fixed_safety_stock` and `fixed_reorder_point`: ≥ 0 or empty, where empty means use the dynamic calculation;
     - `auto_reorder`: boolean;
     - `auto_reorder_max_qty`: ≥ 0 or empty;
     - `min_confidence_score`: 0–100;
     - `auto_release_critical`: boolean;
     - `disable_weather_factor`, `disable_holiday_factor`, `disable_promo_factor`: booleans.
   - Validate on the client with these ranges and show the database error if the save fails. Save one row at a time with `supabase.from('reorder_config').update({...}).eq('id', id)` and set `updated_at`.
   - An "Add item" action: pick a material from `material_master` (search) that has no config row for this store yet, and insert a row with the defaults.
   - Only planners or admins can edit. Use `useStoreContext().verifiedRole` and compare with the roles `is_planner()` allows in `supabase/migrations/0860_admin_hardening_and_controls.sql`. Read that function and mirror the role list. Everyone else sees the table read-only, with a note.
   - Use `ErrorBanner`, `Loading` and `useLive` from `@/components/ui/Live` and `@/lib/live`, `PageHeader` from `@/components/domain/RoleGuard`, and `useToast`. Match the look of `src/app/(desktop)/admin/dead-letter/page.tsx`.
   - Log each save with `logActivity` from `@/lib/activity-log`. Check its signature.
2. In `src/app/(desktop)/admin/policies/page.tsx`, add a link or button "Edit item settings" to the new page.

**Problem 2.** The floor bottom navigation has no live count of open tasks.

3. In `src/components/layout/BottomNav.tsx`, show a badge on the Tasks item with the number of open tasks for the active store.
   - Reuse the existing hook `src/hooks/useFloorTasks.ts` if it exposes a list; otherwise run a head count query on the same table and filters the hook uses.
   - Hide the badge at 0, and show "99+" above 99.

**Your files:** `src/app/(desktop)/admin/policies/item-settings/page.tsx` (new), `src/app/(desktop)/admin/policies/page.tsx`, `src/components/layout/BottomNav.tsx`.

---

## Out of scope (still open after this plan)

- **STO posting to SAP:** it needs the transport-order API and a decision on order types.
- **A migration baseline from the live schema:** it needs `supabase db pull` against the real project.
- **Deployment and enabling the schedules:** done by the owner.

---

# Phase 2: implementing docs/DECISIONS.md

The ground rules above still apply. Read `docs/DECISIONS.md` first: it states the why, and when a choice is unclear, choose what keeps the store's figure right without creating false work.

## WP-D (Sonnet): POS-timing explanations and count posting that leaves SAP right

1. **Migration `0890_pos_cutoff_and_count_posting.sql`:**
   - Table `sap_pos_posting_watermarks` (tenant_id, store_id, last_pos_posting_at timestamptz null, source text `'SAP'`|`'CHECKPOINT'`, checked_at, PK tenant+store). RLS: tenant read, service-role write.
   - `ALTER TABLE automation_controls ADD COLUMN IF NOT EXISTS limit_value numeric`. Admins already write the table; check that the column grant or policy allows it. Seed `limit_value = 500` for `sap_post_count_differences` rows where it is null. The value is the count-difference value limit (decision 1).
   - `release_held_posting(p_id uuid, p_note text)`: admin only, `MANUAL_REVIEW` → `PENDING`. Audit it with `log_user_action`, following `retry_outbox_message` in 0860.
   - Mark the storage location used for sales: add `storage_locations.is_sales_location boolean default false` if it is not already there. Check the columns first.
   - If `enqueue_count_difference` (0870) needs changes for the new payload, use `CREATE OR REPLACE` here:
     - payload gains `counted_at` (the count's timestamp from the case or task) and `store_id`;
     - drop the bin-derived storage location; the worker decides it (decision 1).
2. **SAP adapter (`sap-adapter.ts`, targeted edits; another agent edits other methods at the same time):**
   - `fetchLatestPosPosting(plant): Promise<string|null>`: the latest material document with goods movement type 251 or 252 at the plant, using `API_MATERIAL_DOCUMENT_SRV`. Filter items by Plant and GoodsMovementType, order by posting date and time descending, top 1; read what the service exposes and look at how the GR read builds its queries. Return an ISO timestamp, or null when there is none.
   - In `postPhysicalInventoryDifference`:
     - Before the PATCH, GET the item and send its ETag in `If-Match` (fall back to `*` when there is none).
     - When the quantity is 0, send `PhysicalInventoryItemIsZero: true`.
     - Update the tests in `sap-physical-inventory.test.ts`.
   - A method (or reuse of `fetchStockBaselines` filtered by material) that returns unrestricted stock per storage location for one material at the plant.
3. **New `_shared/reconciliation/unposted.ts`:**
   - `getPosCutoff(db, adapter, tenantId, storeId)`:
     - Refreshes the watermark row from SAP at most once per reconciliation run.
     - When SAP has none, falls back to the position's `checkpoint_watermark` with source `CHECKPOINT`.
     - When the SAP read fails, uses the stored row, else the checkpoint, and reports the source.
   - `unpostedPosNet(db, tenantId, storeId, materialIds, from, to?)`: for each material, net units SAP has not been told about. That is sales and returns from `inventory_events` between the cutoff and `to`, with sales positive and returns negative (check the event types and the sign of `quantity_delta`). Skip quarantined, `INVALID` and `DUPLICATE` events, the same way `persist.ts` does now.
   - `pendingScraps(...)`: the existing buffered-scrap logic, moved here, with an optional `before` timestamp.
4. **Reconciliation (`persist.ts`, `classify.ts`, tests, `erp-reconciliation/index.ts`):**
   - Replace `pendingUnpostedReturns` and `inTransitQty` with `unpostedPosNet` (signed; it explains a variance in its own direction) plus pending scraps.
   - Keep `in_transit_qty` in `explanation` as information only, not counted as explained.
   - Store `pos_cutoff` and `pos_cutoff_source` in the run's explanation.
   - Update the tests.
5. **Posting worker, `POST_PHYSICAL_INVENTORY_DIFF` branch:**
   1. Resolve the target storage location: the store's `is_sales_location` row, else the connection's `defaultStorageLocation`.
   2. Read SAP unrestricted stock for the material in the plant's other storage locations.
   3. `counted_for_SAP = counted + unpostedPosNet(cutoff → counted_at) + pendingScraps(before counted_at)`, then target-location quantity = `counted_for_SAP − other locations`.
   4. If that is negative, or if the value `|counted_for_SAP − SAP plant total| × standard_price` exceeds `limit_value` (no price: hold), set the job to `MANUAL_REVIEW` with a `last_error_details` explanation that gives the numbers.
      - A job released by an administrator through `release_held_posting` must not be held again for value: record the release in the payload or details and check it.
   5. Otherwise post. Store the computed numbers in `last_error_details` or the completion details, so the posting can be audited.
6. **Verification:** deno check and deno test on everything touched; apply 0890 twice to sstest, with a SQL behaviour test inside a rolled-back transaction.

**Your files:**
- `0890_pos_cutoff_and_count_posting.sql`;
- `sap-adapter.ts` (only `postPhysicalInventoryDifference`, the new `fetchLatestPosPosting` and the per-location stock read);
- `types.ts` (new types only);
- `sap-physical-inventory.test.ts`;
- `_shared/reconciliation/*`;
- `erp-reconciliation/index.ts`;
- `reconciliation-engine/index.ts` if it needs it;
- `posting-worker/index.ts`.

## WP-F (Sonnet): batch backfill from SAP, and reversals

1. **SAP adapter (targeted edits; WP-D edits other methods):**
   - `fetchBatchStock(plant)`: unrestricted stock per material, batch and storage location from `A_MatlStkInAcctMod` (rows with a non-empty `Batch`).
   - `fetchBatchExpiry(materials, plant)`: `API_BATCH_SRV` `A_Batch` (or `A_BatchPlant`; check which carries `ShelfLifeExpirationDate` and `ManufactureDate`), batched with an `$filter` per chunk.
   - Add tests with a stubbed `fetch`, following `sap-stock.test.ts`.
2. **New Edge Function `supabase/functions/erp-batch-stock-sync/index.ts`:** the same auth pattern as `erp-goods-receipt` (service role or admin). For each store with a plant:
   - read batch stock and expiries;
   - for each SAP batch with an expiry, create the `inventory_batches` row when it does not exist (initial_qty = remaining_qty = SAP quantity); never change an existing row's quantity;
   - mark active SmartStock batches that SAP no longer holds as `sold`, but only batches created at least a day ago, so a receipt still in flight is not closed;
   - return counts.

   Register its schedule in the same way as the others in `0830_job_scheduling.sql` / `smartstock_enable_schedules`, using `CREATE OR REPLACE` in a new migration `0900_batch_sync_and_reversals.sql`. Read 0830 first.
3. **Reversals (movement 102) in `erp-goods-receipt` and `record_batch_receipt`:**
   - A reversal line reduces the batch it reverses (same batch number, store and material), at most to zero, recorded once per GR line in `inventory_batch_receipts`.
   - Replace `record_batch_receipt` with `CREATE OR REPLACE` in 0900 if its signature has to change (for example a signed quantity, or a movement type parameter).
   - Remove `skipped_reversal`; report `reversed`.
4. **Verification:** deno check and deno test; apply 0900 twice to sstest, with a behaviour test (receipt then reversal, and a backfill that creates no duplicates).

**Your files:** `sap-adapter.ts` (only the new batch methods), `types.ts` (new types only), new adapter tests, `erp-batch-stock-sync/` (new), `erp-goods-receipt/index.ts`, `0900_batch_sync_and_reversals.sql`.

## WP-G (Haiku): screens for the decisions

1. **`src/components/domain/AutomationControls.tsx`:** for `sap_post_count_differences`, show and let admins edit `limit_value`, labelled "Hold differences worth more than" (a number ≥ 0). Save it with the same upsert, and log it with `logActivity`. Update that control's running text: differences above the limit are held for an administrator on Failed SAP Work.
2. **`src/app/(desktop)/admin/dead-letter/page.tsx`:** for `MANUAL_REVIEW` rows, add a "Release to SAP" button that calls `supabase.rpc('release_held_posting', { p_id, p_note })` with a required note (at least 5 characters; reuse `ReasonDialog` from `@/components/ui/Live`). Show `last_error_details` numbers when present (`counted`, `counted_for_sap`, `target_storage_location`, `other_locations_qty`, `value`): render any numeric or string fields of `last_error_details` as a small key/value list.
3. **`src/app/(dashboard)/floor/count/[id]/page.tsx`:** make the instruction explicit: count every unit in the store, on the shelf, in the back room and on displays, because the count replaces the whole store's figure.
4. **`src/app/(desktop)/admin/reconciliation/page.tsx`:** wait until WP-D is merged. The planner will do this part.

**Your files:** `AutomationControls.tsx`, `admin/dead-letter/page.tsx`, `floor/count/[id]/page.tsx`.

---

# Phase 3: read-only to SAP except purchase requisitions (docs/DECISIONS.md, decision 0)

The ground rules at the top still apply. Read decision 0 first.

## WP-H (Sonnet): the SAP write policy

1. **`_shared/erp-adapter/sap-adapter.ts`, write guard:**
   - Add `private assertWriteAllowed(kind: 'PURCHASE_REQUISITION' | 'PURCHASE_ORDER' | 'GOODS_MOVEMENT' | 'PHYSICAL_INVENTORY')`.
   - The allowed kinds are `this.config.metadata?.sap_write_policy?.allow`, default `['PURCHASE_REQUISITION']`.
   - On refusal, throw a new `SapWriteNotAllowedError` (extends `NonRetryableError`, in `errors.ts`). The message says SmartStock is configured to write only purchase requisitions, and names the metadata key that would change it.
   - Call the guard first in `postInventoryMovements`, `postPurchaseOrder`, `postEmergencyPO` and `postPhysicalInventoryDifference`, and in `postPurchaseRequisition` / `executeBatchPR` with `PURCHASE_REQUISITION`. Check whether other methods write (POST/PATCH/MERGE/DELETE) and guard them too.
   - Add Deno tests.
2. **`erp-emergency-po/index.ts`:** no longer creates a purchase order.
   - Rename the behaviour to "urgent requisition" (keep the function name for compatibility).
   - Stage or reuse a `staged_prs` row with priority critical.
   - In level 1 (`purchasing_settings.mode = 'RECOMMEND'`, created by WP-I's migration 0910; treat a missing row as RECOMMEND), approve it and return `{status:'staged', staged_pr_id, note}`.
   - In level 2, send it immediately as a purchase requisition. Reuse the requisition path that `erp-batch-execute` uses for one item: read `erp-batch-execute` and share code through a small `_shared` module if needed, without changing its behaviour otherwise. Return `{status:'sent', staged_pr_id, erp_pr_number}`.
   - Respect the `sap_batch_execute` pause: if paused, stage only, and say so.
   - Also respect `auto_release_critical` as it does today, if that matters for this path; read `_shared/automation.ts`.
   - **API contract for the UI:** the response is `{ status: 'staged'|'sent'|'paused', staged_pr_id: string, erp_pr_number?: string, note?: string, error?: string }`.
3. **`sap-batch-sync/index.ts`:** it posts goods movements and purchase orders, so make it refuse with HTTP 410 and a JSON message ("SmartStock does not post goods movements or purchase orders to SAP; see docs/DECISIONS.md decision 0"). Leave the rest of the file in place but unreachable, or reduce it to the refusal. Prefer the reduction, but keep the header comment explaining why.
4. **`posting-worker/index.ts`:** jobs whose operation the policy refuses go to status `CANCELLED`, with `last_error_code = 'WRITE_NOT_ALLOWED'` and the message. They do not retry. Check that `CANCELLED` is a valid status (0350/0860).
5. **`count-approval-handler/index.ts`:** remove the `enqueue_count_difference` call. The response's `sap_posting` becomes `{status:'not_posted', note:'SmartStock does not post stock corrections to SAP'}`, or remove it if nothing in `src/` reads it. Check with grep and report it; do not edit `src/`.
6. **Verify:** deno check and deno test.

**Your files:**
- `sap-adapter.ts` and `errors.ts`, plus new tests;
- `erp-emergency-po/`, `sap-batch-sync/`, `posting-worker/` and `count-approval-handler/`;
- a new `_shared` module if needed.

## WP-I (Sonnet): purchasing levels 1 and 2 end to end

1. **Migration `0910_purchasing_levels.sql`:**
   - `purchasing_settings` table (`tenant_id` PK, `mode text not null default 'RECOMMEND' check in ('RECOMMEND','SAP_REQUISITIONS')`, `changed_by`, `changed_at`, `reason`). RLS: tenant read; writes only through the RPC.
   - `set_purchasing_mode(p_mode, p_reason)`: admin only, reason at least 5 characters. It upserts the row and audits through `log_user_action`.
   - `staged_prs`: allow a new status `raised_in_sap`. Check the existing status check constraint and extend it. Add columns `raised_by`, `raised_at` and `sap_reference text`.
   - `mark_raised_in_sap(p_staged_pr_id, p_sap_reference text default null)`: planner or manager roles (mirror who can approve in `procurement-actions`). Only `approved` → `raised_in_sap`. Audit it.
2. **`erp-batch-execute/index.ts`:**
   - In RECOMMEND mode, refuse live runs with 409: "Purchasing is in Recommend mode: raise approved requisitions in SAP and mark them Raised in SAP". Dry runs still work.
   - In SAP_REQUISITIONS mode, send only `approved` requisitions whose `approved_at >= purchasing_settings.changed_at`. Older approvals may already have been raised by hand, so they are left for a person to mark or re-approve; report how many were left.
3. **Reorder engine (`reorder-engine/` and `_shared/reorder-engine/`):**
   - Make sure quantities in `staged_prs` with status `staged`, `manager_review`, `approved`, `raised_in_sap` or `sent` count as already on order, so the same need is not recommended twice. Read how inbound or open quantities are computed today, and change only what is needed.
   - An item stops counting as on order when its goods receipt arrives, or after its lead time + review period has passed with no receipt. State which rule you implement.
   - Add tests.
4. **`procurement-actions`:** add an action `mark_raised` that calls the RPC (or performs the same checks) and returns `{status:'raised_in_sap'}`. Approval notes must match the mode: "Raise it in SAP and mark it Raised" (level 1) or "Sent to SAP in the next requisition batch" (level 2).
5. **UI: `src/components/domain/ProcurementCenter.tsx` and `src/lib/procurement.ts`, plus other procurement screens that call these:**
   - Show the current mode at the top. Admins change it through `set_purchasing_mode`, with a reason dialog (`ReasonDialog` from `@/components/ui/Live`).
   - **Level 1:**
     - approved rows get "Raised in SAP" (optional SAP number);
     - "Download approved as CSV" (columns: plant, store, SKU, SAP material, description, quantity, unit, vendor, needed-by date, SmartStock reference);
     - "Send to SAP" is hidden.
   - **Level 2:** "Send approved to SAP now" (the existing button).
   - **Urgent order** (`erp-emergency-po`): use the contract `{ status: 'staged'|'sent'|'paused', staged_pr_id, erp_pr_number?, note?, error? }` from WP-H, and stop showing a "PO number".
   - Show `raised_in_sap` rows with who, when and the reference.
6. **Verify:** deno check and deno test; apply 0910 twice to sstest, with a behaviour test; `npx tsc --noEmit -p .` and vitest.

**Your files:**
- `0910_purchasing_levels.sql`;
- `erp-batch-execute/`, `reorder-engine/`, `_shared/reorder-engine/` and `procurement-actions/`;
- `ProcurementCenter.tsx`, `src/lib/procurement.ts`, and any other procurement UI file you need. List them in your report.

## WP-J (Sonnet): opening stock from SAP

A new store's SmartStock figure starts at zero. The first SAP comparison would then flag every item, and every order recommendation would be wrong.

1. **New Edge Function `supabase/functions/erp-opening-stock/index.ts`:** admin only, the same auth pattern as `erp-batch-stock-sync`. Body: `{ store_id, dry_run? }`.
   - Read SAP unrestricted stock for the store's plant, summed over storage locations (`fetchStockBaselines`, stock type 01).
   - Map SAP materials to `material_master`; reuse the padded and unpadded matching used in `erp-reconciliation`.
   - For each material that SmartStock does **not** track yet at that store (no `inventory_position` row, or a row that has never had a checkpoint and has no events), apply an opening `SAP_CHECKPOINT` with SAP's quantity through the normal event path, so the ledger shows it. Read how `ingestion-gateway` and `projection-worker` accept events, and use the same insert into `inventory_events` that they process, with `source = 'SAP_OPENING_STOCK'` and an idempotency key `opening:<store>:<material>`.
   - **Never touch an item SmartStock already tracks.**
   - Return counts: `created`, `already_tracked`, `unmapped_sap_materials` (sample of 20), `zero_in_sap`.
   - `dry_run` returns the same counts without writing.
2. **Migration**, only if needed (`0920_opening_stock.sql`), for example an index or a uniqueness guard for the idempotency key.
3. **UI, `src/app/(desktop)/admin/stores/page.tsx`:** for admins, add a "Load opening stock from SAP" button per store card. It runs a dry run first, shows the counts, then confirms and runs it.
4. **Verify:** deno check and a deno test for the pure planning logic (put it in `plan.ts`, as `erp-batch-stock-sync` does); `npx tsc --noEmit -p .`; vitest.

**Your files:** `erp-opening-stock/` (new), `0920_opening_stock.sql` if needed, `src/app/(desktop)/admin/stores/page.tsx`.

## WP-K (Haiku): remove count posting from the screens

1. **`src/components/domain/AutomationControls.tsx`:**
   - Remove the `sap_post_count_differences` entry and its limit input.
   - Update the `sap_batch_execute` texts: running is "Approved requisitions are created in SAP (purchasing level 2)"; paused is "Nothing is sent to SAP; approved requisitions wait".
   - Keep the other controls unchanged.
2. **`src/app/(desktop)/actions/page.tsx`:** remove the code that reads the `sap_post_count_differences` control and the messages about SAP posting. The approval notice says: "This corrects SmartStock's figure. SAP is not changed; SAP stock corrections stay with your SAP stocktake process." After approval, the toast must not mention SAP posting.
3. **`src/app/(desktop)/admin/dead-letter/page.tsx`:** keep everything, but change the subtitle to "Purchase requisitions SAP refused or whose outcome is unknown, and earlier postings." Keep "Release to SAP".

**Your files:** exactly these three.
