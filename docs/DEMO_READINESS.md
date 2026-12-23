# SmartStock — Demo Readiness and Go-Live Operations

This guide covers what changed in the demo-readiness pass, what operators must do before a demo on the real SAP system, and what is still open.

---

## 1. What changed

### Security
| Area | Before | Now |
|---|---|---|
| Tenant / role source | Read from `user_metadata`, which any signed-in user can edit for themselves | Read only from `app_metadata` (set by admins or `auth-store-claims`) |
| Signup | Users chose their own role (including `system_admin`) and store | Signup records name only; an admin assigns tenant, role and stores |
| Table access | Many policies were `USING (true)` for everyone, including anon. ~25 tables had no RLS at all. `erp_configurations` (SAP connection) was readable and writable with the public key | RLS on every public table; tenant isolation for signed-in users; service role for Edge Functions; read-only for tables without a tenant column |
| Views | Ran with owner rights, bypassing RLS; two were granted to anon | `security_invoker = true`; no anon access |
| Privileged DB functions | Executable by anon; bypassed tenant isolation | Business functions run as the caller; the SAP posting reconciler is service-only; nothing is executable by anon |
| SAP profile activation | Any signed-in user of the tenant | Integration/system admins only |
| Edge Functions | `gdpr-delete`, `gdpr-export`, `erp-seed-trigger`, `auth-store-claims`, `count-approval-handler`, `pwa-offline-sync` and 9 workers had no auth check. Anyone with the public key could ban users or put themselves in any tenant | All require auth. Workers are service-only; GDPR erasure and SAP seeding are admin-only; count approval requires a manager and records the real approver; claims enrichment requires tenant membership |
| Login | Redirected to the dashboard when the auth server was unreachable | Shows an error |
| App routes | No protection | Signed-out visitors are sent to `/login` |

### Data honesty
- Removed silent fallbacks to sample data on the dashboard, ledger, FEFO, dead-letter queue, inventory timeline, floor tasks, count list, and live inventory. Empty means empty; failures show an error.
- Removed invented values: unit prices derived from SKU digits, default 95% confidence / "MATCHED", invented ABC class and count age, and the fake `/api/daily-count-list` route.
- Screens that still use built-in sample data show a violet **"Simulated data"** banner. The list is in `src/components/domain/SimulatedDataBanner.tsx`.
- The audit log and profile menu now show the signed-in user instead of a hardcoded name.
- SAP jobs no longer fall back to the mock SAP adapter when no SAP connection is configured. Previously they would write invented stock into real tables. Set `ALLOW_MOCK_ERP=true` only on development projects.

### Bugs fixed along the way
- **The app crashed on every page in Chromium-based browsers.** `PerfTracker` passed both `type` and `entryTypes` to `PerformanceObserver.observe()`, which throws. This came in with commit `11ab277`. Telemetry observers are now fault-tolerant.
- Sidebar badges showed fixed numbers (12, 6, 5, 4, 3, 2) and the avatar showed fixed initials. Both are removed or derived from the signed-in user.
- The floor count list and the FEFO page read the wrong response key, so they never showed live data.
- Offline damage logs were sent to a URL that does not exist, so they never synced.
- Events dated more than 30 days in the future are now rejected.
- Pre-existing type errors in `auth-store-claims` and the analytics export sink.

### Live Actions inbox, Reconciliation console and floor counts
These screens now run on live data (the "Simulated data" banner is gone from `/actions`, `/admin/reconciliation`, `/floor` and the count sheet):

- **Reconciliation console**: the latest comparison per store and item from `inventory_reconciliations`. Managers and admins can **Run SAP comparison** for a store.
- **`erp-reconciliation`** now compares per item and persists its results. Before, it only logged a store total. It maps SAP material numbers to the material master, including zero-padded numbers, and compares them with SmartStock's estimated on-hand (previously sellable quantity). It explains differences covered by unposted scraps and opens or updates one `SAP_VARIANCE` case per item. Value is quantity × SAP standard price, and stays empty when SAP has no price (it was previously invented at €15 a unit).
- **Actions inbox**:
  - Open cases, prioritised by a stated rule: severity, then due date, then value.
  - Actions: create a count task, assign to me, resolve, or dismiss with a note.
  - Manager-only actions: accept the SAP quantity, and approve or reject a count.
  - Before acting, it checks that the case hasn't changed since you opened it.
