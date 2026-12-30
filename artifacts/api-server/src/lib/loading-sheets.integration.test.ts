import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  appUsersTable, clientsTable, db, deliveriesTable, loadingSheetsTable, orderItemsTable, ordersTable,
  pool, productSetsTable, productSetAssignmentsTable, productsTable, sitesTable,
} from "@workspace/db";
import {
  addLoadingPhoto, issueLoadingSheet, listLoadingSheets, markLoadingLine, recallLoadingSheet, sendLoadingSheet,
  setShortageStores, setSurplusStores, syncSentSheets, updateIssuedLine, updateLoadingPlan,
} from "./loading-sheets";
import { assignProductSet, saveProductSet } from "./product-sets";
import { restrictStorekeeper } from "../middlewares/restrictStorekeeper";

const logist = { name: "Логист теста", logistician: true };
const keeper = { name: "Кладовщик теста", logistician: false };
const DATE = "2029-03-15";

test("кладовщику открыты только листы загрузки", () => {
  const passes = (role: string, method: string, path: string) => {
    let passed = false;
    restrictStorekeeper(
      { appUser: { role }, method, path } as never,
      { status: () => ({ json: () => undefined }) } as never,
      () => { passed = true; },
    );
    return passed;
  };
  for (const path of ["/loading-sheets", "/Loading-Sheets/x/issue", "/users/me"]) {
    assert.equal(passes("storekeeper", "GET", path), true, path);
  }
  for (const path of [
    "/products", "/orders", "/invoices", "/clients", "/sites", "/deliveries", "/inventory/requests",
    "/storage/objects/uploads/x", "/storage/uploads/request-url", "/users", "/loading-sheets-x", "/dashboard/summary",
  ]) {
    assert.equal(passes("storekeeper", "GET", path), false, path);
  }
  assert.equal(passes("storekeeper", "PATCH", "/users/me"), false);
  assert.equal(passes("logistician", "GET", "/products"), true);
});

