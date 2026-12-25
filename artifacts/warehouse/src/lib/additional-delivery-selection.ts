import type { Delivery } from "@workspace/api-client-react";
import { adjacentCalendarMonth, currentMoscowMonth } from "./moscow-date.ts";

export function currentAndNextMoscowMonths(): [string, string] {
  const current = currentMoscowMonth();
  const next = adjacentCalendarMonth(current, 1);
  if (!next) throw new RangeError("Не удалось определить следующий месяц");
  return [current, next];
}

export function assignablePrimaryDeliveries(
  deliveries: Delivery[],
  siteId: string,
  months: string[],
): Delivery[] {
  return deliveries
    .filter(
      (delivery) =>
        delivery.siteId === siteId &&
        !delivery.parentDeliveryId &&
        !delivery.orderId &&
        !delivery.archivedAt &&
        !delivery.actualDate &&
        !!delivery.plannedDate &&
        months.includes(delivery.plannedDate.slice(0, 7)),
    )
    .sort((a, b) => a.plannedDate!.localeCompare(b.plannedDate!));
}

export function lastDateOfMonth(month: string): string {
  const [year, value] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year!, value!, 0)).getUTCDate();
  return `${month}-${String(lastDay).padStart(2, "0")}`;
}
