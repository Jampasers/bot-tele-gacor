export function reserveInventory(stock: string[], quantity: number): string[] | null {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || stock.length < quantity) return null;
  return stock.slice(0, quantity);
}

export function restoreInventory(stock: string[], reservation: string[]): string[] {
  const counts = new Map<string, number>();
  const reservedCounts = new Map<string, number>();
  for (const item of stock) counts.set(item, (counts.get(item) ?? 0) + 1);
  for (const item of reservation) reservedCounts.set(item, (reservedCounts.get(item) ?? 0) + 1);
  return [...stock, ...[...reservedCounts].flatMap(([item, count]) => Array(Math.max(0, count - (counts.get(item) ?? 0))).fill(item))];
}