- **Floor**: count tasks appear on `/floor`. The count is blind (no expected quantity). A matching count closes the case; a difference goes to the manager for approval. Approval runs `count-approval-handler`, which corrects SmartStock's stock and **does not post to SAP**.
- Who can do what is enforced server-side: running a comparison and approving need `store_manager`, `district_manager`, `regional_manager` or an admin role.

### Business logic and calculations on live stock
Every planning engine now reads the event-sourced stock (`inventory_position`) through a new view, `v_inventory_planning` (migration `0840`). Before, most of them read the retired `live_inventory_ledger`. Missing inputs give an empty figure rather than an invented one.

- **Projection worker** (turns stock events into positions):
  - Claims queue items atomically, so two workers never apply the same event.
  - Writes through `apply_projection_event_v2` with an optimistic version check, and retries on conflict.
  - The old fallback write after an error was removed. It could count an event twice.
  - Takes SKU and name from the material master (no more "SKU-AUTO").
  - Keeps the SAP checkpoint watermarks, and requeues items a crashed worker left behind.
  - Replay is paginated and skips duplicate and invalid events.
- **Sales history and velocity**:
  - Sales come from `inventory_events` (sales minus reversals), over complete days only.
  - Days with no sale count as zero, not as missing.
  - SAP stock-out days are left out of the average.
  - `demand-forecast` and `forecast-evaluation` use the same history; they used to read `inventory_movements`, which POS no longer writes to.
- **Safety stock**: the service-level z-score is now computed for any level (95% → 1.645, 98.5% → 2.17), not looked up in a short table. Order rounding supports fractional pack sizes, and the minimum order quantity is rounded to a whole pack.
- **Reorder engine**:
  - One alert per store and item: a later run updates it instead of adding another.
  - An open alert whose stock has recovered is dismissed.
  - An alert that already has a staged requisition is not staged again.
- **Store-to-store transfer suggestion**: a sister store keeps the larger of its reorder point and safety stock. Before, it kept the sum of both, so safety stock was counted twice. It must also be healthy and have a confidence score of at least 70. Transfer cost is no longer shown as €0.
- **Case engine**: it used invented figures (€420 exposure, 48 units, €12.50 per expiring unit, a fake tenant and store) and read a table that does not exist. Now:
  - Stock-out cases come from the planning view. Exposure is lead-time demand that stock cannot cover × standard price. The suggested quantity is velocity × (lead time + 7 days) + safety stock − available.
  - Expiry cases come from `inventory_batches`, with first-expiry-first-out demand at the current sales rate.
  - It runs for every tenant, updates the case already open, and resolves unassigned cases once the risk has gone.
- **Confidence engine**:
  - Real signals replace flags that were always "false":
    - events not yet applied, or failed;
    - feed sequence gaps in the last 7 days;
    - damage/expiry write-offs above 3× the item's usual weekly rate.
  - One uncertainty case per item, with SKU and due date, instead of a new one on every run. It is resolved when confidence recovers. Results are paginated.
- **FEFO (expiry) transfers**: one suggestion per batch. The excess is split across target stores without exceeding it, and the value at risk is counted once. Before, it was added again for every target store. The "Transfer" button no longer claims a transfer was dispatched: SmartStock does not post stock transport orders.
- **Morning brief**:
  - Reads live stock and real batch expiry.
  - Lists orders sent to SAP as orders, not as "incoming today".
  - Reports `no_phone` or `not_configured` instead of claiming it sent to a placeholder number.
  - Its store columns did not exist, so every run failed; `0840` adds them.
