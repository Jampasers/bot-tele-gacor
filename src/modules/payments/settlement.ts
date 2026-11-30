export interface InvoiceWindow {
  merchantId: string;
  amount: number;
  createdAt: number;
  expiresAt: number;
}

export interface Settlement {
  transactionId: string;
  merchantId: string;
  amount: number;
  status: string;
  paidAt: number;
}

export function allocateUniqueAmount(baseAmount: number, reserved: ReadonlySet<number>, maxSurcharge = 999): number {
  if (!Number.isSafeInteger(baseAmount) || baseAmount < 1) throw new Error("Invalid invoice amount");
  for (let surcharge = 1; surcharge <= maxSurcharge; surcharge += 1) {
    const amount = baseAmount + surcharge;
    if (!reserved.has(amount)) return amount;
  }
  throw new Error("No unique QRIS amount is available");
}

export function matchesSettlement(transaction: Settlement, invoice: InvoiceWindow): boolean {
  return transaction.merchantId === invoice.merchantId
    && transaction.amount === invoice.amount
    && transaction.status === "SETTLEMENT"
    && transaction.paidAt >= invoice.createdAt
    && transaction.paidAt <= invoice.expiresAt;
}
