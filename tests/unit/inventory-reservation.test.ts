import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLogModel, FulfillmentModel, OrderModel, PaymentModel, ProductModel } from "../../src/database/models/index.js";
import { fulfillPaidOrder, InternalStockProvider } from "../../src/modules/fulfillments/provider.js";
import { reserveInventory, restoreInventory } from "../../src/modules/orders/inventory-reservation.js";
import { expirePendingInvoice } from "../../src/modules/orders/invoice-expiration.js";
import { expirePendingInvoices, retryFailedFulfillment } from "../../src/workers/processors/orders.js";

const productId = new mongoose.Types.ObjectId();

afterEach(() => vi.restoreAllMocks());

function setupExpiryState(initial: {
  orderStatus: string;
  paymentStatus: string;
  stock: string[];
  reservedStock?: string[];
  items?: { productId: mongoose.Types.ObjectId; quantity: number }[];
  productStocks?: Record<string, string[]>;
}) {
  const state = {
    ...initial,
    stock: [...initial.stock],
    reservedStock: initial.reservedStock ?? ["RESERVED"],
    items: initial.items ?? [{ productId, quantity: 1 }],
    productStocks: { ...initial.productStocks, [String(productId)]: [...initial.stock] },
  };
  const session = {
    withTransaction: async (callback: () => Promise<void>) => {
      try {
        await callback();
      } catch (error) {
        state.orderStatus = initial.orderStatus;
        state.paymentStatus = initial.paymentStatus;
        state.stock = [...initial.stock];
        state.reservedStock = ["RESERVED"];
        throw error;
      }
    },
    endSession: vi.fn(),
  };
  vi.spyOn(mongoose, "startSession").mockResolvedValue(session as never);
  vi.spyOn(PaymentModel, "find").mockReturnValue({
    select: () => ({ lean: async () => state.paymentStatus === "PENDING" ? [{ _id: "payment", orderId: "order" }] : [] }),
  } as never);
  vi.spyOn(PaymentModel, "findOneAndUpdate").mockImplementation(async () => {
    if (state.paymentStatus !== "PENDING") return null as never;
    state.paymentStatus = "EXPIRED";
    return {} as never;
  });
  vi.spyOn(OrderModel, "findOneAndUpdate").mockReturnValue({
    select: () => ({ lean: async () => {
      if (state.orderStatus !== "PENDING_PAYMENT") return null;
      const previous = { items: state.items, reservedStock: [...state.reservedStock] };
      state.orderStatus = "EXPIRED";
      state.reservedStock = [];
      return previous;
    } }),
  } as never);
  vi.spyOn(ProductModel, "findById").mockImplementation((id) => ({
    select: () => ({ session: () => ({ lean: async () => ({ stock: [...(state.productStocks[String(id)] ?? state.stock)] }) }) }),
  } as never));
  vi.spyOn(ProductModel, "updateOne").mockImplementation(async (filter, update) => {
    const productKey = String((filter as { _id: mongoose.Types.ObjectId })._id);
    const stock = (update as { $set: { stock: string[] } }).$set.stock;
    state.productStocks[productKey] = stock;
    if (productKey === String(productId)) state.stock = stock;
    return { modifiedCount: 1 } as never;
  });
  return state;
}

