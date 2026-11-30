# Checkout Stock Reservation Design

## Intent and goals
Prevent another customer from buying stock codes tied to an active payment invoice. Reserve the actual requested codes atomically with pending-order creation; restore them once if invoice creation fails or the invoice expires; paid orders retain them through fulfillment retries.

## Non-goals
No separate reservation collection, TTL service, external payment-provider changes, or reservation UI. GoBiz polling and existing order statuses remain in place.

## Approaches
- Store actual reserved codes on the order and atomically pull them from product stock: chosen for a small transaction-based implementation and straightforward fulfillment.
- Maintain a separate reservation collection with cleanup worker: rejected as extra schema and lifecycle machinery.
- Decrement a stock counter only: rejected because fulfillment needs the actual codes and risks count/code drift.

## Constraints and decisions
MongoDB replica-set transactions are required. Checkout succeeds only when all requested codes can be pulled. Expiry/release must be guarded by a pending order transition so retries cannot duplicate codes. Reserved codes must not appear in normal order views or user notifications before successful payment. Fulfillment must use only the codes held by that order.

## Implementation calls
Use an order field excluded from ordinary reads. On invoice failure and expiry, restore the held codes in the same transaction that changes pending order/payment state. Do not restore after payment has settled; retries reuse the same codes.
