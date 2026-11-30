export function parseProductInput(input: string): { price: number; name: string; description: string } | null {
  const [rawPrice, rawName, ...rawDescription] = input.split("|");
  const price = Number(rawPrice?.trim());
  const name = rawName?.trim();
  const description = rawDescription.join("|").trim();
  if (!Number.isSafeInteger(price) || price < 1 || !name || name.length > 100 || description.length > 500) return null;
  return { price, name, description };
}

export function parseStockInput(input: string): { productId: string; items: string[] } | null {
  const [rawProductId, ...rawItems] = input.split(/\r?\n/);
  const productId = rawProductId?.trim();
  const items = rawItems.map((item) => item.trim()).filter(Boolean);
  if (!productId || !/^[a-f\d]{24}$/i.test(productId) || items.length === 0 || items.length > 100 || items.some((item) => item.length > 1000)) return null;
  return { productId, items };
}
