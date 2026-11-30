# Checkout Stock Reservation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ensure a stock code reserved by an open payment invoice cannot be purchased by another customer, and is restored after expiry or invoice-creation failure.

**Architecture:** In the existing MongoDB transaction, atomically pull the requested codes from an active product and store them on the pending order before creating the invoice. Fulfillment consumes only codes reserved on that order. Expiry and invoice failure restore those codes exactly once while transitioning order/payment state.

**Tech Stack:** TypeScript strict, Mongoose transactions, Vitest.

**Spec:** `C:\Users\andri\.plannotator\plans\telegram-digital-store-bot-des-2026-11-29-approved.md`

## Global Constraints

- Keep the existing strict TypeScript, Mongoose, BullMQ, and Vitest setup.
- Do not add dependencies or expose reserved stock codes in customer-facing order queries.
- Checkout only succeeds if active product has the full requested quantity.
- Restore reserved codes at most once on expiry or invoice creation failure.
- Paid orders retain reservations through fulfillment retries.

## Review Focus

- Concurrent checkout for the last code: one reservation wins; the other fails for insufficient stock.
- Invoice creation failure: order fails and reserved codes return exactly once.
- Expired invoice: payment/order expire and reserved codes return exactly once.
- Settlement racing expiry: only one terminal transition wins; stock is never both restored and fulfilled.
- Fulfillment retry: uses the same order-reserved codes without consuming additional product stock.

---

### Task 1: Order reservations and checkout

**Files:**
- Modify: `src/database/models/index.ts`
- Modify: `src/bot/bot.ts`
- Test: `tests/unit/inventory-reservation.test.ts`

**Interfaces:**
- Add `reservedStock: string[]` to `OrderRecord` and order schema, default empty and excluded from ordinary selects.
- Add pure inventory reservation/release helpers only if needed to make claim/restore semantics independently testable.

- [ ] Add tests proving full-quantity reserve succeeds, insufficient stock makes no partial reservation, and restoring the same reservation is idempotent.
- [ ] Run targeted test and confirm it fails before implementation.
- [ ] In checkout transaction, atomically pull `quantity` stock entries only when active and sufficient; create the order with those entries as `reservedStock` and create its payment/order state consistently.
- [ ] If invoice creation fails, transactionally fail the order/payment and return reserved codes only if the order is still pending.
- [ ] Run targeted tests, typecheck, and lint.

### Task 2: Fulfillment and expiration release

**Files:**
- Modify: `src/modules/fulfillments/provider.ts`
- Modify: `src/workers/processors/payments.ts`
- Modify: `src/workers/processors/orders.ts`
- Test: `tests/unit/inventory-reservation.test.ts`

**Interfaces:**
- `InternalStockProvider.fulfillOrder` consumes reserved codes supplied by the order and does not mutate product stock.
- Expiration releases stock only when the order transitions from `PENDING_PAYMENT` to `EXPIRED`.

- [ ] Add tests for once-only release and preserving stock for settled/paid orders.
- [ ] Run targeted tests and confirm the new cases fail.
- [ ] Fulfill from `order.reservedStock`; finalize fulfillment using existing order state rules.
- [ ] On invoice expiry, transition order/payment and restore codes in a MongoDB transaction guarded by pending status.
- [ ] Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build`.

### Task 3: Final review

- [ ] Review the diff for secret exposure, transaction boundaries, duplicate release, and reserved-code visibility.
- [ ] Confirm all four verification commands pass; report Docker-backed integration checks as unavailable if Docker is missing.
