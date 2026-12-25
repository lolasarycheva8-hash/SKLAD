import { PreviewInvoicesQueryParams } from "@workspace/api-zod";

// Даты приходят в query строками, а сгенерированная схема ждёт Date.
// Невозможные даты (2026-02-30) остаются строками и отклоняются схемой.
function queryDate(value: unknown): unknown {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
    ? date
    : value;
}

export function parseInvoicePreviewQuery(query: Record<string, unknown>) {
  const types = query.deliveryTypes;
  return PreviewInvoicesQueryParams.safeParse({
    ...query,
    dateFrom: queryDate(query.dateFrom),
    dateTo: queryDate(query.dateTo),
    deliveryTypes:
      types === undefined || Array.isArray(types) ? types : [types],
  });
}
