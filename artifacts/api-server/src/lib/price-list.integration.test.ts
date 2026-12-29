import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, inArray, like } from "drizzle-orm";
import { auditLogTable, db, pool, productPricesTable, productsTable } from "@workspace/db";
import { applyPriceUpdate, PRICE_UPDATE, PriceRevertError, revertPriceUpdate, seedPriceHistory } from "./price-list-2026-12";

test("прайс применяется один раз, не трогает ручные цены и возвращается из журнала", async () => {
  if (process.env.NODE_ENV === "production") throw new Error("Never run against production");
  assert.equal(PRICE_UPDATE.items.length, 40);
  assert.equal(new Set(PRICE_UPDATE.items.map(([sku, name]) => `${sku}|${name}`)).size, 40);
  const tag = randomUUID();
  const rows = await db.insert(productsTable).values([
    { name: `А ${tag}`, sku: tag, unit: "шт", price: "10", purchasePrice: "5" },
    { name: `Б ${tag}`, sku: tag, unit: "шт", price: "20" },
    { name: `В ${tag}`, sku: `${tag}-v`, unit: "шт", price: "99" },
  ]).returning();
  const update = {
    path: `/test/${tag}`, validFrom: "2026-12-01",
    items: [[tag, `А ${tag}`, 10, 15.5], [tag, `Б ${tag}`, 20, 25], [`${tag}-v`, `В ${tag}`, 30, 40]] as typeof PRICE_UPDATE.items,
  };
  const price = async (index: number) =>
    (await db.select().from(productsTable).where(eq(productsTable.id, rows[index]!.id)))[0]!;
  try {
    const applied = await applyPriceUpdate(update);
    assert.equal(applied!.items.length, 2);
    assert.equal(applied!.skipped.length, 1);
    assert.equal((await price(0)).price, "15.50");
    assert.equal((await price(0)).purchasePrice, "5.00");
    assert.equal((await price(2)).price, "99.00");

    // Ручная правка после обновления переживает и перезапуск, и возврат.
    await db.update(productsTable).set({ price: "10" }).where(eq(productsTable.id, rows[0]!.id));
    assert.equal(await applyPriceUpdate(update), null);
    assert.equal((await price(0)).price, "10.00");
    await db.update(productsTable).set({ price: "17" }).where(eq(productsTable.id, rows[0]!.id));

    // История: прайс с 01.12, ручная цена — не задним числом; повтор ничего не добавляет.
    assert.equal(await seedPriceHistory(update), 2);
    assert.equal(await seedPriceHistory(update), 0);
    const history = async (index: number) => (await db.select().from(productPricesTable)
      .where(eq(productPricesTable.productId, rows[index]!.id)).orderBy(productPricesTable.validFrom))
      .map((row) => [row.price, row.validFrom === "2026-12-01"]);
    assert.deepEqual(await history(0), [["15.50", true], ["17.00", false]]);
    assert.deepEqual(await history(1), [["25.00", true]]);

    const user = { id: randomUUID(), email: "test@example.com" };
    const reverted = await revertPriceUpdate(user, update);
    assert.equal(reverted.reverted, 1);
    assert.equal(reverted.skipped.length, 1);
    assert.equal((await price(0)).price, "17.00");
    assert.equal((await price(1)).price, "20.00");
    assert.deepEqual(await history(1), [["20.00", true]]);
    await assert.rejects(revertPriceUpdate(user, update), PriceRevertError);
  } finally {
    await db.delete(auditLogTable).where(like(auditLogTable.path, `/test/${tag}%`));
    await db.delete(productsTable).where(inArray(productsTable.id, rows.map((row) => row.id)));
    await pool.end();
  }
});
