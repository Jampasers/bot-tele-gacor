import { describe, expect, it } from "vitest";
import { parseProductInput, parseStockInput } from "../../src/modules/admin/input.js";

describe("admin product input", () => {
  it("accepts a positive integer price and non-empty product name", () => {
    expect(parseProductInput("12000 | Premium | Deskripsi")).toEqual({ price: 12000, name: "Premium", description: "Deskripsi" });
    expect(parseProductInput("0 | Premium | Description")).toBeNull();
    expect(parseProductInput("1.5 | Premium | Description")).toBeNull();
  });

  it("accepts a valid product id and non-empty stock lines", () => {
    expect(parseStockInput("0123456789abcdef01234567\ncode-a\ncode-b")).toEqual({ productId: "0123456789abcdef01234567", items: ["code-a", "code-b"] });
    expect(parseStockInput("bad-id\ncode-a")).toBeNull();
    expect(parseStockInput("0123456789abcdef01234567\n\n")).toBeNull();
  });
});