- **Offline PWA sync**: damage logs and counts made offline were written to the retired `inventory_movements` table, so they never changed stock. They now go through the ingestion gateway as `DAMAGE` and `PHYSICAL_COUNT` events, deduplicated per item.
- **Barcode scan screen**: every scan was silently queued as a *damage write-off*. Scanning is now a lookup only. Damage is recorded only from the damage screen.
- **Ad-hoc cycle count (`/floor/count`)**:
  - The insert always failed: wrong columns, and a security policy that could never match.
  - The count now starts at 0 (blind) and records who counted.
  - It does not change stock. A difference is applied only through an approved count task.
  - The count recommendation list now runs on live stock and includes counts applied through count tasks.
- **Ingestion gateway (security)**: a signed-in user could post events into another tenant by putting its `tenant_id` in the body. The body's tenant must now match the caller's.
- `calculate-contextual-velocity`, an unused prototype built on invented inputs, now answers 410 Gone. `projection-comparator` needs a real tenant and compares per store.

### SAP stock read fixed (affects master sync, ATP and reconciliation)
- Stock was read from `A_MaterialStock` filtered by `Plant`. In standard S/4HANA, `Plant`, storage location, stock type and quantity are fields of `A_MatlStkInAcctMod`. `A_MaterialStock` is keyed by material only, so the plant filter would probably be rejected. Preflight also required these fields on `A_MaterialStock`, so it would probably have blocked a correctly configured system.
- Separately, every stock quantity was read as **0** because of a coding error, so baselines from `erp-master-sync` would have loaded zero stock.
- Both are fixed and covered by tests, but **check them against your SAP system**: re-run preflight after deploying.
- `reconciliation-engine` no longer accepts a tenant from the request body for user callers. It explains scraps in the right direction (SAP is higher until the scrap posts) and finds them by the store's plant code; before, it matched the store UUID against the plant code, so it never found any.
- `count-approval-handler` no longer marks a case resolved when the stock adjustment was rejected.

### Store context
Users provisioned the documented way (`app_metadata.tenant_id` only) now get their tenant and role in the app. Their store list is loaded from `stores`. Previously the app ignored them unless `auth-store-claims` had run, and it showed three sample stores.

### Every screen on live data (migration 0860, admin-users function)
- All screens read Supabase. The only scripted screens are `/demo` (labelled "Simulated data") and the preview on the public landing page (labelled "Illustrative preview — sample data").
- Reports compute from live tables: sales from `pos_transactions`, stock position, count variance, task completion, stockouts and transaction errors.
- Admin screens are live:
  - **Users:** invite people, change their role, store access and active status through the `admin-users` Edge Function. Every change is audit-logged, and you cannot lock yourself out.
  - **Roles:** the permission matrix is stored in `role_module_permissions`.
  - **Master data:** org structure, categories and stores are edited as master-data tables.
  - **Monitoring:** the POS control tower, quarantine (map, replay or ignore), unknown barcodes, failed SAP work (re-queue or close with a document number) and context feeds.
- **Automation controls** (`automation_controls`) are real switches that the engines check:
  - pausing `auto_reorder` stops the reorder engine from creating proposals;
  - pausing `auto_release_critical` forces critical orders into the batch;
  - pausing `sap_batch_execute` makes `erp-batch-execute` refuse live runs (HTTP 423).
  - A paused control needs a reason. If the controls cannot be read, the engines treat them as paused.
- The activity log is the server `audit_log`, written with `log_user_action`. The transaction log is `transaction_log`.
- The floor scanner resolves real codes against the catalogue: GS1-128 and DataMatrix (GTIN, lot, expiry, weight), variable-weight EAN-13, barcode aliases, EAN/GTIN, then SKU. Unknown codes go to `unknown_barcodes`, and the back office links them to products.
- Security in 0860:
  - Clients can no longer write membership and store-assignment tables, which could previously be used to grant yourself a role.
  - Clients can no longer write stock, the outbox or event tables.
  - Master data is admin-write only. Replenishment settings can be written by planners only.
  - The SAP credentials column (`erp_configurations.auth_config`) is no longer readable from the browser.
  - Replaying quarantined POS events needs an administrator.
