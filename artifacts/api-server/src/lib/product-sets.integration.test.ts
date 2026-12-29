import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  appUsersTable, clientsTable, db, deliveriesTable, deliverySetOverridesTable, invoicePayersTable,
  invoiceRequestsTable, orderItemsTable, ordersTable, pool, productSetAssignmentsTable, productSetsTable,
  productsTable, sitesTable,
} from "@workspace/db";
import { cancelInvoiceRequest, createInvoiceRequest, ensureInvoiceSetup, previewInvoiceDeliveries } from "./invoice-service";
import { assignProductSet, saveProductSet, setDeliveryComposition } from "./product-sets";
import { importProductSets } from "./product-set-import";
import { applyDuePrices, loadPriceHistory, priceOn, setProductPrice } from "./product-prices";

test("наборы: состав по дате, заказ сверх набора, цены по дате факта, правка доставки", async () => {
  if (process.env.NODE_ENV === "production") throw new Error("Never run against production");
  await ensureInvoiceSetup();
  const tag = randomUUID();
  const [user] = await db.select({ id: appUsersTable.id }).from(appUsersTable).limit(1);
  const [payer] = await db.insert(invoicePayersTable).values({ legalName: `Плательщик ${tag}` }).returning();
  const [client] = await db.insert(clientsTable).values({ name: `Наборы ${tag}`, defaultPayerId: payer!.id }).returning();
  const [mop, shovel] = await db.insert(productsTable).values([
    { name: `Моп ${tag}`, sku: `m-${tag}`, unit: "шт", price: "100" },
    { name: `Лопата ${tag}`, sku: `s-${tag}`, unit: "шт", price: "500" },
  ]).returning();
  const sites = await db.insert(sitesTable).values([1, 2, 3].map((n) => ({
    name: `Объект ${n} ${tag}`, address: "А", branch: "К", customer: "", client: client!.name, clientId: client!.id,
    manager: "М", director: "Д", project: "П", deliveryType: "коробочка",
  }))).returning();
  const deliveries = await db.insert(deliveriesTable).values([
    { siteId: sites[0]!.id, actualDate: "2026-12-05" },
    { siteId: sites[1]!.id, actualDate: "2026-12-06" },
    { siteId: sites[2]!.id, actualDate: "2026-12-15", deliveryType: "открывашка" },
  ]).returning();
  const [first, second, opener] = deliveries;
  // Заказ при второй коробочке: считается сверх набора.
  const [order] = await db.insert(ordersTable).values({
    clientId: client!.id, siteId: sites[1]!.id, fulfillmentDeliveryId: second!.id,
  }).returning();
  await db.insert(orderItemsTable).values({ orderId: order!.id, productId: mop!.id, quantity: "4", price: "90" });
  const preview = async () => new Map((await previewInvoiceDeliveries({
    dateFrom: "2026-12-01", dateTo: "2026-12-31", payerId: payer!.id, actMode: "all",
  })).deliveries.map((row) => [row.id, row]));
  const requests: string[] = [];
  const setIds: string[] = [];
  try {
    let rows = await preview();
    assert.equal(rows.get(first!.id)!.goodsBlockerReason, "не назначен набор");
    assert.equal(rows.get(first!.id)!.eligible, true, "услуга доставки не блокируется");

    const set = await saveProductSet(null, {
      name: `Коробочка ${tag}`, deliveryType: "коробочка", validFrom: "2026-12-01",
      items: [{ productId: mop!.id, quantity: 2 }, { productId: shovel!.id, quantity: 1 }],
    }, user!.id);
    setIds.push(set.id);
    await assignProductSet({ setId: set.id, deliveryType: "коробочка", clientId: client!.id, validFrom: "2026-12-01" }, user!.id);
    // Новая версия состава не меняет прошлые доставки.
    await saveProductSet(set.id, { validFrom: "2026-12-10", items: [{ productId: mop!.id, quantity: 9 }] }, user!.id);

    // Цена меняется с 06.12: для 05.12 старая, для 06.12 новая.
    await db.transaction((tx) => setProductPrice(tx, mop!.id, 120, "2026-12-06", user!.id));
    rows = await preview();
    assert.equal(rows.get(first!.id)!.goodsAmount, 2 * 100 + 500);
    assert.deepEqual(rows.get(second!.id)!.items.map((i) => [i.source, i.quantity, i.unitPrice]).sort(),
      [["order", 4, 120], ["set", 1, 500], ["set", 2, 120]]);
    assert.deepEqual(rows.get(second!.id)!.overlap, [mop!.name]);
    assert.equal(rows.get(opener!.id)!.goodsBlockerReason, "не назначен набор", "набор другого типа не подходит");

    await setDeliveryComposition(first!.id, { setId: null, items: [{ productId: mop!.id, quantity: 3 }, { productId: shovel!.id, quantity: 0 }] }, user!.id)
      .then(({ journal }) => {
        assert.deepEqual(journal.before.items.length, 2);
        assert.ok(journal.after.items.includes(`${mop!.name} × 3`));
      });

    const request = await createInvoiceRequest({
      payerId: payer!.id, deliveryTypes: ["коробочка"], withDelivery: true, periodLabel: "тест",
      periodStart: "2026-12-01", periodEnd: "2026-12-31", invoiceDate: "2026-12-31", comment: "", actMode: "all",
    }, user!.id);
    requests.push(request.id);
    const goods = request.lines.filter((line) => line.lineType === "product");
    // Моп: 3 (05.12, по 100), 2 + 4 (06.12, по 120, одна строка); лопата: 1.
    assert.deepEqual(goods.map((l) => [l.quantity, l.unitPrice]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!),
      [[1, 500], [3, 100], [6, 120]]);
    assert.equal(request.total, 500 + 300 + 720 + request.deliveryPointCount * 1000);
    await assert.rejects(setDeliveryComposition(first!.id, null, user!.id), /уже в заявке/);
    await cancelInvoiceRequest(request.id, "тест");

    const dry = await importProductSets({
      dryRun: true,
      sets: [
        { row: 2, set: `Из файла ${tag}`, deliveryType: "Открывашка", product: mop!.name, quantity: 1 },
        { row: 3, set: `Битый ${tag}`, deliveryType: "коробочка", product: "Нет такого товара", quantity: 1 },
      ],
      assignments: [{ row: 2, set: `Из файла ${tag}`, client: client!.name }, { row: 3, set: `Битый ${tag}`, client: client!.name }],
    }, user!.id);
    assert.deepEqual(dry.sets.map((s) => s.status), ["new", "skipped"]);
    assert.equal(dry.missingProducts.length, 1);
    assert.equal(dry.assignments.length, 1);
    assert.equal((await db.select().from(productSetsTable).where(eq(productSetsTable.name, `Из файла ${tag}`))).length, 0);

    // Будущая цена не попадает в карточку раньше даты.
    await db.transaction((tx) => setProductPrice(tx, shovel!.id, 700, "2027-01-01", user!.id));
    await applyDuePrices("2026-12-31");
    assert.equal((await db.select().from(productsTable).where(eq(productsTable.id, shovel!.id)))[0]!.price, "500.00");
    const history = (await loadPriceHistory([shovel!.id])).get(shovel!.id);
    assert.equal(priceOn(history, 500, "2026-12-31"), 500);
    assert.equal(priceOn(history, 500, "2027-01-02"), 700);
  } finally {
    if (requests.length) await db.delete(invoiceRequestsTable).where(inArray(invoiceRequestsTable.id, requests));
    const deliveryIds = deliveries.map((d) => d.id);
    await db.delete(deliverySetOverridesTable).where(inArray(deliverySetOverridesTable.deliveryId, deliveryIds));
    await db.delete(productSetAssignmentsTable).where(eq(productSetAssignmentsTable.clientId, client!.id));
    if (setIds.length) await db.delete(productSetsTable).where(inArray(productSetsTable.id, setIds));
    await db.delete(orderItemsTable).where(eq(orderItemsTable.orderId, order!.id));
    await db.delete(ordersTable).where(eq(ordersTable.id, order!.id));
    await db.delete(deliveriesTable).where(inArray(deliveriesTable.id, deliveryIds));
    await db.delete(sitesTable).where(eq(sitesTable.clientId, client!.id));
    await db.delete(productsTable).where(inArray(productsTable.id, [mop!.id, shovel!.id]));
    await db.delete(clientsTable).where(eq(clientsTable.id, client!.id));
    await db.delete(invoicePayersTable).where(eq(invoicePayersTable.id, payer!.id));
    await pool.end();
  }
});
