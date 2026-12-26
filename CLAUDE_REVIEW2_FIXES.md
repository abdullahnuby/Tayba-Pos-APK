# Claude review #2 — verdicts, fixes, historical corrections

Local-only work on `0423fb7`. Nothing here has been applied to live data.
Tests: `server/__tests__/claude-review2-fixes.test.ts` (10 tests; 9 failed
before the fixes, the 10th pins the retained first-generation behaviour).

## Verdicts

| # | Verdict | Evidence / fix |
|---|---------|----------------|
| P0-1 cross-shop min-quantity | **Confirmed** (restore part exaggerated) | `POST /warehouses/:id/min-quantity` inserted any `variantId`; variant ids are public in the storefront payload, and warehouse inventory then returned the foreign name/SKU/barcode/cost. Fixed: ownership check (404) + org filter on inventory/movements/stocktake reads and settlement, so a pre-existing foreign row no longer leaks. The restore claim is imprecise: the foreign row breaks the *attacker's* backup export validation (`validateBackupTables` FK check in `server/drive.ts`), not the victim's restore — victim export is scoped by warehouse owner. |
| P1-2 drawer cash booked as treasury | **Confirmed** | Sale, sale return, customer/supplier payment, sale edit, offline sync and online-order void inserts omitted `account`, taking the `treasury` default (migration 0011) despite carrying a register session. All now write `account='drawer'` (online void: drawer only when a session exists). |
| P1-3 stocktake resurrects sold pieces | **Confirmed** | Completion settled `counted - current`. Now settles `counted - expected_quantity` (snapshot), so sales/receipts between count and approval stay moved. Response adds `expected`/`after`; `difference` is now the count shortage. |
| P1-4 any purchase PATCH voids | **Confirmed** | Handler never checked `body.action`; the UI always sends `{action:'void'}`. Now: `action:'void'` voids, notes-only PATCH edits notes, anything else 400. One old test relied on the bug and was updated. |
| P2-8 partial transfer receipt hides shortage | **Confirmed** | Receipt always set `completed`. Now `receivedQuantity` is cumulative, a partial receipt keeps status `shipped` with `remainingQuantity` exposed (visible in pending alerts), receiving the rest completes, and cancelling after a partial receipt returns only the unreceived remainder. `transfersIn` account value uses received quantity. |
| P2-9 warehouse report wrong with external VAT | **Confirmed, wider than reported** | Revenue was ex-tax, returns tax-inclusive, on 5 surfaces; `/reports/warehouses` gross profit ignored returns entirely, warehouse daily-sales COGS ignored return COGS, and inclusive VAT counted as revenue. All warehouse surfaces now use the dashboard/PnL formulas (ex-tax revenue, ex-tax return share, net COGS). Full return now zeroes net sales and gross profit everywhere. |
| P2-14 recurring months skipped | **Confirmed with a design caveat** | Current-month-only was deliberate protection against backfilling a definition created today with an old start date — that protection is retained (first generation anchors at creation month). But months missed *after* generation began were silently skipped; they now post oldest-first, capped at 36/run, cash-guard deferred in order. |
| Ops agent org-wide debtors/orders | **Exaggerated for debtors, confirmed for orders** | Customers are org-level by schema (no branch column) and managers can already switch to any branch and list all customers, so no new phone exposure. Store orders do carry a branch: follow-ups now scope to pickup/fulfillment branch (unassigned legacy orders stay visible). Debt/absent messages still name the current branch — cosmetic, left as-is. |
| Purchase-return cash without shift → treasury | **By design, not fixed** | `treasuryEntry` books drawer with a session, treasury without; the code comments this fallback deliberately (manager-only endpoint). Forcing a shift would break manager refunds; needs a product decision, not a patch. |
| CORS `https://localhost` with cookies | **Exaggerated, not changed** | Exact-origin allowlist for the Capacitor Android shell (`https://localhost` is its origin); a random website cannot forge that Origin. Removing it breaks the APK. Residual risk needs local presence on the user's device. |

## Behaviour change to decide before publishing

Cash sales now correctly land in the drawer, so the treasury balance no
longer includes them.

**Decision (Abdullah, 2026-12-26): ask the user on shift close whether
money stays in the drawer** — «بتخير المستخدم في فلوس باقيه في الدرج
ولا لا», and usually it is small change: «احيانا بيبقي في فلوس فكه».
Implemented: the close dialog offers «سيب فكة» (amount, defaulting to
the last kept float, quick chips 50/100/200) or «كله للخزينة». The
server stores `keep_float`/`swept_amount` on the session (migration
0021) and posts a `DRAWER_SWEEP` pair (drawer out / treasury in, both
tied to the session so expected-cash recomputation is unchanged).
Keep > counted closing is refused; the kept float returns as
`lastKeepFloat` and pre-fills the next shift's opening float and the
next close choice. A legacy close without `keepFloat` (old APK) does
not sweep — old behaviour preserved. Tests:
`server/__tests__/drawer-sweep.test.ts` (5). Note: the historical
reclassification SQL below must exclude `entry_type='DRAWER_SWEEP'`
rows (the treasury leg carries a session id on purpose).

Also note: after publishing, recurring definitions with missed months
will backfill on the next finance read (oldest first, max 36 months per
definition per run; cash ones defer if the treasury cannot cover them).

