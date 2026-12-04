export function parseProductInput(input: string): { price: number; name: string; category: string; description: string } | null {
  const parts = input.split("|").map((part) => part.trim());
  const price = Number(parts[0]);
  const name = parts[1] ?? "";
  const category = parts.length >= 4 ? (parts[2] ?? "") : "Umum";
  const description = parts.length >= 4 ? parts.slice(3).join("|").trim() : parts.slice(2).join("|").trim();

  if (
    !Number.isSafeInteger(price) ||
    price < 1 ||
    !name ||
    name.length > 100 ||
    !category ||
    category.length > 50 ||
    description.length > 500
  ) return null;

  return { price, name, category, description };
}

export function parseStockInput(input: string): { productId: string; items: string[] } | null {
  const [rawProductId, ...rawItems] = input.split(/\r?\n/);
  const productId = rawProductId?.trim();
  const items = rawItems.map((item) => item.trim()).filter(Boolean);
  if (!productId || !/^[a-f\d]{24}$/i.test(productId) || items.length === 0 || items.length > 100 || items.some((item) => item.length > 1000)) return null;
  return { productId, items };
}
