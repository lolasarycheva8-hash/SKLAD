export type InvoiceAmountLine = {
  lineTotalCents: number;
  vatAmountCents: number;
};

export function moneyToCents(value: number | string): number {
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) {
    throw new Error("Сумма должна быть числом");
  }
  return Math.round((amount + Number.EPSILON) * 100);
}

export function centsToMoney(value: number): string {
  return (value / 100).toFixed(2);
}

export function amountToCents(quantity: number | string, unitPrice: number | string): number {
  const parsedQuantity = typeof quantity === "string" ? Number(quantity) : quantity;
  const parsedPrice = typeof unitPrice === "string" ? Number(unitPrice) : unitPrice;
  if (!Number.isFinite(parsedQuantity) || !Number.isFinite(parsedPrice)) {
    throw new Error("Количество и цена должны быть числами");
  }
  return Math.round((parsedQuantity * parsedPrice + Number.EPSILON) * 100);
}

export function inclusiveVatCents(lineTotalCents: number, vatRate = 22): number {
  if (!Number.isInteger(lineTotalCents) || lineTotalCents < 0) {
    throw new Error("Сумма строки должна быть положительным числом копеек");
  }
  if (!Number.isFinite(vatRate) || vatRate < 0) {
    throw new Error("Ставка НДС некорректна");
  }
  return Math.round((lineTotalCents * vatRate) / (100 + vatRate));
}

export function calculateInclusiveLine(
  quantity: number | string,
  unitPrice: number | string,
  vatRate = 22,
): InvoiceAmountLine {
  const lineTotalCents = amountToCents(quantity, unitPrice);
  return {
    lineTotalCents,
    vatAmountCents: inclusiveVatCents(lineTotalCents, vatRate),
  };
}

export function countDeliveryPoints(
  deliveries: readonly { siteId: string; actualDate: string }[],
): number {
  return new Set(deliveries.map(({ siteId, actualDate }) => `${siteId}:${actualDate}`))
    .size;
}

export function isAdditionalOrderType(deliveryType: string): boolean {
  return /^доп(?:олнительный)?[.\s-]*заказ/i.test(deliveryType.trim());
}

export function isNoGoodsServiceType(deliveryType: string): boolean {
  const normalized = deliveryType.trim().toLocaleLowerCase("ru");
  return [
    "закрытие",
    "оборудование",
    "отмывка",
    "поломоечная машина",
  ].includes(normalized);
}
