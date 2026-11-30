import { describe, expect, it } from "vitest";
import { OrderModel } from "../../src/database/models/index.js";
import { reserveInventory, restoreInventory } from "../../src/modules/orders/inventory-reservation.js";

describe("inventory reservations", () => {
  it("reserves exactly the requested quantity", () => {
    expect(reserveInventory(["A", "B", "C"], 2)).toEqual(["A", "B"]);
  });

  it("does not return a partial reservation when stock is insufficient", () => {
    expect(reserveInventory(["A"], 2)).toBeNull();
  });

  it("restores the same reservation idempotently", () => {
    const stock = ["C"];
    const reservation = ["A", "B"];
    const restored = restoreInventory(stock, reservation);

    expect(restored).toEqual(["C", "A", "B"]);
    expect(restoreInventory(restored, reservation)).toEqual(restored);
  });

  it("defaults reserved stock to an excluded empty array", () => {
    const order = new OrderModel();

    expect(order.reservedStock).toEqual([]);
    expect(OrderModel.schema.path("reservedStock")?.options.select).toBe(false);
  });
});
