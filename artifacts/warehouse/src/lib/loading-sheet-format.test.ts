import assert from "node:assert/strict";
import { test } from "node:test";
import { longDay, missingContentWarning, moscowTime, moscowToday } from "./loading-sheet-format.ts";

test("лист загрузки: время и дата по Москве при любом поясе устройства", () => {
  const previous = process.env.TZ;
  try {
    for (const zone of ["UTC", "America/Los_Angeles", "Asia/Vladivostok"]) {
      process.env.TZ = zone;
      assert.match(moscowTime("2026-12-30T12:20:00Z"), /30\.12.*15:20/, zone);
      assert.equal(moscowToday(new Date("2026-12-30T21:30:00Z")), "2026-12-31", zone);
      assert.match(longDay("2026-12-30"), /среда, 30 декабря/, zone);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("предупреждение о магазинах без состава", () => {
  const stop = (siteName: string, problem = "состав не задан", removed = false) => ({ siteName, problem, removed });
  assert.equal(
    missingContentWarning([stop("50743"), stop("1", ""), stop("2", "состав не задан", true)]),
    "У 1 магазина не задан состав: 50743. Склад не соберёт для него поставку.",
  );
  assert.match(missingContentWarning([stop("A"), stop("B")]), /^У 2 магазинов .*для них поставку/);
  assert.equal(missingContentWarning([stop("A", "")]), "");
});