test("лист загрузки: состав, отправка, нехватка, изменения, фото и выдача", async () => {
  if (process.env.NODE_ENV === "production") throw new Error("Never run against production");
  const tag = randomUUID();
  const [user] = await db.select({ id: appUsersTable.id }).from(appUsersTable).limit(1);
  const [client] = await db.insert(clientsTable).values({ name: `Загрузка ${tag}` }).returning();
  const [mop, shovel] = await db.insert(productsTable).values([
    { name: `Моп ${tag}`, sku: `m-${tag}`, unit: "шт", price: "100" },
    { name: `Лопата ${tag}`, sku: `s-${tag}`, unit: "шт", price: "500" },
  ]).returning();
  const sites = await db.insert(sitesTable).values(
    ["коробочка", "коробочка", "открывашка", "допзаказ", "допзаказ"].map((deliveryType, n) => ({
      name: `Объект ${n + 1} ${tag}`, address: "А", branch: "К", customer: "", client: client!.name,
      clientId: client!.id, manager: "М", director: "Д", project: "П", deliveryType,
    })),
  ).returning();
  const orders = await db.insert(ordersTable).values([3, 4, 1].map((n) => ({
    clientId: client!.id, siteId: sites[n]!.id,
  }))).returning();
  await db.insert(orderItemsTable).values([
    { orderId: orders[0]!.id, productId: shovel!.id, quantity: "2", price: "1" },
    { orderId: orders[1]!.id, productId: shovel!.id, quantity: "7", price: "1" },
    { orderId: orders[2]!.id, productId: mop!.id, quantity: "4", price: "1" },
  ]);
  const driver = `Тест ${tag}`;
  const base = { plannedDate: DATE, legacyDriver: driver };
  const deliveries = await db.insert(deliveriesTable).values([
    { ...base, siteId: sites[0]!.id },
    { ...base, siteId: sites[1]!.id },
    { ...base, siteId: sites[2]!.id },
    { ...base, siteId: sites[3]!.id, orderId: orders[0]!.id, additionalOrderStatus: "confirmed" as const },
    { ...base, siteId: sites[4]!.id, orderId: orders[1]!.id, additionalOrderStatus: "pending_confirmation" as const },
  ]).returning();
  // Заказ, привязанный к коробочке, едет вместе с набором.
  await db.update(ordersTable).set({ fulfillmentDeliveryId: deliveries[1]!.id })
    .where(eq(ordersTable.id, orders[2]!.id));
  const key = `name:${driver}`;
  let setId = "";
  const sheetOf = async (actor = logist) =>
    (await listLoadingSheets(DATE, actor)).sheets.find((sheet) => sheet.driverKey === key);
  try {
    const set = await saveProductSet(null, {
      name: `Коробочка ${tag}`, deliveryType: "коробочка", validFrom: "2029-01-01",
      items: [{ productId: mop!.id, quantity: 2 }],
    }, user!.id);
    setId = set.id;
    await assignProductSet({ setId, deliveryType: "коробочка", clientId: client!.id, validFrom: "2029-01-01" }, user!.id);

    let sheet = (await sheetOf())!;
    assert.equal(sheet.status, "draft");
    assert.equal(sheet.stops.length, 4, "неподтверждённый доп не входит");
    assert.deepEqual(sheet.lines.map((l) => [l.kind, l.name, l.quantity]), [
      ["box", `Коробочка ${tag}`, 2], ["item", mop!.name, 4], ["item", shovel!.name, 2],
    ]);
    assert.equal(sheet.stops.find((s) => s.type === "открывашка")!.problem, "состав не задан");
    assert.deepEqual(sheet.lines[0]!.contents, [{ name: mop!.name, unit: "шт", quantity: 2 }], "состав одной коробочки без цен");
    assert.equal(await sheetOf(keeper), undefined, "черновик складу не виден");

    const order = sheet.stops.map((s) => s.deliveryId).reverse();
    await updateLoadingPlan({ date: DATE, driverKey: key, stopOrder: order, quantityKey: `item:${mop!.id}`, quantity: 5 }, logist);
    sheet = await sendLoadingSheet(DATE, key, logist);
    const id = sheet.id!;
    assert.deepEqual(sheet.stops.map((s) => s.deliveryId), order);
    assert.ok((await sheetOf(keeper))!.lines.every((l) => l.change === "none"));

    const mark = (lineKey: string, quantity: number, actual: number | null = null) =>
      markLoadingLine(id, { key: lineKey, quantity, checked: true, actual, note: "" }, keeper);
    const box = sheet.lines[0]!.key;
    await mark(box, 2);
    await mark(`item:${mop!.id}`, 5);
    sheet = await mark(`item:${shovel!.id}`, 2, 1);
    assert.equal((await sheetOf())!.lines.find((l) => l.name === shovel!.name)!.actual, 1);

    // График изменился после отправки: строка подсвечена, отметка снята, правка логиста сохранена.
    await db.update(orderItemsTable).set({ quantity: "3" }).where(eq(orderItemsTable.orderId, orders[0]!.id));
    for (const actor of [logist, keeper]) {
      const changed = (await sheetOf(actor))!;
      const line = changed.lines.find((l) => l.name === shovel!.name)!;
      assert.deepEqual([line.change, line.previous, line.quantity, line.checked], ["changed", 2, 3, false]);
      assert.equal(changed.lines.find((l) => l.name === mop!.name)!.quantity, 5);
      assert.equal(changed.stops.filter((s) => s.change === "changed").length, 1);
    }
    await assert.rejects(mark(`item:${shovel!.id}`, 2), /Лист изменился/);
    await mark(`item:${shovel!.id}`, 3, 2);

    const history = (await sheetOf())!.history.map((event) => event.action);
    assert.ok(history.some((a) => a === `Изменён заказ · ${sites[3]!.name}: ${shovel!.name}, 2 → 3`), history.join("\n"));
    assert.ok(history.some((a) => a.startsWith("Количество изменено вручную")));

    // Моп ждут: заказ при коробочке (4), логист поставил 5; лопату — только один магазин.
    assert.equal((await sheetOf())!.lines.find((l) => l.name === shovel!.name)!.shortage[0]!.siteName, sites[3]!.name);
    const boxStores = (await sheetOf())!.lines[0]!.stores;
    await markLoadingLine(id, { key: box, quantity: 2, checked: true, actual: 0, note: "" }, keeper);
    assert.deepEqual((await sheetOf())!.lines[0]!.shortage, []);
    const split = boxStores.map((store) => ({ deliveryId: store.deliveryId, quantity: 1 }));
    await assert.rejects(setShortageStores(id, { key: box, stores: split.slice(1) }, logist), /должна равняться/);
    await assert.rejects(setShortageStores(id, { key: box, stores: [{ ...split[0]!, quantity: 2 }] }, logist), /ждал только/);
    sheet = await setShortageStores(id, { key: box, stores: split }, logist);
    assert.equal(sheet.lines[0]!.shortage.length, 2);
    assert.ok(sheet.history.some((event) => event.action.startsWith("Кому не хватило")));
    await updateLoadingPlan({ date: DATE, driverKey: key, removedStopIds: [deliveries[2]!.id] }, logist);
    await updateLoadingPlan({ date: DATE, driverKey: key, removedStopIds: [] }, logist);
    // Изменение вне листа записывается с именем того, кто изменил.
    await db.update(deliveriesTable).set({ legacyDriver: "другой" }).where(eq(deliveriesTable.id, deliveries[2]!.id));
    await syncSentSheets("Диспетчер", DATE);
    assert.ok((await sheetOf())!.history.some((event) =>
      event.userName === "Диспетчер" && event.action.startsWith(`Изменена доставка · ${sites[2]!.name}`)));

    // Излишек: логист поставил моп 5 при 4 по графику.
    const mopLine = async () => (await sheetOf())!.lines.find((l) => l.name === mop!.name)!;
    assert.equal((await mopLine()).unassigned, 1);
    await mark(`item:${mop!.id}`, 5, 4);
    assert.deepEqual([(await mopLine()).missed, (await mopLine()).shortage.length], [0, 0], "никому не должны");
    const give = (stores: { deliveryId: string; quantity: number }[], spare: number) =>
      setSurplusStores(id, { key: `item:${mop!.id}`, stores, spare }, logist);
    await assert.rejects(give([], 2), /должны давать излишек/);
    await give([], 1);
    assert.deepEqual([(await mopLine()).unassigned, (await mopLine()).spare], [0, 1]);
    sheet = await give([{ deliveryId: deliveries[0]!.id, quantity: 1 }], 0);
    assert.equal((await mopLine()).given[0]!.siteName, sites[0]!.name);
    assert.equal((await mopLine()).missed, 1);
    assert.ok(sheet.history.some((e) => e.action.endsWith(`запас — 1 → ${sites[0]!.name} — 1`)));

    // Отзыв: черновик, склад не видит, отметки и фото остаются в истории.
    await addLoadingPhoto(id, `/objects/uploads/${randomUUID()}`, keeper);
    await assert.rejects(recallLoadingSheet(id, "  ", logist), /причину/);
    sheet = await recallLoadingSheet(id, "перепутали водителя", logist);
    assert.equal(sheet.status, "draft");
    assert.ok(sheet.lines.every((l) => !l.checked));
    assert.ok(sheet.history.some((e) => e.action.startsWith("Отметки до отзыва")));
    assert.ok(sheet.photos[0]!.previous);
    assert.equal(await sheetOf(keeper), undefined);
    sheet = await sendLoadingSheet(DATE, key, logist);
    for (const line of sheet.lines.filter((l) => l.quantity > 0)) await mark(line.key, line.quantity);
    await assert.rejects(issueLoadingSheet(id, keeper), /фото/);
    await addLoadingPhoto(id, `/objects/uploads/${randomUUID()}`, keeper);
    sheet = await issueLoadingSheet(id, keeper);
    assert.equal(sheet.status, "issued");
    assert.equal(sheet.issuedByName, keeper.name);
    await assert.rejects(mark(box, 2), /только логист/);
    await assert.rejects(recallLoadingSheet(id, "поздно", logist), /отозвать нельзя/);
    await db.update(orderItemsTable).set({ quantity: "9" }).where(eq(orderItemsTable.orderId, orders[0]!.id));
    assert.equal((await sheetOf())!.lines.find((l) => l.name === shovel!.name)!.quantity, 3, "выданный лист не меняется");
    sheet = await updateIssuedLine(id, { key: `item:${shovel!.id}`, actual: 3, note: "довезли" }, logist);
    assert.ok(sheet.history.some((event) => event.action.startsWith("После выдачи")));

    // Склад и доставки лист не трогает.
    const [stock] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.id, deliveries[0]!.id));
    assert.equal(stock!.actualDate, null);
  } finally {
    await db.delete(loadingSheetsTable).where(eq(loadingSheetsTable.driverKey, key));
    await db.update(ordersTable).set({ fulfillmentDeliveryId: null }).where(inArray(ordersTable.id, orders.map((o) => o.id)));
    await db.delete(deliveriesTable).where(inArray(deliveriesTable.id, deliveries.map((d) => d.id)));
    await db.delete(ordersTable).where(inArray(ordersTable.id, orders.map((o) => o.id)));
    await db.delete(productSetAssignmentsTable).where(eq(productSetAssignmentsTable.clientId, client!.id));
    if (setId) await db.delete(productSetsTable).where(eq(productSetsTable.id, setId));
    await db.delete(sitesTable).where(inArray(sitesTable.id, sites.map((s) => s.id)));
    await db.delete(clientsTable).where(eq(clientsTable.id, client!.id));
    await db.delete(productsTable).where(inArray(productsTable.id, [mop!.id, shovel!.id]));
    await pool.end();
  }
});