- Fixed: `erp-goods-receipt`, `erp-master-sync` and `erp-batch-execute` wrote the text `default-mock` into uuid columns, so those inserts failed.

### What SmartStock does with SAP (decision 0; migrations 0870–0920)
SmartStock reads SAP and keeps its own live stock figure. The only thing it ever writes to SAP is a purchase requisition, and only in purchasing level 2. See `docs/DECISIONS.md`, decision 0.

- **Purchasing levels** (Procurement screen; an administrator switches them, with a reason):
  - **Level 1, Recommend (default).** SmartStock recommends what to order, how much and by when, and planners and managers approve. Buyers raise approved requisitions in SAP and mark them "Raised in SAP", optionally with the SAP number. Approved requisitions can be downloaded as CSV. Nothing is written to SAP.
  - **Level 2, SAP requisitions.** Approved requisitions are created as purchase requisitions in SAP, urgent ones immediately and the rest in the batch.
    - Approvals made before the switch are not sent automatically, because they may already have been raised by hand. A manager releases them with "Send to SAP (approved before switch)".
    - "Sending requisitions to SAP" under Automation controls pauses it.
- **Urgent requisitions** replace emergency purchase orders: SmartStock never creates a purchase order.
- **No double ordering.** Approved, raised and sent requisitions count as on order until their goods arrive. A partial delivery leaves the remainder on order. If lead time plus review period passes with no receipt, the item is recommended again so a person looks at it.
- **Every other SAP write is refused** by the connector: stock corrections, scrap, purchase orders, transfers and goods movements. Enabling one needs a deliberate entry in `erp_configurations.metadata.sap_write_policy.allow`. `sap-batch-sync` is retired (HTTP 410). The count-posting code from 0870/0890 is dormant.
- **Opening stock from SAP.** Stores → "Load opening stock from SAP" loads each item's starting figure once, with a preview first. Items SmartStock already tracks are never touched. Load a new store before its tills go live.
- **The SAP figure never overwrites SmartStock's automatically.** Only a manager's "Accept SAP quantity" does. Approving a count corrects SmartStock only; SAP stock corrections stay with your SAP stocktake process.
- **Reconciliation** shows where SAP and SmartStock disagree, explained by scraps and POS sales and returns SAP has not received yet. In-transit stock is shown but explains nothing.
- **Batches and expiry.**
  - SAP goods receipts create batches with expiry, and reversals reduce them.
  - `erp-batch-stock-sync` loads existing SAP batches nightly once schedules are on.
  - Sales and write-offs use up the earliest-expiring batch first.
- **Counts.** Floor counts are whole-store counts. A partial count is recorded but needs a full recount.
- **Replenishment settings** per store and item are edited at `/admin/policies/item-settings`.
- **SAP plants.** Plant codes of up to 4 characters work without a `plant_map` entry.

### Build, tests, deployment
- Migrations renumbered to a 4-digit sequence (section 3).
- A single `next.config.js`. The ignored `next.config.ts` was merged in, with `optimizePackageImports` corrected.
- `npm test` (Vitest, 42 tests) and `npm run test:edge` (Deno, 131 tests) both pass. CI is in `.github/workflows/ci.yml`.
- `.env.example`, `supabase/config.toml`, and opt-in job scheduling (`0830_job_scheduling.sql`).
- CLI and Netlify local state (`supabase/.temp`, `.netlify`) are no longer committed.

---

## 2. Provisioning users (required before anyone can see data)

Users now get their tenant and role from `app_metadata`. Set them as an admin in the Supabase SQL editor:

```sql
-- Assign a user to a tenant with a role
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
    || jsonb_build_object('tenant_id', '<tenant-uuid>', 'role', 'store_manager')
where email = 'manager@example.com';
```

Roles in use: `floor_staff`, `store_manager`, `district_manager`, `regional_manager`, `buyer`, `auditor`, `tenant_admin`, `integration_admin`, `system_admin`.

For store-level permissions, add rows to `user_tenant_memberships` and `user_store_assignments`, then call `auth-store-claims` (service role, or the user refreshing their own claims). Users must **sign out and back in** after a change so their token picks it up.

