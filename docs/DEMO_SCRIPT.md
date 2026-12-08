# SmartStock — Demonstration Facilitator Guide

This demo has two parts, and the audience should always know which one they are watching:

- **Part A — Live on SAP.** Everything shown comes from your SAP system through SmartStock. Only claim what is listed here.
- **Part B — Product vision (simulated).** Workflows that are designed but not yet connected end to end. Every such screen carries a violet **"Simulated data"** banner; say so out loud.

Do not mix them. If someone asks "is this real?" during Part B, the answer is "no, this is the designed workflow on sample data".

---

## Before the demo (checklist)

Complete these on the day before. Details are in [`DEMO_READINESS.md`](./DEMO_READINESS.md).

1. Migrations `0820_security_hardening.sql` and `0830_job_scheduling.sql` are applied.
2. Demo users exist and have been **provisioned by an admin** (tenant + role in `app_metadata`). Self-registered users see nothing until provisioned.
3. The SAP connection has passed **preflight** (`/admin/integrations/onboarding`) with no BLOCKED verdict, and a config profile has been **activated** by an integration admin.
4. At least one successful `erp-master-sync` run has loaded materials and stock baselines for the demo plant(s).
5. If the dashboard should show alerts, `reorder-engine` has run after the sync.
6. For A5/A6: the demo store exists in `stores` with its SAP plant code (`sap_plant_code`), the active SAP profile maps that plant (`plant_map`), the presenter is a `store_manager` (or admin), and a second user with role `floor_staff` exists for the count.
7. You know which SAP system you are pointing at. The **Emergency PO** button creates a real purchase order in that system.

---

## Part A — Live on SAP (about 20 minutes)

### A1. Connecting to SAP safely — `/admin/integrations/onboarding`
- **Show:** run the preflight against the SAP system.
- **Say:** *"Before SmartStock writes anything, it runs a read-only discovery against SAP: services, authorizations, plants, and field availability. The result is a reviewed, versioned configuration profile. Only an integration admin can activate it, and only with a written confirmation."*
- **True because:** `erp-preflight` performs read-only checks; `apply_erp_config_profile` refuses non-admins and BLOCKED runs.

### A2. Master data and stock from SAP — `/ledger`
- **Show:** the inventory ledger for the demo plant after the sync.
- **Say:** *"These materials and quantities come from SAP via the standard OData services (API_PRODUCT_SRV, API_MATERIAL_STOCK_SRV). SmartStock never invents a plant, unit or price: if SAP doesn't provide it, the field stays empty."*
- **Note:** unit value is shown only when SAP supplies it. Empty is expected, not a bug.

### A3. Integration health — `/admin/integrations`
- **Show:** connection status, last sync, last error, outbox counts.
- **Say:** *"Operations sees exactly what the integration did. Unknown values say 'No telemetry available' rather than showing a made-up number."*

### A4. Safe writes to SAP — `/dashboard` → Emergency PO (only if agreed beforehand)
- **Show:** approve one replenishment alert and create an emergency PO.
- **Say:** *"Writes go to SAP exactly once. If the network drops after SAP commits, SmartStock marks the job OUTCOME_UNKNOWN and checks SAP before doing anything else. It never blindly retries and creates a duplicate."*
- **Warning:** this creates a **real PO** in the connected SAP system. Use a test system or agree with the SAP team first.

### A5. Stock comparison with SAP — `/admin/reconciliation`
- **Show:** choose the demo store, select **Run SAP comparison**. The console shows matched, explained and unexplained items, then open one difference.
- **Say:** *"SmartStock reads SAP's unrestricted-use stock for the store's plant and compares it item by item with its own figure. A difference caused by damage we have recorded but SAP hasn't posted yet is explained automatically. Everything else becomes a case for the store, with its value when SAP gives us a price."*
- **True because:** `erp-reconciliation` reads `A_MatlStkInAcctMod`, writes `inventory_reconciliations`, and opens one `SAP_VARIANCE` case per item (re-runs update the case, never duplicate it).
- **Note:** SAP materials that are not yet in SmartStock's material master are listed in a warning, not compared. Run the master data sync first.

### A6. From exception to corrected stock — `/actions` → `/floor` → `/actions`
- **Show:** in Actions, open a "Difference with SAP" case and select **Create count task**. On a phone (or a second window) signed in as floor staff, open `/floor`, start the count and submit a number. Back in Actions (refresh), the case now says *Needs My Approval*; approve it.
- **Say:** *"The counter never sees the expected quantity, so the count is honest. If it matches, the case closes by itself. If not, the manager sees the difference and approves the correction, and every step is on the case history."*
- **Alternative:** **Accept SAP quantity** sets SmartStock to SAP's figure without a count, for items where SAP is trusted.
- **Do not say** that the correction is posted to SAP. It changes SmartStock's stock only; the confirmation dialog says so.

---

## Part B — Product vision (simulated, about 10 minutes)

Use the storyboard at **`/demo`**. Introduce it like this: *"This is the end-to-end flow we are building towards. It runs on sample data."*

| Step | Storyboard content | Status today |
|---|---|---|
| 1 | Morning SAP baseline | **Real capability**, shown live in A2 |
| 2 | POS sales update the digital twin | Implemented for Shopify/Square/Lightspeed/Clover webhooks; **needs a connected POS** for a live demo |
| 3 | Stockout risk and lower confidence create a count task | **Real** for SAP differences (A5/A6). Stockout and confidence cases come from `case-engine` / `confidence-engine` once they are scheduled |
| 4 | Floor count recorded as an observation | **Real** (A6) |
| 5 | Manager approves count adjustment | **Real in SmartStock** (A6). **Posting the difference to SAP is not implemented** (needs `API_PHYSICAL_INVENTORY_DOC_SRV`) |
| 6 | Recommend an inter-store transfer (STO) | Recommendation logic exists; **posting an STO to SAP is not implemented** |
| 7 | OUTCOME_UNKNOWN recovery for the STO | Recovery is **real for material documents and POs** (A4). For STOs it is illustrative, since STO posting does not exist yet |
| 8 | Intraday checkpoint reconciles | Reconciliation is real (A5), run on demand or nightly once schedules are on; the storyboard figures are sample data |

**Do not say** that SmartStock posts stock transfers or count adjustments to SAP today.

---

## Questions you are likely to get

- **"Is the €38,200 protected revenue real?"** No. The manager and executive analytics screens are simulated, and they say so.
- **"Can it run without SAP?"** Only on a development project with `ALLOW_MOCK_ERP=true`. In this environment SmartStock refuses to run SAP jobs without an active SAP configuration, so sample data cannot leak into real tables.
- **"Who can see what?"** Each user sees only their own tenant's data. This is enforced in the database (row-level security), not just in the UI.
