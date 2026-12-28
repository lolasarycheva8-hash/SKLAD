import type { AdditionalOrderDisplayItem } from "@/components/additional-order-display";

export interface DeliveryExportSource {
  siteName: string;
  clientName?: string | null;
  siteClient?: string | null;
  siteAddress: string;
  siteBranch: string;
  siteManager: string;
  siteManagerContact: string;
  driver: string;
  driverUserId?: string | null;
  siteDeliveryType: string;
  plannedDate?: string | null;
  correctedPlannedDate?: string | null;
  actualDate?: string | null;
  lagDays: number | null;
  logisticianNote?: string | null;
  note?: string | null;
  additionalOrderItems?: AdditionalOrderDisplayItem[] | null;
}

export const DRIVER_ROUTE_EXPORT_HEADERS = [
  "Магазин",
  "ЮЛ",
  "Адрес",
  "Дата",
  "Водитель",
  "Тип поставки",
  "Состав доп. заказа",
];

export const LOGISTICIAN_FULL_EXPORT_HEADERS = [
  "Объект",
  "ЮЛ",
  "Адрес",
  "Куст",
  "Менеджер",
  "Водитель",
  "Тип поставки",
  "Состав доп. заказа",
  "Email водителя",
  "Плановая дата",
  "ДатаПланКорр",
  "Фактическая дата",
  "Отклонение",
  "Примечание логиста",
  "Комментарий водителя",
];

export function formatRuDateForExport(isoDate?: string | null): string {
  if (!isoDate) return "";
  const datePart = isoDate.slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
  if (!match) return datePart;
  return `${match[3]}.${match[2]}.${match[1]}`;
}

export function formatAdditionalOrderItemsForExport(
  items?: AdditionalOrderDisplayItem[] | null,
): string {
  if (!items || items.length === 0) return "";
  return items
    .map((item) => `${item.productName} — ${item.quantity} ${item.unit}`)
    .join("; ");
}

export function buildDriverRouteExportRows(
  deliveries: DeliveryExportSource[],
): Record<string, string | number>[] {
  return deliveries.map((d) => ({
    Магазин: d.siteName,
    ЮЛ: d.clientName || d.siteClient || "",
    Адрес: d.siteAddress,
    Дата: formatRuDateForExport(d.plannedDate),
    Водитель: d.driver,
    "Тип поставки": d.siteDeliveryType,
    "Состав доп. заказа": formatAdditionalOrderItemsForExport(
      d.additionalOrderItems,
    ),
  }));
}

export function buildLogisticianFullExportRows(
  deliveries: DeliveryExportSource[],
  driverEmailById: Map<string, string>,
): Record<string, string | number>[] {
  return deliveries.map((d) => ({
    Объект: d.siteName,
    ЮЛ: d.clientName || d.siteClient || "",
    Адрес: d.siteAddress,
    Куст: d.siteBranch,
    Менеджер: [d.siteManager, d.siteManagerContact].filter(Boolean).join("\n"),
    Водитель: d.driver,
    "Тип поставки": d.siteDeliveryType,
    "Состав доп. заказа": formatAdditionalOrderItemsForExport(
      d.additionalOrderItems,
    ),
    "Email водителя": d.driverUserId
      ? (driverEmailById.get(d.driverUserId) ?? "")
      : "",
    "Плановая дата": d.plannedDate ? d.plannedDate.slice(0, 10) : "",
    "ДатаПланКорр": d.correctedPlannedDate?.slice(0, 10) ?? "",
    "Фактическая дата": d.actualDate ? d.actualDate.slice(0, 10) : "",
    Отклонение: d.lagDays !== null ? d.lagDays : "",
    "Примечание логиста": d.logisticianNote ?? "",
    "Комментарий водителя": d.note ?? "",
  }));
}