Migration `0820` backfills `app_metadata.tenant_id` for existing users from their old `user_metadata`. It copies roles only when they are **not** admin roles: grant admin roles explicitly with the SQL above. Review existing admins, since anyone could previously have self-assigned one:

```sql
select email, raw_app_meta_data->>'role' as app_role, raw_user_meta_data->>'role' as self_claimed_role
from auth.users order by 2 nulls last;
```

---

## 3. Applying migrations to the existing project

**Shortcut:** `scripts/deploy-supabase.sh` does all of this section, plus the Edge Function deploy, and asks for confirmation at each step. It detects which migration-history state the project is in. Alternatively, run the **Deploy to Supabase** GitHub Actions workflow. It needs the repository secrets `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD`, and it only appears in the Actions tab once the workflow file is on the default branch. The manual steps below are for reference.

Migration files were renamed from `NN_name.sql` to `NNNN_name.sql`. The old names had a duplicate version (`73`) that blocks `supabase db push`, and the `018`–`023` files sorted before the tables they depend on. **The SQL inside the existing files is unchanged.**

The live database was built partly through the SQL editor, so its migration history may be empty or partial. Before pushing:

```bash
supabase link --project-ref <project-ref>
supabase migration list            # see what the remote thinks is applied
```

If the remote lists old versions (`01`, `02`, … `81`), mark them reverted and record the new numbers as applied. This changes only the history table, not the schema:

```bash
supabase migration repair --status reverted 01 02 03 04 05 06 07 08 09 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 018 019 020 021 022 023 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 69 70 71 72 73 74 75 76 77 78 79 80 81
supabase migration repair --status applied 0010 0020 0030 0040 0050 0060 0070 0080 0090 0100 0110 0120 0130 0140 0150 0160 0170 0180 0190 0200 0210 0220 0230 0240 0241 0242 0243 0244 0245 0246 0250 0260 0270 0280 0290 0300 0310 0320 0330 0340 0350 0360 0370 0380 0390 0400 0410 0420 0430 0440 0450 0460 0470 0480 0490 0500 0510 0520 0530 0540 0550 0560 0570 0580 0590 0600 0610 0620 0630 0640 0650 0660 0670 0680 0690 0700 0710 0720 0730 0735 0740 0750 0760 0770 0780 0790 0800 0810
supabase db push                   # applies 0820 to 0920
```

If the history is empty, run only the `--status applied` line. Apply `0820` in a quiet period: users must be provisioned (section 2) right after, or they will see empty screens.

### Known issue: the migration files do not rebuild the live schema from scratch
Replaying all migrations on an empty database fails in 9 files, for example `live_inventory_ledger` is a table in `0010` but treated as a view in `0220`, and `inventory_movements` lacks a `tenant_id` column that later files expect. This was already true under the original numbering (13 failures then; the renumbering fixed 4). The files have drifted from the live database. Fix: generate a baseline from the live schema with `supabase db pull`, then keep new changes as incremental migrations. This is needed before creating a staging or DR copy from migrations. It does not block the demo on the existing project.

---

## 4. Turning on scheduled jobs (after SAP preflight passes)

Nothing runs on a schedule until you enable it:

```sql
select vault.create_secret('https://<project-ref>.supabase.co', 'smartstock_project_url');
select vault.create_secret('<service-role-key>', 'smartstock_service_role_key');
select public.smartstock_enable_schedules('<tenant-uuid>');   -- master sync every 30 min, GR hourly, reconciliation nightly, workers
select public.smartstock_disable_schedules();                  -- stop all
```

Planning runs through the day (`0970`): sales averages, forecasts, forecast
scoring and reordering each take a few items not yet done today, and
reordering waits for that item's forecast. At the default batch sizes that is
about 4,300 forecasts a day; raise `limit` in the job body if you have more
store-item pairs. Progress and errors are in `planning_job_state`. Items with
`auto_reorder` on get requisitions staged automatically.

Jobs that create SAP documents (`erp-batch-execute`, `sap-batch-sync`) are deliberately not scheduled. Run them manually, with `dry_run` first, until UAT sign-off.

