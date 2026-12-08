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
