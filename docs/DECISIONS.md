# SmartStock: what it is for, and the decisions that follow

## The crux

SAP is the retailer's book of record for stock, but at store level it is always behind and often wrong:
- POS sales reach SAP in batches, usually overnight.
- Damage and scrap are posted late or never.
- Counts are rare.

Every decision taken on SAP's figure inherits that error: replenishment, availability promises and write-offs.

SmartStock exists to give each store **one stock figure it can act on now**, and to **keep SAP honest without making work**:

1. **Live position.** SmartStock applies every POS sale, return, receipt and write-off as it happens, so its figure is current while SAP's is not.
2. **Trustworthy differences.** It compares against SAP and separates differences it can explain (timing: things SAP has not been told yet) from genuine ones. Only genuine ones become count tasks. Every false alarm costs a person's time and erodes trust in the tool.
3. **Closed loop.** A count corrects SmartStock and, once switched on, SAP, so the next comparison starts clean. Orders are then computed on stock that is right.
4. **Waste.** Knowing which batch expires first, so it is sold, moved or marked down before it is written off.

So the test for every decision below is: **does it make the store's figure more right, without generating work that is not real?**

---

## Decision 0 (overrides parts of 1 and 2): SmartStock reads SAP, and writes only purchase requisitions

Agreed with the product owner on 2026-12-08. SmartStock is a real-time stock keeper and demand predictor whose output is a timely purchase decision.

- **From SAP it reads:** products, prices, vendors, goods receipts, open purchase orders, stock and batches.
- **It keeps its own figure.** The stock figure is built from POS sales and returns, SAP goods receipts, damage and floor counts.
  - It sets each item's opening stock from SAP once.
  - After that, SAP's figure never overwrites it automatically. Only a manager's explicit "Accept SAP quantity" does.
  - SAP's figure is used to show drift.
- **It writes to SAP only purchase requisitions, and only in level 2.**
  - **Level 1, "Recommend" (the default):** SmartStock recommends what to order, how much and by when. A planner approves the recommendation. A buyer raises it in SAP and marks it "Raised in SAP", optionally with the SAP number. Approved recommendations can be downloaded as CSV. Nothing is written to SAP.
  - **Level 2, "SAP requisitions":** approved recommendations are created as purchase requisitions in SAP, and buyers convert them to orders with SAP's own controls. Urgent ones go immediately; the rest go in the batch. The administrator pause still stops everything.
- **Not written to SAP:** stock corrections from counts, damage and scrap write-offs, purchase orders, and stock transfers. These stay with the retailer's existing SAP processes.
  - The connector refuses these writes unless an administrator deliberately enables them in `erp_configurations.metadata.sap_write_policy`.
  - **The count-posting design below (decisions 1 and 2) is therefore dormant.** It is kept in the code, refused by the connector, and not offered in the screens. Decision 3 (explaining SAP differences) still applies: it tells users whether SmartStock or SAP is wrong.

## Decision 1: which SAP storage location a floor count posts to, and with what quantity

**Facts.**
- The SAP side of every comparison is the plant's unrestricted stock summed over **all** storage locations (`reconcileStock`).
- SmartStock's expected quantity is the whole store.
- The count screen asks for "units counted (shelf + backroom)".

So a count is a **whole-store count**. Posting it against the item's mapped bin, as built, could put the whole store's difference on the back-store location.

**Decision.**
- **Target location.** Post to the store's sales storage location: `storage_locations` flagged as the sales location for the store if present, else the SAP connection's `defaultStorageLocation` (default `0001`). POS sales deplete that location in SAP.
- **Count quantity for that location.** Use `counted_total_for_SAP − SAP unrestricted stock in the plant's other storage locations`, read from SAP when posting. If the result is negative, the posting is held for review (`MANUAL_REVIEW`), never forced.
- **`counted_total_for_SAP`** is the shelf count adjusted for what SAP has not been told yet at the moment of counting:
  `counted + (POS sales − POS returns recorded after SAP's last POS posting and before the count) + (scraps recorded before the count and still waiting to be posted to SAP)`.

  Without this, the overnight POS posting deducts sales that happened before the count a second time. The count would be "posted correctly" and SAP would still be wrong the next morning.
- **Refinements made during implementation:**
  - **The POS term is signed.** If SAP's POS posting landed after the count but before the SAP posting, the sales between the count and that posting are already in SAP's book, so they are subtracted instead.
  - **When SAP receives no POS postings for the plant, the term is 0.** Nothing will ever deduct those sales, so the count is posted as counted.
  - **A stale POS cutoff holds the posting.** If SAP cannot be asked for its last POS posting right now, the posting is held rather than guessed.
  - **Partial counts are never posted.** A count marked "could not reach every location" reopens the case for a full recount.
- **Large differences are held.** A difference whose value exceeds the tenant's limit (`count_post_value_limit`, default 500 in the material's currency; no price means held) goes to `MANUAL_REVIEW`. An administrator releases or cancels it on the Failed SAP Work page. Inventory differences hit profit and loss, and SAP will not take them back.

## Decision 2: the SAP API details

- **Count update (`PATCH A_PhysInventoryDocItem`).** Read the item first and send its ETag in `If-Match`. Fall back to `*` only when the service returns no ETag. This works whether or not the system enforces ETags.
- **Zero count.** Send `PhysicalInventoryItemIsZero = true` with quantity 0. SAP rejects an empty or zero quantity without the flag.
- **Reference number.** Keep 16 characters (`IKPF-XBLNI` is CHAR 16).
- **Posting date.** Not sent. SAP posts with the current date, which is what we want because the quantity has already been adjusted to "now" (decision 1).
- **Testing.** Every one of these is confirmed in the SAP sandbox before the switch is turned on (`docs/DEMO_READINESS.md` §5).

## Decision 3: how SAP differences are explained

**Facts.**
- POS sales and returns reach SAP through the retailer's own POS interface (`251`/`252` goods movements), typically daily.
- In-transit stock (open POs and STOs) is neither in SAP's unrestricted stock nor in SmartStock's on-hand.

**Decision.**
- **Explained by POS timing:** net POS movement not yet in SAP, which is sales minus returns recorded after **SAP's last POS posting at that plant**. Sales and returns are both counted, not returns alone; leaving out sales was the larger error.
  - The cutoff is read from SAP: the latest `251`/`252` material document at the plant. It is kept per store in `sap_pos_posting_watermarks`, refreshed on each reconciliation run.
  - If SAP has no POS postings for the plant (SAP is not fed by POS), the cutoff is the position's SAP checkpoint, and the console says SAP receives no POS sales.
- **Explained by scraps:** scraps waiting to be posted (unchanged).
- **In transit:** removed as an explanation; it explains nothing. It is shown as information only.

## Decision 4: stock that has no batch record

**Decision.**
- **Backfill from SAP.** A one-off and nightly batch-stock sync reads SAP's batch stock per plant (`A_MatlStkInAcctMod` with `Batch`) and each batch's expiry (`API_BATCH_SRV`, `ShelfLifeExpirationDate`). It creates the missing batch records, so existing stock gets expiry dates. It never overwrites quantities SmartStock is already tracking. A batch SAP no longer holds is marked `sold`.
- **Reversals.** A goods-receipt reversal (movement `102`) reduces the batch it reverses, once per document line, through the same receipt ledger. It is no longer skipped: skipping left phantom stock in expiry lists.
- **Products that are not batch-managed in SAP** have no expiry data, and none is invented.