function setupFulfillmentOrder() {
  const order = { _id: "order", items: [{ productId, quantity: 2 }], reservedStock: ["CODE-1", "CODE-2"] };
  const session = { withTransaction: async (callback: () => Promise<void>) => callback(), endSession: vi.fn() };
  vi.spyOn(mongoose, "startSession").mockResolvedValue(session as never);
  vi.spyOn(OrderModel, "findOneAndUpdate").mockResolvedValue(order as never);
  vi.spyOn(OrderModel, "findById").mockReturnValue({
    select: () => ({ lean: async () => order }),
  } as never);
  vi.spyOn(OrderModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
  vi.spyOn(FulfillmentModel, "findOneAndUpdate").mockResolvedValue({} as never);
  vi.spyOn(FulfillmentModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
  vi.spyOn(AuditLogModel, "create").mockResolvedValue([] as never);
  return order;
}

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

  it("does not update fulfillment when the failed order no longer matches", async () => {
    const session = { withTransaction: async (callback: () => Promise<void>) => callback(), endSession: vi.fn() };
    vi.spyOn(OrderModel, "startSession").mockResolvedValue(session as never);
    vi.spyOn(FulfillmentModel, "findOne").mockReturnValue({ lean: async () => ({ orderId: "order" }) } as never);
    vi.spyOn(OrderModel, "findOne").mockReturnValue({ lean: async () => ({ _id: "order" }) } as never);
    vi.spyOn(OrderModel, "updateOne").mockResolvedValue({ modifiedCount: 0 } as never);
    const fulfillmentUpdate = vi.spyOn(FulfillmentModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);

    await expect(retryFailedFulfillment("order")).resolves.toBe(false);
    expect(fulfillmentUpdate).not.toHaveBeenCalled();
  });

  it("fails the retry transaction when the fulfillment no longer matches", async () => {
    const session = { withTransaction: async (callback: () => Promise<void>) => callback(), endSession: vi.fn() };
    vi.spyOn(OrderModel, "startSession").mockResolvedValue(session as never);
    vi.spyOn(FulfillmentModel, "findOne").mockReturnValue({ lean: async () => ({ orderId: "order" }) } as never);
    vi.spyOn(OrderModel, "findOne").mockReturnValue({ lean: async () => ({ _id: "order" }) } as never);
    vi.spyOn(OrderModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
    vi.spyOn(FulfillmentModel, "updateOne").mockResolvedValue({ modifiedCount: 0 } as never);

    await expect(retryFailedFulfillment("order")).rejects.toThrow();
  });

  it("fulfills with the exact reserved codes without touching product stock", async () => {
    setupFulfillmentOrder();
    const productStockUpdate = vi.spyOn(ProductModel, "findOneAndUpdate");

    await expect(fulfillPaidOrder("order", new InternalStockProvider())).resolves.toEqual(["CODE-1", "CODE-2"]);
    expect(productStockUpdate).not.toHaveBeenCalled();
    expect(FulfillmentModel.findOneAndUpdate).toHaveBeenCalledWith(
      { orderId: "order" },
      expect.objectContaining({
        $set: expect.objectContaining({ status: "PROCESSING", startedAt: expect.any(Date) }),
        $setOnInsert: expect.objectContaining({ orderId: "order", provider: "internal-stock" }),
        $unset: { error: 1 },
        $inc: { attempts: 1 },
      }),
      expect.objectContaining({ upsert: true, new: true, session: expect.anything() }),
    );
    expect(FulfillmentModel.updateOne).toHaveBeenCalledWith(
      { orderId: "order", status: "PROCESSING" },
      expect.objectContaining({ $set: expect.objectContaining({ result: '["CODE-1","CODE-2"]' }) }),
      expect.objectContaining({ session: expect.anything() }),
    );
  });

  it("releases an expired reservation once and clears it", async () => {
    const state = setupExpiryState({ orderStatus: "PENDING_PAYMENT", paymentStatus: "PENDING", stock: ["AVAILABLE"] });

    await expect(expirePendingInvoices()).resolves.toBe(1);
    expect(state).toMatchObject({ orderStatus: "EXPIRED", paymentStatus: "EXPIRED", reservedStock: [], stock: ["AVAILABLE", "RESERVED"] });
    await expect(expirePendingInvoice("payment", "order")).resolves.toBe(false);
    expect(state.stock).toEqual(["AVAILABLE", "RESERVED"]);
  });

  it("returns each reservation to its matching product", async () => {
    const secondProductId = new mongoose.Types.ObjectId();
    const state = setupExpiryState({
      orderStatus: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      stock: ["AVAILABLE-1"],
      reservedStock: ["CODE-1", "CODE-2", "CODE-3"],
      items: [{ productId, quantity: 1 }, { productId: secondProductId, quantity: 2 }],
      productStocks: { [String(secondProductId)]: ["AVAILABLE-2"] },
    });

    await expect(expirePendingInvoices()).resolves.toBe(1);
    expect(state.productStocks[String(productId)]).toEqual(["AVAILABLE-1", "CODE-1"]);
    expect(state.productStocks[String(secondProductId)]).toEqual(["AVAILABLE-2", "CODE-2", "CODE-3"]);
  });

  it("does not release stock or expire an already paid order", async () => {
    const state = setupExpiryState({ orderStatus: "PAID", paymentStatus: "PENDING", stock: ["AVAILABLE"] });

    await expect(expirePendingInvoices()).resolves.toBe(0);
    expect(state).toMatchObject({ orderStatus: "PAID", paymentStatus: "PENDING", stock: ["AVAILABLE"], reservedStock: ["RESERVED"] });
    expect(ProductModel.updateOne).not.toHaveBeenCalled();
  });
});
