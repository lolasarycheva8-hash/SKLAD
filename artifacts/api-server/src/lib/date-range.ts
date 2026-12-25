import type { RequestHandler } from "express";

export const MIN_YEAR = 2025;
export const MAX_YEAR = 2030;
const MONTH_PATTERN = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;

// Возвращает первое значение даты или месяца с годом вне 2025–2030.
export function findOutOfRangeDate(value: unknown, key = ""): string | null {
  if (typeof value === "string") {
    if (!/(date|month)$/i.test(key)) return null;
    const year = /^\s*\+?(\d{1,6})-\d{2}/.exec(value)?.[1];
    if (!year) return null;
    return Number(year) < MIN_YEAR || Number(year) > MAX_YEAR ? value : null;
  }
  if (!value || typeof value !== "object") return null;
  for (const [childKey, child] of Object.entries(value)) {
    const bad = findOutOfRangeDate(child, Array.isArray(value) ? key : childKey);
    if (bad) return bad;
  }
  return null;
}

// Месяц, который не проходит схему ответа, не должен ронять весь список.
export function safeMonth(value: string | null): string | null {
  return value && MONTH_PATTERN.test(value) ? value : null;
}

export const rejectOutOfRangeDates: RequestHandler = (req, res, next) => {
  if (
    !["POST", "PUT", "PATCH"].includes(req.method) ||
    !/^\/(deliveries|orders|my|bot|shipments)(\/|$)/i.test(req.path)
  ) {
    next();
    return;
  }
  const bad = findOutOfRangeDate(req.body);
  if (bad) {
    res.status(400).json({
      error: `Неверный год в дате «${bad}». Можно сохранить только годы с ${MIN_YEAR} по ${MAX_YEAR}: проверьте, что год набран полностью.`,
    });
    return;
  }
  next();
};
