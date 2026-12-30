// Листы загрузки всегда показывают московское время, какой бы пояс ни стоял на телефоне.
const TIME_ZONE = "Europe/Moscow";

export function moscowToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((item) => item.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export const moscowTime = (value: string) =>
  new Date(value).toLocaleString("ru-RU", {
    timeZone: TIME_ZONE, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });

export const formatDay = (date: string) => `${date.slice(8, 10)}.${date.slice(5, 7)}`;

export const longDay = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("ru-RU", {
    timeZone: TIME_ZONE, weekday: "long", day: "numeric", month: "long", year: "numeric",
  });

/** Предупреждение о магазинах без состава; пустая строка, если таких нет. */
export function missingContentWarning(
  stops: { siteName: string; problem: string; removed: boolean }[],
): string {
  const names = stops.filter((stop) => !stop.removed && stop.problem).map((stop) => stop.siteName);
  if (!names.length) return "";
  const count = names.length;
  const shops = count % 10 === 1 && count % 100 !== 11 ? "магазина" : "магазинов";
  return `У ${count} ${shops} не задан состав: ${names.join(", ")}. Склад не соберёт для ${count === 1 ? "него" : "них"} поставку.`;
}
