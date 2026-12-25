import { extractApiError, type OrderSummaryBlocker } from "@workspace/api-client-react";

export function apiErrorMessage(error: unknown): string {
  return extractApiError(error)?.message ||
    (error as { message?: string } | null)?.message || "Неизвестная ошибка";
}

export function apiErrorBlockers(error: unknown): OrderSummaryBlocker[] {
  const data = extractApiError<{ blockers?: unknown }>(error)?.data;
  return Array.isArray(data?.blockers) ? data.blockers as OrderSummaryBlocker[] : [];
}
