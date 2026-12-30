import type { LoadingSheetLine } from "@workspace/api-client-react";

/** «Сверх графика: Магазин — 1; запас — 1». */
export function surplusText(line: LoadingSheetLine) {
  const parts = [
    ...line.given.map((store) => `${store.siteName} — ${store.quantity} ${line.unit}`),
    ...(line.spare ? [`запас — ${line.spare} ${line.unit}`] : []),
  ];
  return parts.length ? `Сверх графика: ${parts.join("; ")}` : "";
}

/** Что магазин получает сверх графика. */
export function givenToStop(lines: LoadingSheetLine[], deliveryId: string) {
  return lines.flatMap((line) => line.given
    .filter((store) => store.deliveryId === deliveryId)
    .map((store) => `${line.name} — ${store.quantity} ${line.unit}`)).join("; ");
}

export function unassignedLabel(lines: LoadingSheetLine[]) {
  const left = lines.filter((line) => line.unassigned > 0);
  if (!left.length) return "";
  if (new Set(left.map((line) => line.unit)).size > 1) return "Есть излишек без магазина";
  const total = Math.round(left.reduce((sum, line) => sum + line.unassigned, 0) * 100) / 100;
  return `${total} ${left[0]!.unit} без магазина`;
}