---

## Loading sales history before go-live

Forecasts need 16 weeks of sales. Load older sales with the `sales-history-import`
function: one total per item and store-local day, as CSV
`sku,date,units_sold,units_returned` (at most 10,000 rows per request). It never
changes stock. Set each store's time zone first (Admin → Stores). Imported days on
or after the store's first live sale are ignored.

```bash
node scripts/import-sales-history.mjs sales.csv <store-id> <tenant-id> --dry-run
```

---

## 5. Still open

| Item | Why it is open | Effect on the demo |
|---|---|---|
| Batches exist only for receipts from now on | Stock received before 0880 has no batch record; reversed receipts (movement 102) are skipped | Expiry lists fill as new SAP goods receipts arrive |
| Stock never shown below zero | `estimated_on_hand` is kept at ≥ 0 by design (a property test requires it), so a sale past zero is absorbed rather than shown as negative stock | A count or SAP comparison corrects it; mention if asked |
| Migrations `0840` to `0920` and the changed Edge Functions must be deployed | They add the planning view, the read policies for the live screens, automation controls, admin RPCs and the `admin-users` function. Functions changed: `erp-opening-stock` (new), `erp-batch-stock-sync` (new), `erp-emergency-po`, `sap-batch-sync` (retired), `erp-batch-execute`, `erp-reconciliation`, `procurement-actions`, `posting-worker`, `count-approval-handler`, `projection-worker`, `admin-users`, `auth-store-claims`, `reorder-engine`, `erp-batch-execute`, `pos-replay-quarantine`, `erp-goods-receipt`, `erp-master-sync` | Screens show a load error until deployed. Run `scripts/deploy-supabase.sh` |
| Inviting users by email | `admin-users` uses Supabase `inviteUserByEmail`, which needs SMTP and the site URL / redirect URLs set in Supabase Auth settings | Without SMTP, create the user in the Supabase dashboard and then grant access in `/admin/users` |
| Scheduled jobs are off until enabled | Section 4 | Feeds, POS health and context stay empty until the jobs run |
| `/demo` is a scripted storyboard | By design | Labelled "Simulated data" |
| Assumptions in the SAP-difference explanations | POS returns are assumed to reach SAP only through its stock snapshot. `in_transit_qty` is assumed to be stock SAP has moved but the store has not received | Check against how your SAP handles returns and in-transit stock |
| STO posting to SAP | Needs SAP's stock-transport-order API; not implemented | Do not claim it |
| SAP system time zone | SAP returns creation times without a zone; they set the POS cutoff used to explain differences. Set `erp_configurations.metadata.sap_defaults.systemTimeZone` (for example `Europe/Amsterdam`); without it they are read as UTC | Explanations are off by the offset until set |
| Purchase requisition creation not yet tested against your SAP | Level 2 uses SAP's purchase requisition API | Stay on level 1 until a test requisition succeeds in the sandbox |
| Opening stock and SAP reads not yet run against your SAP | Stock, batch, goods-receipt and POS-posting reads are built to SAP's published APIs | Run opening stock with the preview in the sandbox first and check the counts |
| Opening stock and a till sale in the same instant | The opening figure can overwrite a sale recorded at the same moment | Load opening stock before the store's tills go live |
| Batch expiry source | `API_BATCH_SRV` `A_Batch` `ShelfLifeExpirationDate`, not checked against your system's metadata | Run `erp-batch-stock-sync` once in the sandbox and check the counts it returns |
| Migration files cannot rebuild the schema from scratch | Schema drift (section 3) | None for the demo; blocks staging/DR from migrations |
| `docs/LOAD_TEST_RESULTS.md` figures | No raw results or run logs in the repository to reproduce them | Do not quote them |
| Supabase URL/key fallback in `src/lib/supabase.ts` | Kept so the deployed site keeps working if Netlify env vars are missing (the key is a public publishable key) | Set `NEXT_PUBLIC_SUPABASE_*` in Netlify, then the fallback can be removed |
