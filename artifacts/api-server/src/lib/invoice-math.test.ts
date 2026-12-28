import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateInclusiveLine,
  centsToMoney,
  countDeliveryPoints,
  inclusiveVatCents,
  isAdditionalOrderType,
  isNoGoodsServiceType,
} from "./invoice-math.ts";

test("VAT is rounded per invoice line, not calculated from the grand total", () => {
  const lineTotals = [
    2132, 4485, 7475, 8155.8, 1812.4, 1812.4, 3335.8, 20332, 2724.8,
    1073.8, 7129.2, 17550, 28943.2, 1820, 702, 1430, 26000,
  ];
  const grandTotalCents = lineTotals.reduce(
    (sum, amount) => sum + Math.round(amount * 100),
    0,
  );
  const vatCents = lineTotals.reduce(
    (sum, amount) => sum + inclusiveVatCents(Math.round(amount * 100), 22),
    0,
  );
  assert.equal(centsToMoney(grandTotalCents), "136913.40");
  assert.equal(centsToMoney(vatCents), "24689.32");
  assert.equal(
    centsToMoney(inclusiveVatCents(grandTotalCents, 22)),
    "24689.30",
    "the control total proves aggregate VAT must not be used",
  );
});

test("line amount and included VAT use kopeks", () => {
  assert.deepEqual(calculateInclusiveLine(3, 262), {
    lineTotalCents: 78600,
    vatAmountCents: 14174,
  });
  assert.deepEqual(calculateInclusiveLine(2, 172.5), {
    lineTotalCents: 34500,
    vatAmountCents: 6221,
  });
});

test("delivery points count one object and actual date once", () => {
  assert.equal(
    countDeliveryPoints([
      { siteId: "a", actualDate: "2026-12-02" },
      { siteId: "a", actualDate: "2026-12-02" },
      { siteId: "a", actualDate: "2026-12-03" },
      { siteId: "b", actualDate: "2026-12-02" },
    ]),
    3,
  );
});

test("delivery type helpers distinguish extra orders and service-only types", () => {
  assert.equal(isAdditionalOrderType("доп.заказ"), true);
  assert.equal(isAdditionalOrderType("дополнительный заказ"), true);
  assert.equal(isAdditionalOrderType("коробочка"), false);
  assert.equal(isNoGoodsServiceType("Поломоечная машина"), true);
  assert.equal(isNoGoodsServiceType("закрытие"), true);
  assert.equal(isNoGoodsServiceType("коробочка"), false);
});
