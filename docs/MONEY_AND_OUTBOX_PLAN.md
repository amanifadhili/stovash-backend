# Plan: integer money columns and a transactional outbox

Status: proposed · Owner: backend · Written 2026-12-07

Two data-integrity gaps remain after the security fixes. Neither is an emergency: the financial
engine (the ledger) is already safe. Both should land before multi-shop scale.

---

## 1. Money stored as `Float` in commercial tables

### Where we are

The financial engine already stores money correctly, as **integer minor units** (`BigInt`, ×100):

| Service | Already correct (`BigInt …Minor`) |
|---|---|
| accounting | `FinancialTransaction.amountMinor`, `PostedJournalLine.amountMinor`, `Obligation.outstandingMinor`, `ProfitAllocation.*Minor` |
| treasury | `TreasuryMovement.amountMinor`, `PeriodSnapshot.*Minor`, `TreasuryObligation.outstandingMinor`, `ReconciliationCount.*Minor` |

The commercial services still use `Float` (IEEE-754 doubles), counted from each service's own
`apps/*/prisma/schema.prisma`:

| Service | `Float` fields | Migrations folder | Notes |
|---|---|---|---|
| sales | 48 | none (schema applied with `db push`) | `Sale.*Total`, `amountPaid/Due`, `SaleItem.*`, `SalePayment.amount`, `CustomerReceivable.*`, returns, `Bonus.amount` |
| purchase | 30 | none (`db push`) | purchase totals, item costs, payments, returns |
| inventory | 16 | 3 | `InventoryItem.purchaseCost/capitalizedCost`, rental fees, upgrade cost, `ProductPrice.sellingPrice` |
| treasury | 10 | 5 | legacy `PaymentMethod.balance`, `Transfer`, `OperationalDeposit`, `TreasuryLoan*` (retired commands) |
| accounting | 6 | 4 | legacy `LedgerAccount.balance`, `LedgerEntry.amount`, `WorkPeriod.*` (retired commands) |
| customer | 5 | none | loans, payments, statements |
| supplier | 4 | none | balances, payments, statements |

> `packages/database/prisma/schemas/*.prisma` are stale copies; the services generate their
> clients from `apps/*/prisma/schema.prisma`. Remove or regenerate the copies so nobody edits
> the wrong file.

### Why it matters

Commercial values cross into the engine through `francsToMinor()`
(`Math.round(n * 100)`), so the ledger itself rounds correctly. The risk is upstream:

- Sums of many `Float` lines (`grandTotal`, `amountDue`, receivable balances) drift by fractions,
  so `amountDue` can come out as `0.0000001` and a sale stays "partially paid".
- Commercial totals and engine totals can differ by 1 minor unit, which reconciliation
  then flags as a difference that isn't real.
- Equality checks (`amountPaid >= grandTotal`) behave unpredictably.

### Target

Use the engine's convention everywhere, not `Decimal`, so there is one rule across services:

| Kind of value | Type | Name |
|---|---|---|
| Money | `BigInt` minor units | rename to `…Minor` (e.g. `grandTotalMinor`) |
| Quantity of units | `Int` | unchanged name |
| Rates (`exchangeRate`, `taxRate`, `interestRate`) | `Decimal(18, 8)` | unchanged name |
| Search score | `Float` (fine) | unchanged |

Renaming to `…Minor` makes every unconverted read a compile error instead of a silent ×100 bug.

### Steps

1. **Baseline migrations for sales, purchase, customer, supplier.** These run on `db push`
   today, so there is no safe way to ship a data migration.
   `prisma migrate diff --from-empty --to-schema-datamodel … --script` → `0_init`,
   then `prisma migrate resolve --applied 0_init` on each existing database.
   Stop running `db push` in `deploy/release.sh`.
2. **Shared helpers.** Move `francsToMinor` / `minorToFrancs` into `@electronic-shop/types`
   (they are duplicated in purchase and inventory today) and serialize `BigInt` to string in
   API responses, which is what the engine already does.
