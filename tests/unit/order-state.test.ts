import { describe, expect, it } from "vitest";
import { canTransitionOrder } from "../../src/modules/orders/order-state.js";

describe("order status transitions", () => {
  it("allows paid orders to enter processing but rejects fulfillment from pending payment", () => {
    expect(canTransitionOrder("PAID", "PROCESSING")).toBe(true);
    expect(canTransitionOrder("PENDING_PAYMENT", "FULFILLED")).toBe(false);
  });
});
