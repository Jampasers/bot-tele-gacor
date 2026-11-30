export const orderStatuses = [
  "PENDING_PAYMENT",
  "PAID",
  "PROCESSING",
  "FULFILLED",
  "FAILED",
  "EXPIRED",
  "REFUND_PENDING",
  "REFUNDED",
] as const;

export type OrderStatus = (typeof orderStatuses)[number];

const transitions: Record<OrderStatus, readonly OrderStatus[]> = {
  PENDING_PAYMENT: ["PAID", "EXPIRED"],
  PAID: ["PROCESSING", "REFUND_PENDING"],
  PROCESSING: ["FULFILLED", "FAILED", "REFUND_PENDING"],
  FULFILLED: ["REFUND_PENDING"],
  FAILED: ["PROCESSING", "REFUND_PENDING", "REFUNDED"],
  EXPIRED: ["REFUNDED"],
  REFUND_PENDING: ["REFUNDED", "FAILED"],
  REFUNDED: [],
};

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return transitions[from].includes(to);
}