3. **One service at a time, expand → migrate → contract**, starting with sales (largest, and
   feeds receivables):
   - Expand: add `…Minor BigInt?` columns next to the old ones.
   - Backfill: `UPDATE sale SET grand_total_minor = ROUND(grand_total * 100)::bigint …` in a migration.
   - Dual-write: handlers write both columns; reads switch to `…Minor`.
   - Verify: run `scripts/cbe-integrity` and compare commercial totals with engine totals per
     tenant; there should be zero differences.
   - Contract: drop the `Float` columns in a later release.
4. **Frontend.** The API keeps returning major units (francs) during the transition; switch the
   frontend to `…Minor` fields per screen after each service lands.
5. **Retired tables** (legacy `LedgerAccount`, `Transfer`, `TreasuryLoan`, …): don't convert them.
   Confirm they have no readers, archive the data, and drop them.

Order: sales → purchase → inventory → customer → supplier → retired-table cleanup.
Each service is roughly one release. Back up first (`npm run db:backup`) and keep
`db:migration:safety:strict` green.

---

## 2. Events can be lost after a database commit (no outbox)

### Where we are

Handlers commit to the database, then call `eventBus.publish(...)` (36 call sites: sales 15,
treasury 6, inventory 5, identity 3, tenant 2, customer/purchase/supplier 1 each).

The money-critical path does **not** depend on events. `ConfirmSale` calls inventory
(`ApplySaleFulfillment`) and accounting (`PostSaleConfirmation`) synchronously, and has an
idempotent replay path keyed on the sale. That is why this is lower priority than the Float work.

What can still go wrong:

- **Crash between commit and publish:** the row exists, the event never leaves. Downstream
  consumers (inventory `sale-fulfilled`, notifications, tenant materialization) miss it forever.
- **Silent drop:** `EventPublisher.publish` returns `false` when the channel buffer is full and
  only logs a warning (`frameworks/event/src/event.publisher.ts`); nobody retries.
- **No publisher confirms:** the channel is not a confirm channel, so a broker-side loss is invisible.
- **Publish fails after commit:** the handler returns an error to the user although the write
  succeeded, inviting a duplicate retry.

### Target: transactional outbox in `framework-event`

1. **Table, per service database:**
   ```prisma
   model OutboxEvent {
     id          String    @id @default(uuid())  // becomes eventId / messageId
     routingKey  String
     payload     Json
     createdAt   DateTime  @default(now())
     publishedAt DateTime?
     attempts    Int       @default(0)
     lastError   String?
     @@index([publishedAt, createdAt])
   }
   ```
2. **API:** `outbox.add(tx, event, routingKey)` called *inside* the same `prisma.$transaction`
   as the business write. Handlers stop calling `eventBus.publish` directly.
3. **Relay** (one loop per service process): every ~500 ms, select unpublished rows with
   `FOR UPDATE SKIP LOCKED LIMIT 100`, publish on a **confirm channel**
   (`createConfirmChannel` + `waitForConfirms`), set `publishedAt`. On failure, increment
   `attempts` with backoff; alert when `attempts > 10` or the oldest unpublished row is
   older than 5 minutes (expose both as Prometheus metrics next to the existing ones).
4. **Consumers become idempotent:** keep a `ProcessedEvent(eventId)` table and skip duplicates,
   since the relay delivers at least once.
5. **Cleanup:** delete published rows older than 7 days.

### Rollout

1. Build outbox + relay + metrics in `frameworks/event` with tests (ships unused).
2. Make consumers idempotent first (harmless on its own).
3. Migrate publishers per service: sales → inventory → treasury → identity/tenant → the rest.
   Each migration is mechanical: wrap write + `outbox.add` in one transaction.
4. When all 36 call sites use the outbox, make `EventBus.publish` internal to the relay so no new
   direct publishes creep in.

---

## Effort (rough)

| Work | Size |
|---|---|
| Baseline migrations for 4 services + stop `db push` | 1–2 days |
| Money: sales | 3–4 days |
| Money: purchase, inventory, customer, supplier | ~2 days each |
| Retired-table cleanup | 1 day |
| Outbox framework + relay + metrics + tests | 3–4 days |
| Idempotent consumers | 2 days |
| Migrating 36 publish sites | 2–3 days |
