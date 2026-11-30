import { describe, expect, it } from "vitest";
import { allocateUniqueAmount, matchesSettlement } from "../../src/modules/payments/settlement.js";

describe("settlement matching", () => {
  it("allocates unique positive amounts within the allowed surcharge window", () => {
    expect(allocateUniqueAmount(1000, new Set([1001, 1002]))).toBe(1003);
    expect(() => allocateUniqueAmount(1000, new Set(), 0)).toThrow("No unique QRIS amount is available");
    expect(() => allocateUniqueAmount(0, new Set())).toThrow("Invalid invoice amount");
  });

  it("requires matching merchant, exact amount, settlement status, and invoice time window", () => {
    const invoice = { merchantId: "merchant", amount: 1001, createdAt: 1000, expiresAt: 2000 };
    expect(matchesSettlement({ transactionId: "tx", merchantId: "merchant", amount: 1001, status: "SETTLEMENT", paidAt: 1500 }, invoice)).toBe(true);
    expect(matchesSettlement({ transactionId: "tx", merchantId: "other", amount: 1001, status: "SETTLEMENT", paidAt: 1500 }, invoice)).toBe(false);
    expect(matchesSettlement({ transactionId: "tx", merchantId: "merchant", amount: 1002, status: "SETTLEMENT", paidAt: 1500 }, invoice)).toBe(false);
    expect(matchesSettlement({ transactionId: "tx", merchantId: "merchant", amount: 1001, status: "PENDING", paidAt: 1500 }, invoice)).toBe(false);
    expect(matchesSettlement({ transactionId: "tx", merchantId: "merchant", amount: 1001, status: "SETTLEMENT", paidAt: 500 }, invoice)).toBe(false);
  });
});