## Historical corrections — documented, NOT applied

Run the preview first, in a transaction, with a fresh backup. None of
this has been run against live data.

### 1. Drawer/treasury reclassification

```sql
-- Preview: rows that will move, and the net amount
SELECT count(*) AS rows, COALESCE(SUM(amount_in - amount_out),0) AS net
FROM cash_ledger
WHERE register_session_id IS NOT NULL AND account <> 'drawer'
  AND entry_type <> 'DRAWER_SWEEP';

UPDATE cash_ledger SET account = 'drawer'
WHERE register_session_id IS NOT NULL AND account <> 'drawer'
  AND entry_type <> 'DRAWER_SWEEP';
```

Effect: `drawerNet` rises and `treasuryNet` falls by the same net;
total balance and shift expected-cash are unchanged (both are
session-based, not account-based). The treasury overdraft guard will
see a lower available balance afterwards — see the sweep decision above.
Rows without a session (expenses, owner cash, no-shift refunds) stay
treasury, which is correct.

### 2. Cross-shop inventory rows (P0-1 residue)

```sql
-- Preview
SELECT wi.warehouse_id, wi.variant_id, wi.quantity, wi.reserved
FROM warehouse_inventory wi
JOIN warehouses w ON w.id = wi.warehouse_id
JOIN product_variants v ON v.id = wi.variant_id
WHERE w.organization_id <> v.organization_id;

-- Delete only empty rows (the min-quantity plant creates quantity 0).
-- Any row with quantity/reserved <> 0 needs manual review: stock value
-- is involved and its origin is not provable from the row alone.
DELETE FROM warehouse_inventory wi
USING warehouses w, product_variants v
WHERE w.id = wi.warehouse_id AND v.id = wi.variant_id
  AND w.organization_id <> v.organization_id
  AND wi.quantity = 0 AND wi.reserved = 0;
```

Same preview shape applies to `branch_inventory` (join `branches`) and
draft `warehouse_stocktake_items` (join sessions) if the preview above
finds anything. Until cleaned, the org filters added in this fix keep
foreign rows invisible and unsettled, but the owning shop's backup
export will still fail validation while its warehouse holds a foreign
variant row.

### 3. Completed transfers with a shortage (P2-8 residue)

```sql
-- Preview: completed but short — goods neither at destination nor in transit
SELECT t.id, i.variant_id, i.quantity, i.received_quantity
FROM stock_transfers t
JOIN stock_transfer_items i ON i.transfer_id = t.id
WHERE t.status = 'completed'
  AND COALESCE(i.received_quantity, i.quantity) < i.quantity;
```

No automatic correction: if the remainder is still coming, reopening to
`shipped` makes it receivable again
(`UPDATE stock_transfers SET status='shipped', completed_at=NULL WHERE id=...`);
if it is lost, that is a stocktake/adjustment decision for the owner.

## Claude review of the fixes (ea9603a) — new findings, 26 Dec 2026

Claude re-tested at ea9603a and stopped at the free-message limit (resets
12:50 Cairo). Closed: 1, 4, 6, 7, 8, 9. Partial: 2, 14. Still wrong: 3.
Still on published main: 10, 13 (workflow unpublished, GitHub 403).
No verdict yet: 5, 11, 12 and the four risks; uncovered areas pending.

New findings in the fixes themselves, all independently confirmed and fixed:

| Finding | Fix |
|---|---|
| P1 stocktake counted − session-opening balance (open 100, sell 7, count 93 → 86) | `expected_quantity` is now the book balance at the moment the count value is recorded/changed; re-saving the same value before approval does not absorb sales after the real count. Draft sessions opened before this fix with a saved count still carry the opening snapshot — cancel/reopen or recount with a changed value. |
| P1 sale cash trapped in drawer after shift close | Seller chooses on shift close: leave فكة (custody amount, defaults to last custody) in the drawer or sweep all to treasury; transfer recorded drawer→treasury, custody is next shift's opening drawer balance. Published in 63e2430. |
| P1 inclusive tax recorded 0 when sync honors old price (invoice 96) | Tax extracted from the amount actually collected: `total - total/(1+rate/100)`, inclusive and exclusive alike; total stays what was collected. 96 at 14% inclusive now records tax 11.79. |
| P1 cashier reaches 10% in sync (5% discount + 5% price difference, price never changed) | Combined cap `(discount + honoredDifference)/subtotal > 5%` needs a manager. Client now sends original sale terms (`offlineOriginalUnitPrice`, original tax rate/inclusive) as evidence; server caps the honored difference at the proven rise, and proven no-rise is rejected even for a manager (use explicit discount or customer remainder). Legacy payloads without evidence: cashier rejected, manager can still sync. Note: no historical price ledger exists, so original terms are client-declared; the combined 5% cashier cap bounds abuse. |
| P2 recurring expense records paused months retroactively on resume | `paused_from_period`/`paused_through_period` (migration 0022); generation skips the paused span. A month that fell due while active still backfills; pause+resume within one month still generates that month. |
| P2-13 test fails on main (workflow unpublished) | Test skips with an explicit reason when the workflow file is absent; published pieces still checked; present-but-wrong workflow still fails. CI/Android permissions remain unpublished (GitHub workflow permission 403). |

Full suite after merge: 1137 passed / 1 skipped, typecheck clean.
