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

### Build, tests, deployment
- Migrations renumbered to a 4-digit sequence (section 3).
- A single `next.config.js`. The ignored `next.config.ts` was merged in, with `optimizePackageImports` corrected.
- `npm test` (Vitest, 35 tests) and `npm run test:edge` (Deno, 42 tests) both pass. CI is in `.github/workflows/ci.yml`.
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
supabase db push                   # applies only 0820 and 0830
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

Jobs that create SAP documents (`erp-batch-execute`, `sap-batch-sync`) are deliberately not scheduled. Run them manually, with `dry_run` first, until UAT sign-off.

---

## 5. Still open

| Item | Why it is open | Effect on the demo |
|---|---|---|
| ~25 screens on sample data (Actions, Inventory, Reconciliation console, Replenishment, Insights, Manager analytics, admin screens, `/demo`) | Need new queries and, for some, new backend views | Labelled "Simulated data"; covered in Part B of the demo script |
| STO posting to SAP | Needs SAP's stock-transport-order API; not implemented | Do not claim it |
| Count-difference posting to SAP | Needs `API_PHYSICAL_INVENTORY_DOC_SRV`; not implemented | Do not claim it |
| Migration files cannot rebuild the schema from scratch | Schema drift (section 3) | None for the demo; blocks staging/DR from migrations |
| `docs/LOAD_TEST_RESULTS.md` figures | No raw results or run logs in the repository to reproduce them | Do not quote them |
| Supabase URL/key fallback in `src/lib/supabase.ts` | Kept so the deployed site keeps working if Netlify env vars are missing (the key is a public publishable key) | Set `NEXT_PUBLIC_SUPABASE_*` in Netlify, then the fallback can be removed |
| Sample admin screens contain a real name and email (`/admin/users`, `/admin/roles`) | Sample content | Replace before showing those screens to an outside audience |
