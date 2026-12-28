import assert from "node:assert/strict";
import test from "node:test";
import { findOutOfRangeDate, safeMonth } from "./date-range.ts";

test("годы вне 2025–2030 находятся в датах и месяцах на любой глубине", () => {
  assert.equal(findOutOfRangeDate({ plannedDeliveryDate: "0026-12-01" }), "0026-12-01");
  assert.equal(findOutOfRangeDate({ items: [{ plannedMonth: "2031-01" }] }), "2031-01");
  assert.equal(findOutOfRangeDate({ actualDate: "2024-12-31" }), "2024-12-31");
  assert.equal(findOutOfRangeDate({ plannedDate: "2025-01-01", month: "2030-12", note: "0026-12-01", actualDate: null }), null);
});

test("плохой месяц в ответе заменяется на пустой", () => {
  assert.equal(safeMonth("0026-12"), null);
  assert.equal(safeMonth("2026-12"), "2026-12");
  assert.equal(safeMonth(null), null);
});
